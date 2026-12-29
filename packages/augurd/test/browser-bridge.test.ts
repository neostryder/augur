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
});
