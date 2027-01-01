import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { expect, it, vi } from 'vitest';

const site = readFileSync(new URL('../../../apps/browser-extension/site.js', import.meta.url), 'utf8')
  .replace(/^export /gm, '');
const worker = readFileSync(new URL('../../../apps/browser-extension/worker.js', import.meta.url), 'utf8')
  .replace(/^import .*;\r?$/gm, '');
const actionPolicy = readFileSync(new URL('../../../apps/browser-extension/action-policy.js', import.meta.url), 'utf8')
  .replace(/^export /gm, '');

function fixture() {
  const events = new Map<string, (...args: unknown[]) => void>();
  const event = (name: string) => ({ addListener: (handler: (...args: unknown[]) => void) => events.set(name, handler) });
  const noop = async () => ({});
  const one = { id: 21, groupId: 3, status: 'complete' };
  const two = { id: 22, groupId: 4, status: 'complete' };
  const frame = { documentId: 'doc-test', url: 'https://example.com/page' };
  const chrome = {
    action: { setBadgeText: noop, setBadgeBackgroundColor: noop, setTitle: noop },
    storage: { local: { get: noop, set: vi.fn(noop) }, session: { get: noop, set: noop } },
    sidePanel: { setPanelBehavior: noop },
    alarms: { create: noop, onAlarm: event('alarm') },
    runtime: { onConnect: event('connect'), onInstalled: event('install'), onStartup: event('startup'), onMessage: event('message') },
    tabs: { get: async (id: number) => id === one.id ? one : two, remove: vi.fn(noop), onRemoved: event('removed'), onUpdated: event('updated') },
    webNavigation: { getFrame: async () => frame, onBeforeNavigate: event('beforeNavigate'), onCompleted: event('completed'), onCreatedNavigationTarget: event('createdNavigationTarget') },
    permissions: { contains: vi.fn(async () => true), onRemoved: event('permissionRemoved') },
    debugger: { attach: vi.fn(noop), detach: vi.fn(noop), onDetach: event('detach') },
    scripting: { executeScript: vi.fn(noop) },
    declarativeNetRequest: { getSessionRules: async () => [], updateSessionRules: noop },
  };
  const { ready, state, refreshTabIndicators, operations, requireSite, siteTarget, saveReadPolicy, finish, readPolicy, resumeBrowserJobs, bindNative, handle, approvePermissions } = runInNewContext(
    site + '\n' + actionPolicy + '\n' + worker + `
      ({ ready, state, refreshTabIndicators, operations: () => operations, requireSite, siteTarget: site, saveReadPolicy,
        finish, readPolicy, resumeBrowserJobs, handle, approvePermissions,
        bindNative: handler => { port = { postMessage: message => {
          const waiter = pending.get(message.id);
          pending.delete(message.id);
          Promise.resolve().then(() => handler(message.method, message.params)).then(waiter.resolve, waiter.reject);
        } }; },
      })
    `,
    { chrome, crypto, URL, setTimeout: () => undefined, PAGE_CUE_PORT: 'test-cue', showPageCues: () => {} },
  );
  const job = {
    status: 'active', origins: ['https://example.com'], tabs: [one.id], group: one.groupId,
    automaticOrigins: [] as string[], revokedOrigins: [] as string[],
  };
  return { ready, state, job, chrome, events, refresh: refreshTabIndicators, operations, frame, one, two, requireSite, siteTarget, saveReadPolicy, finish, readPolicy, resumeBrowserJobs, bindNative, handle, approvePermissions };
}

it('keeps a saved interaction grant separate from sign-in, money, and tokens', async () => {
  const f = fixture();
  await f.ready;
  Object.assign(f.state, { enabled: true, connected: true, jobs: { active: f.job } });
  const prepare = vi.fn();
  const execute = vi.fn(() => ({ changed: true }));
  f.bindNative((method: string) => method === 'browser_prepare_site_action' ? prepare() : method === 'browser_execute_site_action' ? execute() : {});
  const action = { job: 'active', action: 'site_action', tab: f.one.id };
  prepare.mockReturnValue({ operation: 'lookup', kind: 'interact', label: 'Open filter', account: 'Sandbox' });
  await f.handle({ ...action, id: 'one' });
  expect(execute).not.toHaveBeenCalled();
  await f.approvePermissions({ id: 'one', scope: 'all', permissions: { interact: true } });
  await f.handle({ ...action, id: 'two' });
  expect(execute).toHaveBeenCalledTimes(2);
  for (const kind of ['signIn', 'money', 'tokens']) {
    prepare.mockReturnValue({ operation: kind, kind, label: 'Check permissions', account: 'Sandbox', amount: 5, unit: 'test units' });
    await f.handle({ ...action, id: kind });
    expect(f.state.requests[kind].verified.kind).toBe(kind);
  }
  expect(execute).toHaveBeenCalledTimes(2);
});

