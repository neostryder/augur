import { readFileSync } from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';

const script = readFileSync(new URL('../../../apps/desktop/src-tauri/src/readers/m365-copilot.js', import.meta.url), 'utf8');

async function read({ workIq = 'true', temporary = 'false', account = 'Fixture, Work account',
  hostname = 'copilot.cloud.microsoft', visibleLogin = false } = {}) {
  vi.useFakeTimers();
  const reports: unknown[] = [];
  const location = { hostname, protocol: 'https:', set href(value: string) {
    reports.push(JSON.parse(new URL(value).searchParams.get('data')!));
  } };
  const node = (attr: string, value: string) => ({ getAttribute: (name: string) => name === attr ? value : null });
  const document = {
    querySelectorAll: () => [node('aria-label', account)],
    querySelector: (selector: string) => {
      if (selector.includes('Work IQ')) return node('aria-checked', workIq);
      if (selector.includes('Temporary chat')) return node('aria-checked', temporary);
      return { getClientRects: () => visibleLogin ? [{}] : [] };
    },
  };
  const window = {} as { top?: unknown };
  window.top = window;
  new Function('window', 'document', 'location', script)(window, document, location);
  await vi.advanceTimersByTimeAsync(25000);
  return reports;
}

afterEach(() => vi.useRealTimers());

it.each([{}, { workIq: 'false' }, { temporary: 'true' }, { account: 'Fixture, Personal account' }])(
  'verifies only a work session with Work IQ on and a regular chat (%j)', async input => {
    expect(await read(input)).toEqual([Object.keys(input).length ? { signedIn: false, reason: 'unknown' } : { signedIn: true }]);
  });

it('requires a visible Microsoft sign-in control before reporting that sign-in is needed', async () => {
  const hostname = 'login.microsoftonline.com';
  expect(await read({ hostname, visibleLogin: true })).toEqual([{ signedIn: false, reason: 'signin' }]);
  expect(await read({ hostname })).toEqual([]);
  expect(await read({ hostname: 'unrelated.example', visibleLogin: true })).toEqual([]);
});
