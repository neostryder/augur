import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { expect, it } from 'vitest';
import { buildCopilotHandoff } from '../src/copilot-handoff.js';

it('reserves only one browser send and recovers both handoff receipts after restart', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'copilot-handoff-'));
  const file = join(directory, 'receipts.db');
  const request_id = randomUUID(), attempt_id = randomUUID(), secondAttempt = randomUUID();
  const close: Array<() => Promise<void>> = [];
  async function connect() {
    const db = new DatabaseSync(file);
    const server = buildCopilotHandoff(db, 'test');
    const client = new Client({ name: 'test', version: '1' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([client.connect(a), server.connect(b)]);
    let closed = false;
    const stop = async () => {
      if (closed) return;
      closed = true;
      await client.close();
      await server.close();
      db.close();
    };
    close.push(stop);
    return {
      stop,
      call: (method: string, args: Record<string, string>) => client.callTool({ name: 'copilot_handoff_' + method, arguments: { request_id, ...args } }),
    };
  }
  try {
    const first = await connect(), second = await connect();
    const args = { mode: 'research' };
    expect((await first.call('prepare', { ...args, prompt: 'test content' })).isError).toBe(true);
    expect((await first.call('status', {})).isError).toBe(true);
    expect((await first.call('prepare', args)).structuredContent).toMatchObject({ state: 'prepared', mode: 'research' });
    expect((await second.call('prepare', { mode: 'chat' })).isError).toBe(true);
    const claimed = await Promise.all([first.call('claim', { attempt_id }), second.call('claim', { attempt_id: secondAttempt })]);
    const permissions = claimed.map(({ structuredContent }) => (structuredContent as { maySubmit?: boolean } | undefined)?.maySubmit);
    const winning = permissions[0] ? attempt_id : secondAttempt;
    const losing = winning === attempt_id ? secondAttempt : attempt_id;
    expect(permissions.sort()).toEqual([false, true]);
    await first.stop();
    await second.stop();
    const fresh = await connect();
    expect((await fresh.call('status', {})).structuredContent).toMatchObject({ state: 'submission_unconfirmed', attemptId: winning });
    expect((await fresh.call('claim', { attempt_id: winning })).structuredContent).toMatchObject({ maySubmit: false });
    expect((await fresh.call('record', { attempt_id: losing, observed: 'submitted' })).isError).toBe(true);
    expect((await fresh.call('record', { attempt_id: winning, observed: 'completed' })).isError).toBe(true);
    expect((await fresh.call('record', { attempt_id: winning, observed: 'submitted' })).structuredContent).toMatchObject({ state: 'submitted' });
    expect((await fresh.call('record', { attempt_id: winning, observed: 'completed', result: 'test content' })).isError).toBe(true);
    expect((await fresh.call('record', { attempt_id: winning, observed: 'completed' })).structuredContent).toMatchObject({ state: 'completed' });
    expect((await fresh.call('record', { attempt_id: winning, observed: 'submitted' })).structuredContent).toMatchObject({ state: 'completed' });
  } finally {
    for (const stop of close) await stop();
    rmSync(directory, { recursive: true, force: true });
  }
}, 20000);