it('holds spending after an ambiguous outcome and enforces per-action and daily limits', async () => {
  const f = fixture();
  await f.ready;
  Object.assign(f.state, { enabled: true, connected: true, jobs: { active: f.job } });
  const execute = vi.fn(() => ({ changed: true }));
  const preview = { operation: 'buy', kind: 'money', label: 'Buy sandbox unit', account: 'Sandbox', amount: 3, unit: 'USD cents' };
  f.bindNative((method: string) => method === 'browser_prepare_site_action' ? preview :
    method === 'browser_execute_site_action' ? execute() : {});
  const action = { job: 'active', action: 'site_action', tab: f.one.id };
  const approval = { scope: 'all', permissions: { money: true }, limits: { single: 4, daily: 9 } };
  await f.handle({ ...action, id: 'first' });
  await f.approvePermissions({ ...approval, id: 'first' });
  preview.amount = 5;
  await f.handle({ ...action, id: 'over-cap' });
  expect(f.state.requests['over-cap']).toBeTruthy();
  expect(execute).toHaveBeenCalledTimes(1);
  preview.amount = 3;
  execute.mockImplementationOnce(() => { throw new Error('uncertain'); });
  await f.handle({ ...action, id: 'uncertain' });
  await f.handle({ ...action, id: 'review' });
  expect(f.state.requests.review.reviewOutcome).toBe(true);
  expect(execute).toHaveBeenCalledTimes(2);
  await expect(f.approvePermissions({ ...approval, id: 'review' })).rejects.toThrow(/already carried out/);
  expect(execute).toHaveBeenCalledTimes(2);
  await f.approvePermissions({ ...approval, id: 'review', reviewed: true });
  await f.handle({ ...action, id: 'exhausted' });
  expect(f.state.requests.exhausted).toBeTruthy();
  expect(execute).toHaveBeenCalledTimes(3);
});

it('reuses verified sign-in only for the approved account and schedule', async () => {
  const f = fixture();
  await f.ready;
  const schedule = { id: 'a'.repeat(64), name: 'Daily report' };
  const scheduled = { ...f.job, context: { schedule } };
  const other = { ...scheduled, context: { schedule: { ...schedule, id: 'b'.repeat(64) } } };
  Object.assign(f.state, { enabled: true, connected: true, jobs: { active: scheduled, repeat: { ...scheduled }, other } });
  const preview = { operation: 'sign-in', kind: 'signIn', label: 'Sign in to the fixture', account: 'Account one' };
  const execute = vi.fn(() => ({ changed: true }));
  f.bindNative((method: string) => method === 'browser_prepare_site_action' ? { ...preview } :
    method === 'browser_execute_site_action' ? execute() : {});
  const action = { job: 'active', action: 'site_action', tab: f.one.id };
  await f.handle({ ...action, id: 'first' });
  await f.approvePermissions({ id: 'first', scope: 'schedule', permissions: { signIn: true } });
  await f.handle({ ...action, id: 'second', job: 'repeat' });
  expect(execute).toHaveBeenCalledTimes(2);
  preview.account = 'Account two';
  await f.handle({ ...action, id: 'other-account', job: 'repeat' });
  preview.account = 'Account one';
  await f.handle({ ...action, id: 'other-schedule', job: 'other' });
  expect(f.state.requests['other-account'].verified.account).toBe('Account two');
  expect(f.state.requests['other-schedule'].verified.account).toBe('Account one');
  expect(execute).toHaveBeenCalledTimes(2);
});

it('does not reclaim tabs explicitly kept by earlier versions', async () => {
  const f = fixture();
  await f.ready;
  expect(f.resumeBrowserJobs({ jobs: { active: { ...f.job }, kept: { ...f.job, ended: true } } })).toMatchObject({
    active: { tabs: [f.one.id] }, kept: { tabs: [] },
  });
  expect(f.resumeBrowserJobs({ cleanupVersion: f.state.cleanupVersion, jobs: { retry: { ...f.job, ended: true } } }))
    .toMatchObject({ retry: { tabs: [f.one.id] } });
});

it('requires a Chromium grant and keeps per-job approval as the default', async () => {
  const f = fixture();
  await f.ready;
  Object.assign(f.state, { enabled: true, connected: true, jobs: { active: f.job } });
  const action = { job: 'active', id: 'open' };
  const target = f.siteTarget('https://another.example');
  await expect(f.requireSite(action, target, true)).resolves.toBe(false);
  expect(f.state.requests.open.origin).toBe(target.origin);
  f.chrome.permissions.contains.mockResolvedValue(false);
  await expect(f.saveReadPolicy({ rule: 'allow' })).rejects.toThrow(/did not grant/);
  expect(f.state.readPolicy.default).toBe('ask');
});

