import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';

const script = readFileSync(new URL('../../../apps/desktop/src-tauri/src/readers/higgsfield.js', import.meta.url), 'utf8');

async function read(total: number, rows: string[][], challenge = false, hostname = 'higgsfield.ai'): Promise<Record<string, unknown> | null> {
  let reported: Record<string, unknown> | null = null;
  const block = { innerText: `Active unlimited models ${total} model${total === 1 ? '' : 's'}` };
  const table = { innerText: 'Model Name Starts Expires Status', parentElement: block,
    querySelectorAll: () => rows.map(cells => ({ querySelectorAll: () => cells.map(innerText => ({ innerText })) })) };
  const document = { title: challenge ? 'Just a moment' : 'Subscription', readyState: 'complete', body: { innerText: 'Sign out' },
    querySelector: () => null, querySelectorAll: () => [table] };
  const location = { hostname, set href(value: string) { reported = JSON.parse(decodeURIComponent(value.split('data=')[1]!)); } };
  const window = {} as { top?: unknown }; window.top = window;
  new Function('window', 'document', 'location', script)(window, document, location);
  await vi.advanceTimersByTimeAsync(26000);
  return reported;
}

describe('Higgsfield website reader', () => {
  afterEach(() => vi.useRealTimers());
  it('reports the first page and marks missing pages', async () => {
    vi.useFakeTimers();
    const row = ['Example Unlimited\n7-day, 2K quality', 'Jan 2, 2027', 'Jan 9, 2027', 'Active'];
    expect(await read(12, [row])).toEqual({ signedIn: true, complete: false, total: 12,
      offers: [{ name: row[0], starts: row[1], expires: row[2], status: row[3] }] });
  });
  it('does not turn an empty loading table into a claim that no offers exist', async () => {
    vi.useFakeTimers();
    expect(await read(0, [])).toEqual({ signedIn: true, offers: null, complete: false });
  });
  it('reads a single model', async () => {
    vi.useFakeTimers();
    const row = ['Example Unlimited', 'Jan 2, 2027', 'Jan 9, 2027', 'Active'];
    expect(await read(1, [row])).toMatchObject({ signedIn: true, complete: true, total: 1 });
  });
  it('does not read offers from a redirected sign-in host', async () => {
    vi.useFakeTimers();
    expect(await read(1, [['Example', 'a', 'b', 'Active']], false, 'login.example.test')).toEqual({ signedIn: false, reason: 'signin' });
  });
  it('reports a challenge without reporting account data', async () => {
    vi.useFakeTimers();
    expect(await read(0, [], true)).toEqual({ signedIn: false, reason: 'challenge' });
  });
});
