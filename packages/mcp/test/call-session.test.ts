import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createTranscriptLookup } from '../src/call-session.js';

const claudeDir = '/config', now = 21600100;
const path = (file: string) => join(claudeDir, 'projects', 'work', file);
const toolUseId = 'toolu_01Abc', match = JSON.stringify({ id: toolUseId });

function rig(files: [file: string, mtimeMs: number, tail?: string][] = []) {
  const transcripts = files.map(([file, mtimeMs]) => ({ path: path(file), mtimeMs }));
  const tails = new Map(files.map(([file, , tail]) => [path(file), tail]));
  return {
    claudeDir, now: () => now,
    listTranscripts: vi.fn((_dir: string) => transcripts),
    readTail: vi.fn((file: string, _bytes: number) => tails.get(file)),
    sleep: vi.fn(async (_ms: number) => {}),
  };
}

describe('createTranscriptLookup', () => {
  it('finds the newest transcript and returns its file name without the extension', async () => {
    const opts = rig([['older.jsonl', now - 1, match], ['newest.jsonl', now, match]]);
    expect(await createTranscriptLookup(opts)(toolUseId)).toBe('newest');
    expect(opts.listTranscripts).toHaveBeenCalledWith(claudeDir);
    expect(opts.readTail.mock.calls).toEqual([[path('newest.jsonl'), 1048576]]);
    expect(opts.sleep).not.toHaveBeenCalled();
  });

  it('tries an older transcript and starts there on the next call after a hit', async () => {
    const opts = rig([['older.jsonl', now - 1, match], ['newest.jsonl', now, '']]);
    const sessionOf = createTranscriptLookup({ ...opts, tailBytes: 32 });
    expect(await sessionOf(toolUseId)).toBe('older');
    expect(opts.readTail.mock.calls).toEqual([[path('newest.jsonl'), 32], [path('older.jsonl'), 32]]);
    opts.readTail.mockClear();
    expect(await sessionOf(toolUseId)).toBe('older');
    expect(opts.readTail.mock.calls).toEqual([[path('older.jsonl'), 32]]);
  });

  it('skips transcripts older than the age limit', async () => {
    const opts = rig([['stale.jsonl', now - 11, match], ['recent.jsonl', now - 10, '']]);
    expect(await createTranscriptLookup({ ...opts, maxAgeMs: 10, retries: 1 })(toolUseId)).toBeUndefined();
    expect(opts.readTail.mock.calls).toEqual([[path('recent.jsonl'), 1048576]]);
  });

  it('reads at most the requested number of recent files', async () => {
    const opts = rig([['older.jsonl', now - 1, match], ['newest.jsonl', now, '']]);
    expect(await createTranscriptLookup({ ...opts, maxFiles: 1, retries: 1 })(toolUseId)).toBeUndefined();
    expect(opts.readTail.mock.calls).toEqual([[path('newest.jsonl'), 1048576]]);
  });

  it('retries until a transcript contains the id on the third attempt', async () => {
    const opts = rig([['session.jsonl', now, match]]);
    opts.readTail.mockReturnValueOnce('').mockReturnValueOnce('');
    expect(await createTranscriptLookup(opts)(toolUseId)).toBe('session');
    expect(opts.listTranscripts).toHaveBeenCalledTimes(3);
    expect(opts.sleep.mock.calls).toEqual([[150], [150]]);
  });

  it('stops after the requested number of attempts', async () => {
    const opts = rig();
    expect(await createTranscriptLookup({ ...opts, retries: 4, retryDelayMs: 2 })(toolUseId)).toBeUndefined();
    expect(opts.listTranscripts).toHaveBeenCalledTimes(4);
    expect(opts.sleep.mock.calls).toEqual([[2], [2], [2]]);
  });

  it.each(['short', 'toolu_"bad"', 'a'.repeat(129)])('rejects malformed tool-use id %s without listing or reading', async id => {
    const opts = rig();
    expect(await createTranscriptLookup(opts)(id)).toBeUndefined();
    expect(opts.listTranscripts).not.toHaveBeenCalled();
    expect(opts.readTail).not.toHaveBeenCalled();
  });

  it.each(['bad session.jsonl', '.jsonl'])('rejects the invalid session file name %s', async file => {
    const opts = rig([[file, now, match]]);
    expect(await createTranscriptLookup({ ...opts, retries: 1 })(toolUseId)).toBeUndefined();
  });

  it('returns undefined when the transcript cannot be read', async () => {
    const opts = rig([['session.jsonl', now]]);
    expect(await createTranscriptLookup({ ...opts, retries: 1 })(toolUseId)).toBeUndefined();
    opts.readTail.mockImplementation(() => { throw new Error('unreadable'); });
    expect(await createTranscriptLookup(opts)(toolUseId)).toBeUndefined();
  });

  it('does not match an id inside a longer quoted string', async () => {
    const opts = rig([['session.jsonl', now, JSON.stringify({ id: toolUseId + 'XYZ' })]]);
    expect(await createTranscriptLookup({ ...opts, retries: 1 })(toolUseId)).toBeUndefined();
  });
});