it('allows exact origins across jobs and honors a block over blanket and prior grants', async () => {
  const f = fixture();
  await f.ready;
  Object.assign(f.state, { enabled: true, connected: true, jobs: { active: f.job } });
  const action = { job: 'active', id: 'open' };
  const target = f.siteTarget('https://allowed.example');
  await f.saveReadPolicy({ origin: target.origin, rule: 'allow' });
  await expect(f.requireSite(action, target, true)).resolves.toBe(true);
  const second = { ...f.job, tabs: [], origins: [], automaticOrigins: [], revokedOrigins: [] };
  f.state.jobs.second = second;
  await expect(f.requireSite({ ...action, job: 'second' }, target, true)).resolves.toBe(true);
  expect(f.readPolicy(f.state.readPolicy, 'https://allowed.example:8443')).toBe('ask');
  await expect(f.saveReadPolicy({ origin: 'https://*.example.com', rule: 'allow' })).rejects.toThrow();
  await f.saveReadPolicy({ rule: 'allow' });
  expect(f.readPolicy(f.state.readPolicy, 'http://127.0.0.1:8443')).toBe('ask');
  await f.saveReadPolicy({ origin: target.origin, rule: 'deny' });
  expect(second.origins).toEqual([]);
  await expect(f.requireSite(action, target, true)).rejects.toThrow(/blocked/);
  await f.saveReadPolicy({ origin: target.origin, rule: null });
  expect(f.readPolicy(f.state.readPolicy, target.origin)).toBe('allow');
  f.job.revokedOrigins.push(target.origin);
  await expect(f.requireSite(action, target, true)).rejects.toThrow(/revoked/);
});

it('retries job-owned tab cleanup and leaves tabs moved outside the group alone', async () => {
  const f = fixture();
  await f.ready;
  Object.assign(f.state, { enabled: true, connected: true, jobs: { active: f.job } });
  f.job.tabs.push(f.two.id);
  f.chrome.tabs.remove.mockRejectedValueOnce(new Error('tab temporarily unavailable'));
  await f.finish('active');
  expect(f.job.tabs).toEqual([f.one.id]);
  await f.finish('active');
  expect(f.job.tabs).toEqual([]);
  expect(f.chrome.tabs.remove.mock.calls).toEqual([[f.one.id], [f.one.id]]);
});

it('does not share saved reads between schedules with the same name or with interactive jobs', async () => {
  const f = fixture();
  await f.ready;
  const schedule = { id: 'a'.repeat(64), name: 'Daily review' };
  const other = { ...schedule, id: 'b'.repeat(64) };
  const scheduled = { ...f.job, context: { schedule }, tabs: [], origins: [], automaticOrigins: [], revokedOrigins: [] };
  const unrelated = { ...scheduled, context: { schedule: other }, origins: [], automaticOrigins: [] };
  const manual = { ...scheduled, context: {}, origins: [], automaticOrigins: [] };
  Object.assign(f.state, { enabled: true, connected: true, jobs: { scheduled, unrelated, manual } });
  const target = f.siteTarget('https://example.com');
  const stored = { origin: target.origin, schedule };
  await f.saveReadPolicy({ ...stored, rule: 'allow' });
  await expect(f.requireSite({ job: 'scheduled', id: 'approved' }, target, true)).resolves.toBe(true);
  expect(f.readPolicy(f.state.readPolicy, 'https://example.com:8443', schedule.id)).toBe('ask');
  expect(f.readPolicy(f.state.readPolicy, target.origin, other.id)).toBe('ask');
  expect(f.readPolicy(f.state.readPolicy, target.origin)).toBe('ask');
  await f.saveReadPolicy({ origin: target.origin, rule: 'deny' });
  expect(scheduled.origins).toEqual([]);
  await expect(f.requireSite({ job: 'scheduled', id: 'blocked' }, target, true)).rejects.toThrow(/blocked/);
  await f.saveReadPolicy({ origin: target.origin, rule: null });
  expect(f.readPolicy(f.state.readPolicy, target.origin, schedule.id)).toBe('allow');
  await f.saveReadPolicy({ ...stored, rule: null });
  expect(f.readPolicy(f.state.readPolicy, target.origin, schedule.id)).toBe('ask');
});

it('closes a navigation target created from a job tab and ignores unrelated tabs', async () => {
  const f = fixture();
  await f.ready;
  Object.assign(f.state, { enabled: true, connected: true, jobs: { active: f.job } });
  f.events.get('createdNavigationTarget')!({ sourceTabId: f.two.id, tabId: 100 });
  f.events.get('createdNavigationTarget')!({ sourceTabId: f.one.id, tabId: 101 });
  await vi.waitFor(() => expect(f.chrome.tabs.remove.mock.calls).toEqual([[101]]));
  await f.operations();
});

