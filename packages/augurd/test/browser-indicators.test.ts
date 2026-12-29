import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { expect, it, vi } from 'vitest';

const site = readFileSync(new URL('../../../apps/browser-extension/site.js', import.meta.url), 'utf8')
  .replace(/^export /gm, '');
const worker = readFileSync(new URL('../../../apps/browser-extension/worker.js', import.meta.url), 'utf8')
  .replace(/^import .*;\r?$/gm, '');

function fixture() {
  const events = new Map<string, (...args: unknown[]) => void>();
  const event = (name: string) => ({ addListener: (handler: (...args: unknown[]) => void) => events.set(name, handler) });
  const noop = async () => ({});
  const one = { id: 21, groupId: 3, status: 'complete' };
  const two = { id: 22, groupId: 4, status: 'complete' };
  const frame = { documentId: 'doc-test', url: 'https://example.com/page' };
  const chrome = {
    action: { setBadgeText: noop, setBadgeBackgroundColor: noop, setTitle: noop },
    storage: { local: { get: noop, set: noop }, session: { get: noop, set: noop } },
    sidePanel: { setPanelBehavior: noop },
    alarms: { create: noop, onAlarm: event('alarm') },
    runtime: { onConnect: event('connect'), onInstalled: event('install'), onStartup: event('startup'), onMessage: event('message') },
    tabs: { get: async (id: number) => id === one.id ? one : two, onRemoved: event('removed'), onUpdated: event('updated') },
    webNavigation: { getFrame: async () => frame, onBeforeNavigate: event('beforeNavigate'), onCompleted: event('completed') },
    permissions: { contains: vi.fn(async () => true), onRemoved: event('permissionRemoved') },
    debugger: { attach: vi.fn(noop), detach: vi.fn(noop), onDetach: event('detach') },
    scripting: { executeScript: vi.fn(noop) },
    declarativeNetRequest: { getSessionRules: async () => [], updateSessionRules: noop },
  };
  const { ready, state, refreshTabIndicators, operations } = runInNewContext(
    site + '\n' + worker + '\n({ ready, state, refreshTabIndicators, operations: () => operations })',
    { chrome, crypto, URL, PAGE_CUE_PORT: 'test-cue', showPageCues: () => {} },
  );
  const job = { status: 'active', origins: ['https://example.com'], tabs: [one.id], group: one.groupId };
  return { ready, state, job, chrome, events, refresh: refreshTabIndicators, operations, frame, one, two };
}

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
