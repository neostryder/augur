import { describe, expect, it } from 'vitest';
import type { JobRecord } from '@augur/dispatch-protocol';
import { BrowserBridge } from '../src/browser-bridge.js';

const first = 'abcdabcdabcd';
const other = '0123456789ab';
const profile = '4e05da74-bd50-4c1b-b447-9f0ba01d95ed';
const lookup = () => ({ state: 'running', tools: 'read', dataTier: 'public' }) as JobRecord;
const read = { job: first, action: 'read', tab: 2 };

describe('browser job access', () => {
  it('validates the grant against the owning job and requires a connected browser', () => {
    const bridge = new BrowserBridge('fixture', lookup);
    expect(() => bridge.call(bridge.grant(other), read)).toThrow(/permission/);
    expect(() => bridge.call(bridge.grant(first), read)).toThrow(/connect/);
    const noTools = new BrowserBridge('fixture', () => ({ ...lookup(), tools: 'none' }));
    expect(() => noTools.call(noTools.grant(first), read)).toThrow(/permission/);
    const sensitive = new BrowserBridge('fixture', () => ({ ...lookup(), dataTier: 'sensitive' }));
    expect(() => sensitive.call(sensitive.grant(first), read)).toThrow(/permission/);
  });

  it('delivers an action once and rejects replies from another browser', async () => {
    const bridge = new BrowserBridge('fixture', lookup);
    bridge.poll({ profile });
    const pending = bridge.call(bridge.grant(first), read);
    const { action } = bridge.poll({ profile });
    expect(action).toMatchObject(read);
    expect(bridge.poll({ profile }).action).toBeNull();
    expect(() => bridge.reply({ profile: 'other', id: action?.id, value: 'wrong' })).toThrow(/changed/);
    bridge.reply({ profile, id: action?.id, ok: true, value: { text: 'visible page' } });
    await expect(pending).resolves.toEqual({ text: 'visible page' });
  });

  it('revokes pending actions and reports ended jobs', async () => {
    let job = lookup();
    const bridge = new BrowserBridge('fixture', () => job);
    bridge.poll({ profile });
    const pending = bridge.call(bridge.grant(first), read);
    const rejected = expect(pending).rejects.toThrow(/ended/);
    job = { ...job, state: 'cancelled' };
    expect(bridge.poll({ profile })).toEqual({ action: null, ended: [first] });
    await rejected;
  });

  it('attributes a browser request to its root chat and project', async () => {
    const root = {
      ...lookup(), id: other, cwd: 'C:/workspace/Tools',
      caller: { kind: 'mcp', project: 'Tools', session: 'research-session' },
      ledger: { stamp: {}, name: 'Compare releases' },
    } as JobRecord;
    const job = {
      ...lookup(), id: first, rootJobId: other, parentJobId: other, cwd: 'C:/workspace/child', route: 'test',
      ledger: { stamp: {}, name: 'Check changelog', summary: 'Find supported versions.' },
    } as JobRecord;
    const bridge = new BrowserBridge('fixture', id => id === other ? root : job, id => id === 'research-session' ? 'Research chat' : undefined, id => id === other ? 'Tools' : undefined);
    bridge.poll({ profile });
    const pending = bridge.call(bridge.grant(first), { job: first, action: 'open', url: 'https://example.com', purpose: 'Read the release notes.' });
    const { action } = bridge.poll({ profile });
    expect(action).toMatchObject({
      purpose: 'Read the release notes.',
      context: {
        project: 'Tools', chat: 'Research chat', parent: 'Compare releases', workspace: 'Tools',
        name: 'Check changelog', summary: 'Find supported versions.', route: 'test',
      },
    });
    bridge.reply({ profile, id: action?.id, ok: true, value: { tab: 1 } });
    await pending;

    root.dataTier = 'sensitive';
    job.ledger!.stamp.sessionTitle = 'Inherited private title';
    const privateParent = bridge.call(bridge.grant(first), read);
    const next = bridge.poll({ profile }).action;
    expect(next?.context).not.toHaveProperty('chat');
    expect(next?.context).not.toHaveProperty('project');
    expect(next?.context).not.toHaveProperty('workspace');
    expect(next?.context?.parent).not.toBe('Compare releases');
    bridge.reply({ profile, id: next?.id, ok: true, value: {} });
    await privateParent;
  });

  it('keeps page interactions out of read-only jobs', () => {
    const bridge = new BrowserBridge('fixture', lookup);
    bridge.poll({ profile });
    expect(() => bridge.call(bridge.grant(first), { job: first, action: 'press', tab: 2 })).toThrow(/requires write tools/);
    expect(() => bridge.call(bridge.grant(first), { job: first, action: 'site_action', tab: 2, name: 'buy' })).toThrow(/requires write tools/);
  });

  it('prepares a verified operation for its origin and marks execution before spending', async () => {
    let ran = 0;
    let amount = 3;
    const bridge = new BrowserBridge('fixture', () => ({ ...lookup(), tools: 'write' }), undefined, undefined, [{
      id: 'buy', origin: 'https://example.com', kind: 'money',
      prepare: (_input, context) => {
        expect(context).toEqual({ origin: 'https://example.com', profile, tab: 2 });
        return {
          label: 'Buy sandbox unit', account: 'Sandbox', amount, unit: 'USD cents',
          execute: () => { ran += 1; return { type: 'request', path: '/purchase' }; },
        };
      },
    }]);
    bridge.poll({ profile });
    const pending = bridge.call(bridge.grant(first), { job: first, action: 'site_action', tab: 2, name: 'buy', arguments: { amount: 999 } });
    const action = bridge.poll({ profile }).action;
    expect(action).not.toHaveProperty('arguments');
    const claim = { profile, id: action?.id, origin: 'https://example.com' };
    await expect(bridge.prepareSiteAction({ ...claim, origin: 'https://other.example' })).rejects.toThrow(/could not run browser_site_action/);
    await expect(bridge.executeSiteAction(claim)).rejects.toThrow(/no longer pending/);
    await expect(bridge.prepareSiteAction(claim)).resolves.toMatchObject({ kind: 'money', amount: 3, account: 'Sandbox' });
    await expect(bridge.executeSiteAction(claim)).resolves.toEqual({ command: { type: 'request', path: '/purchase' } });
    await expect(bridge.executeSiteAction(claim)).rejects.toThrow(/no longer pending/);
    expect(ran).toBe(1);
    bridge.reply({ profile, id: action?.id, ok: true, value: { changed: true } });
    await expect(pending).resolves.toEqual({ changed: true });

    const next = bridge.call(bridge.grant(first), { job: first, action: 'site_action', tab: 2, name: 'buy' });
    const second = bridge.poll({ profile }).action;
    const secondClaim = { ...claim, id: second?.id };
    await expect(bridge.prepareSiteAction(secondClaim)).resolves.toMatchObject({ amount: 3 });
    amount = 5;
    await expect(bridge.executeSiteAction(secondClaim)).resolves.toEqual({ review: true });
    expect(ran).toBe(1);
    bridge.reply({ profile, id: second?.id, ok: true, value: {} });
    await next;
  });

  it('uses the schedule proof rather than the display name to carry approval across jobs', async () => {
    const bridge = new BrowserBridge('fixture', lookup);
    const proof = 'a'.repeat(64);
    bridge.poll({ profile });
    async function scope(job: string, name: string, proof: string) {
      bridge.bindSchedule(job, { name, proof });
      const pending = bridge.call(bridge.grant(job), { ...read, job });
      const action = bridge.poll({ profile }).action;
      bridge.reply({ profile, id: action?.id, ok: true, value: {} });
      await pending;
      expect(JSON.stringify(action)).not.toContain(proof);
      return action?.context?.schedule;
    }
    const firstRun = await scope(first, 'Daily review', proof);
    const renamed = await scope(other, 'Renamed review', proof);
    const otherTask = await scope(other, 'Daily review', 'b'.repeat(64));
    expect(firstRun).toMatchObject({ name: 'Daily review', id: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(renamed).toEqual({ name: 'Renamed review', id: firstRun?.id });
    expect(otherTask?.id).not.toBe(firstRun?.id);
  });

  it('drops a pending action when the browser reconnects and reserves idle updates', async () => {
    const bridge = new BrowserBridge('fixture', lookup);
    const connection = '10408f52-df13-458a-9587-d473ce1afe71';
    bridge.poll({ profile, connection });
    const pending = bridge.call(bridge.grant(first), read);
    const rejected = expect(pending).rejects.toThrow(/before the action started/);
    expect(bridge.reserveUpdate({ profile, connection })).toBe(false);
    expect(bridge.poll({ profile }).action).toBeNull();
    await rejected;
    const idle = new BrowserBridge('fixture', lookup);
    idle.poll({ profile, connection });
    expect(idle.reserveUpdate({ profile, connection })).toBe(true);
    expect(() => idle.call(idle.grant(first), read)).toThrow(/updating/);
    idle.disconnect({ profile, connection });
    expect(() => idle.call(idle.grant(first), read)).toThrow(/connect/);
  });

  it('delivers an undispatched open after the same profile reconnects', async () => {
    const bridge = new BrowserBridge('fixture', lookup);
    const connection = '10408f52-df13-458a-9587-d473ce1afe71';
    bridge.poll({ profile, connection });
    bridge.disconnect({ profile, connection });
    const open = { job: first, action: 'open', url: 'https://example.com' };
    const pending = bridge.call(bridge.grant(first), open);
    const { action } = bridge.poll({ profile });
    expect(action).toMatchObject(open);
    bridge.reply({ profile, id: action?.id, ok: true, value: { tab: 1 } });
    await expect(pending).resolves.toEqual({ tab: 1 });
  });

  it('never replays a dispatched open or transfers an open to another profile', async () => {
    const bridge = new BrowserBridge('fixture', lookup);
    const nextProfile = '10408f52-df13-458a-9587-d473ce1afe71';
    bridge.poll({ profile });
    const open = { job: first, action: 'open', url: 'https://example.com' };
    const dispatched = bridge.call(bridge.grant(first), open);
    const lost = expect(dispatched).rejects.toThrow(/check the outcome/i);
    expect(bridge.poll({ profile }).action).toMatchObject(open);
    bridge.disconnect({ profile });
    await lost;
    const waiting = bridge.call(bridge.grant(first), open);
    const rejected = expect(waiting).rejects.toThrow(/before the action started/);
    expect(bridge.poll({ profile: nextProfile }).action).toBeNull();
    await rejected;
  });
});