it('attaches only after site approval and detaches when the managed tab is handed back', async () => {
  const f = fixture();
  await f.ready;
  Object.assign(f.state, { enabled: true, connected: true, jobs: { active: f.job } });
  f.chrome.permissions.contains.mockResolvedValueOnce(false);
  await f.refresh(f.job, f.one.id);
  expect(f.chrome.debugger.attach).not.toHaveBeenCalled();
  await f.refresh(f.job, f.one.id);
  await f.refresh(f.job, f.one.id);
  expect(f.chrome.debugger.attach).toHaveBeenCalledExactlyOnceWith({ tabId: f.one.id }, '1.3');
  expect(f.chrome.scripting.executeScript).toHaveBeenCalledWith(expect.objectContaining({ target: { tabId: f.one.id, documentIds: ['doc-test'] } }));
  f.one.groupId = 88;
  f.events.get('updated')!(f.one.id, { groupId: 88 });
  await vi.waitFor(() => expect(f.chrome.debugger.detach).toHaveBeenCalledExactlyOnceWith({ tabId: f.one.id }));
  await f.operations();
  expect(f.job.tabs).toEqual([]);
});

it('pauses the job when the browser cancels its debugging session', async () => {
  const f = fixture();
  await f.ready;
  Object.assign(f.state, { enabled: true, connected: true, jobs: { active: f.job } });
  await f.refresh(f.job, f.one.id);
  f.events.get('detach')!({ tabId: f.one.id }, 'canceled_by_user');
  await f.operations();
  expect(f.job.status).toBe('paused');
  await f.refresh(f.job, f.one.id);
  expect(f.chrome.debugger.attach).toHaveBeenCalledTimes(1);
});

it('detaches a pending debugger if navigation starts before the attach completes', async () => {
  const f = fixture();
  await f.ready;
  Object.assign(f.state, { enabled: true, connected: true, jobs: { active: f.job } });
  let finish = () => {};
  f.chrome.debugger.attach.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({}); }));
  const pending = f.refresh(f.job, f.one.id);
  await vi.waitFor(() => expect(f.chrome.debugger.attach).toHaveBeenCalledTimes(1));
  f.events.get('beforeNavigate')!({ tabId: f.one.id, frameId: 0 });
  finish();
  await pending;
  expect(f.chrome.debugger.detach).toHaveBeenCalledExactlyOnceWith({ tabId: f.one.id });
  expect(f.chrome.scripting.executeScript).not.toHaveBeenCalled();
});

it('starts indicators when the managed tab finishes loading', async () => {
  const f = fixture();
  await f.ready;
  Object.assign(f.state, { enabled: true, connected: true, jobs: { active: f.job } });
  f.one.status = 'loading';
  await f.refresh(f.job, f.one.id);
  expect(f.chrome.debugger.attach).not.toHaveBeenCalled();
  f.events.get('updated')!(f.two.id, { status: 'complete' });
  f.one.status = 'complete';
  f.events.get('updated')!(f.one.id, { status: 'complete' });
  await vi.waitFor(() => expect(f.chrome.debugger.attach).toHaveBeenCalledExactlyOnceWith({ tabId: f.one.id }, '1.3'));
  await f.operations();
});

it.each(['beforeNavigate', 'ungroup', 'permissionRemoved'])('abandons an attach if %s interrupts the permission check', async event => {
  const f = fixture();
  await f.ready;
  Object.assign(f.state, { enabled: true, connected: true, jobs: { active: f.job } });
  let grant = () => {};
  f.chrome.permissions.contains.mockImplementationOnce(() => new Promise(resolve => { grant = () => resolve(true); }));
  const pending = f.refresh(f.job, f.one.id);
  await vi.waitFor(() => expect(f.chrome.permissions.contains).toHaveBeenCalled());
  if (event === 'beforeNavigate') f.events.get(event)!({ tabId: f.one.id, frameId: 0 });
  if (event === 'ungroup') {
    f.one.groupId = -1;
    f.events.get('updated')!(f.one.id, { groupId: -1 });
  }
  if (event === 'permissionRemoved') {
    f.chrome.permissions.contains.mockResolvedValue(false);
    f.events.get(event)!({ origins: ['https://example.com/*'] });
  }
  grant();
  await pending;
  await f.operations();
  expect(f.chrome.debugger.attach).not.toHaveBeenCalled();
  expect(f.chrome.scripting.executeScript).not.toHaveBeenCalled();
});
