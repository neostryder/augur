import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { resolveHostSession } from '../src/host-session.js';

const claudeDir = '/config';
const sessionPath = (file: string) => join(claudeDir, 'sessions', file);

function rig(files: Record<string, string> = {}, parents: Record<number, number> = { 10: 20, 20: 30 }) {
  const contents = new Map(Object.entries(files).map(([file, text]) => [sessionPath(file), text]));
  return { startPid: 10, claudeDir, parentOf: vi.fn((pid: number) => parents[pid]), readFile: vi.fn((path: string) => contents.get(path)) };
}

describe('resolveHostSession', () => {
  it('finds a session two levels up and reads only PID JSON files', () => {
    const opts = rig({ '10.hash.key': '{"sessionId":"key"}', '30.json': '{"sessionId":"host-30"}' });
    expect(resolveHostSession(opts)).toEqual({ sessionId: 'host-30' });
    expect(opts.readFile.mock.calls).toEqual(['10.json', '20.json', '30.json'].map(file => [sessionPath(file)]));
  });

  it('uses the nearest ancestor with a session', () => {
    const opts = rig({ '20.json': '{"sessionId":"host-20"}', '30.json': '{"sessionId":"host-30"}' });
    expect(resolveHostSession(opts)).toEqual({ sessionId: 'host-20' });
    expect(opts.parentOf.mock.calls).toEqual([[10]]);
  });

  it.each([
    ['missing', {}],
    ['empty', { sessionId: '' }],
    ['too long', { sessionId: 'a'.repeat(129) }],
    ['contains a space', { sessionId: 'host 10' }],
  ])('skips a session id that is %s', (_case, data) => {
    const opts = rig({ '10.json': JSON.stringify(data), '20.json': '{"sessionId":"host-20"}' });
    expect(resolveHostSession(opts)).toEqual({ sessionId: 'host-20' });
  });

  it('strips leading emoji, collapses whitespace, and caps the title at 80 characters', () => {
    const name = ` \u{1F680} Review\t  notes\n${'x'.repeat(80)}`;
    const opts = rig({ '10.json': JSON.stringify({ sessionId: 'host-10', name }) });
    expect(resolveHostSession(opts)).toEqual({ sessionId: 'host-10', title: `Review notes ${'x'.repeat(67)}` });
  });

  it.each(['', ' \u{1F680} '])('omits a name with no letters or digits', name => {
    const opts = rig({ '10.json': JSON.stringify({ sessionId: 'host-10', name }) });
    expect(resolveHostSession(opts)).toEqual({ sessionId: 'host-10' });
  });

  it('stops at maxDepth', () => {
    const opts = rig({ '30.json': '{"sessionId":"host-30"}' });
    expect(resolveHostSession({ ...opts, maxDepth: 2 })).toBeUndefined();
    expect(opts.readFile.mock.calls).toEqual([[sessionPath('10.json')], [sessionPath('20.json')]]);
    expect(opts.parentOf.mock.calls).toEqual([[10]]);
  });

  it('stops on a parent cycle', () => {
    const opts = rig({}, { 10: 20, 20: 10 });
    expect(resolveHostSession(opts)).toBeUndefined();
    expect(opts.parentOf.mock.calls).toEqual([[10], [20]]);
  });

  it('returns undefined for an unreadable session file', () => {
    const opts = rig({ '20.json': '{"sessionId":"host-20"}' });
    opts.readFile.mockImplementationOnce(() => { throw new Error('unreadable'); });
    expect(resolveHostSession(opts)).toBeUndefined();
    expect(opts.parentOf).not.toHaveBeenCalled();
  });

  it('returns undefined for malformed JSON', () => {
    const opts = rig({ '10.json': '{', '20.json': '{"sessionId":"host-20"}' });
    expect(resolveHostSession(opts)).toBeUndefined();
    expect(opts.parentOf).not.toHaveBeenCalled();
  });

  it.each([undefined, 0, -1])('returns undefined when no session is found and the last parent is %s', parent => {
    const opts = rig();
    opts.parentOf.mockReturnValue(parent);
    expect(resolveHostSession(opts)).toBeUndefined();
    expect(opts.readFile.mock.calls).toEqual([[sessionPath('10.json')]]);
  });
});
