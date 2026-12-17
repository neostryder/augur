import { describe, expect, it } from 'vitest';
import { ServiceError } from '@augur/augurd/client';
import { withServiceRetry } from '../src/retry.js';

const down = (code = 'unreachable', detail = 'ENOENT') => new ServiceError(code, `The service is not running (${detail}).`);
function setup(failures: Array<Error | null>) {
  const calls: string[] = [], waits: number[] = [];
  let clock = 0;
  const inner = (async (method: string) => { calls.push(method); const f = failures.shift(); if (f) throw f; return { ok: method }; }) as never;
  const call = withServiceRetry(inner, async ms => { waits.push(ms); clock += ms; }, () => clock, 20_000);
  return { call: call as unknown as (m: string) => Promise<unknown>, calls, waits };
}

describe('service restarts', () => {
  it('asks a read again until the service is back', async () => {
    const t = setup([down(), down('closed'), down('timeout'), null]);
    expect(await t.call('result')).toEqual({ ok: 'result' });
    expect(t.calls).toHaveLength(4);
    expect(t.waits).toEqual([1000, 2000, 4000]);
  });

  it('asks a change again only when the connection was never made', async () => {
    const refused = setup([down('unreachable', 'ENOENT'), down('unreachable', 'ECONNREFUSED'), null]);
    expect(await refused.call('submit')).toEqual({ ok: 'submit' });
    expect(refused.calls).toHaveLength(3);
    for (const e of [down('unreachable', 'ECONNRESET'), down('closed'), down('timeout')]) {
      const t = setup([e, null]);
      await expect(t.call('submit')).rejects.toBe(e);
      expect(t.calls).toEqual(['submit']);
    }
  });

  it('does not hide an answer from a running service', async () => {
    const rejected = new ServiceError('bad_request', 'No such route.');
    const t = setup([rejected, null]);
    await expect(t.call('result')).rejects.toBe(rejected);
    expect(t.calls).toHaveLength(1);
  });

  it('gives up with the last error after the window', async () => {
    const t = setup(Array.from({ length: 50 }, () => down()));
    await expect(t.call('routes')).rejects.toMatchObject({ code: 'unreachable' });
    expect(t.waits.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(20_000);
    expect(t.waits.at(-1)).toBe(5000);
  });
});
