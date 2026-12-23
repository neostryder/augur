import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { claudeExec, copilotExec } from '../src/adapters/index.js';
import { runClaudeStream } from '../src/adapters/claude-stream.js';
import { activeCodexTurn, queueSteer, readSteer } from '../src/codex-steering.js';
import { request } from './harness.js';

describe('native Claude Code input', () => {
  it.each([true, false])('counts a steer as applied only with same-turn evidence (%s)', async didFold => {
    const dir = mkdtempSync(join(tmpdir(), 'augur-claude-stream-'));
    const stdin = new PassThrough(), stdout = new PassThrough();
    const input = createInterface({ input: stdin })[Symbol.asyncIterator]();
    const print = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const runner = runClaudeStream({ stdin, stdout } as unknown as ChildProcessWithoutNullStreams, dir, { type: 'user', message: { role: 'user', content: 'First.' } });
    const emit = (frame: object) => stdout.write(JSON.stringify(frame) + '\n');
    try {
      const start = JSON.parse((await input.next()).value as string);
      emit({ type: 'stream_event', user_message_uuid: start.uuid, user_message_uuids: [start.uuid] });
      await vi.waitFor(() => expect(activeCodexTurn(dir)).toBe(start.uuid));
      const id = randomUUID();
      queueSteer(dir, id, start.uuid, 'Change direction.');
      const instruction = JSON.parse((await input.next()).value as string);
      expect(instruction).toMatchObject({ uuid: id, priority: 'now', message: { content: 'Change direction.' } });
      emit({ type: 'user', uuid: id, isReplay: true });
      expect(readSteer(dir, id)?.state).toBe('sending');
      emit({ type: 'result', subtype: 'success', result: 'Finished.', user_message_uuid: start.uuid, user_message_uuids: didFold ? [start.uuid, id] : [start.uuid] });
      await runner;
      expect(readSteer(dir, id)?.state).toBe(didFold ? 'applied' : 'unconfirmed');
      expect(activeCodexTurn(dir)).toBeNull();
      if (!didFold) expect(JSON.parse((await input.next()).value as string).request).toEqual({ subtype: 'cancel_async_message', message_uuid: id });
    } finally {
      stdout.end();
      await runner;
      print.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20000);

  it('passes an image as native Claude content or a Copilot CLI attachment', () => {
    const dir = mkdtempSync(join(tmpdir(), 'augur-cli-image-'));
    try {
      const path = join(dir, 'fixture.png');
      writeFileSync(path, Buffer.from([0, 1, 2, 3]));
      const ctx = { prompt: 'Identify the image.', jobDir: dir, workspace: null, attachments: [{ path, kind: 'image' as const, bytes: 4 }] };
      const job = request({}, dir);
      const claude = claudeExec.plan(job, { adapter: 'claude-exec', model: 'claude/opus', options: { command: 'claude', model: 'opus', vision: true } }, ctx);
      expect(claude.args).toContain('stream-json');
      expect(JSON.parse(claude.stdin!).message.content[1]).toEqual({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAECAw==' } });
      const copilot = copilotExec.plan(job, { adapter: 'copilot-exec', model: 'copilot/sol', options: { command: 'copilot', model: 'sol', vision: true } }, ctx);
      expect(copilot.args.slice(-2)).toEqual(['--attachment', path]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
