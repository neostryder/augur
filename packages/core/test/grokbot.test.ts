import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import type { Host, ProviderSettings } from '../src/types.js';
import { grok, grokBotMeter } from '../src/providers/grok.js';

const script = readFileSync(new URL('../../../apps/desktop/src-tauri/src/readers/grokbot.js', import.meta.url), 'utf8');

/** Fakes window, document, location and fetch for the script, then collects the payload it would send to augur.invalid. */
async function read(answer: { status: number; body?: unknown }, hostname = 'cursor.com'): Promise<Record<string, unknown> | null> {
  let reported: Record<string, unknown> | null = null;
  const document = { title: 'Usage', readyState: 'complete', querySelector: () => null };
  const location = { hostname, set href(v: string) { reported = JSON.parse(decodeURIComponent(v.split('data=')[1]!)); } };
  const fetcher = async () => ({ status: answer.status, ok: answer.status === 200, json: async () => answer.body });
  const window = {} as { top?: unknown };
  window.top = window;
  new Function('window', 'document', 'location', 'fetch', script)(window, document, location, fetcher);
  await vi.advanceTimersByTimeAsync(26000);
  return reported;
}

const status = {
  usagePercent: 19.736199, currentPeriodStart: '2026-12-24T23:27:05.060Z', nextResetTimestampUtc: '2026-12-31T23:27:05.060Z',
  hasNonZeroIncludedLimit: true, grokPlanLabel: 'SuperGrok', holidayDoubleUsage: true, cursorPlanName: 'Free',
};
const reading = { usagePercent: 19.736199, periodStart: status.currentPeriodStart, resetsAt: status.nextResetTimestampUtc, hasLimit: true, plan: 'SuperGrok', doubled: true };

describe('Grok Bot reader', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('reports only the fields Augur uses', async () => {
    vi.useFakeTimers();
    expect(await read({ status: 200, body: status })).toEqual({ signedIn: true, status: reading });
  });

  it.each([
    [{ status: 401 }, 'cursor.com', 'signin'],
    [{ status: 200, body: status }, 'accounts.spacexsi.com', 'signin'],
    [{ status: 500 }, 'cursor.com', 'unread'],
  ] as const)('answer %o on %s is %s', async (answer, hostname, reason) => {
    vi.useFakeTimers();
    expect(await read(answer, hostname)).toEqual({ signedIn: false, reason });
  });
});

const billing = { config: { creditUsagePercent: 0, currentPeriod: { type: 'USAGE_PERIOD_TYPE_WEEKLY', start: '2026-12-30T23:29:34Z', end: '2027-01-06T23:29:34Z' } } };

function host(webSession: Host['webSession']): Host {
  return {
    now: () => new Date('2026-12-31T00:00:00Z'),
    readHomeFile: async () => JSON.stringify({ login: { key: 'test', expires_at: '2027-01-30T00:00:00Z' } }),
    http: async () => ({ status: 200, body: JSON.stringify(billing) }),
    webSession,
  } as unknown as Host;
}

const run = (web: Host['webSession'], settings: ProviderSettings = { web: true }) => grok.fetch(host(web), settings);

describe('Grok Bot limit on the SpaceXSI card', () => {
  it('adds a second bar after the SuperGrok one', async () => {
    const result = await run(async () => ({ signedIn: true, status: reading }));
    expect(result.meters.map(m => m.id)).toEqual(['supergrok', 'grokbot_scoped']);
    expect(result.meters[1]).toMatchObject({ label: 'Weekly Grok Bot limit', usedPct: 19.7, resetsAt: status.nextResetTimestampUtc,
      windowKind: 'weekly', windowSeconds: 604800, detail: 'Doubled for holiday', active: false });
    expect(result.notes).toEqual({ webSessions: { grokbot: true } });
  });

  it('is not read while the setting is off', async () => {
    const web = vi.fn(async () => ({ signedIn: true, status: reading }));
    const result = await run(web, {});
    expect(web).not.toHaveBeenCalled();
    expect(result.meters.map(m => m.id)).toEqual(['supergrok']);
  });

  it.each([
    ['signin', { grokBotSignIn: true }],
    ['challenge', { grokBotChallenge: true }],
    ['unread', undefined],
  ])('keeps the SuperGrok reading when cursor.com answers %s', async (reason, notes) => {
    const result = await run(async () => ({ signedIn: false, reason }));
    expect(result.meters.map(m => m.id)).toEqual(['supergrok']);
    expect(result.notes).toEqual(notes);
  });

  it('keeps the SuperGrok reading when the window fails', async () => {
    const result = await run(async () => { throw new Error('timed out'); });
    expect(result.meters.map(m => m.id)).toEqual(['supergrok']);
  });

  it('shows no bar without a limit', () => {
    expect(grokBotMeter({ ...reading, hasLimit: false })).toBeNull();
    expect(grokBotMeter({ ...reading, usagePercent: null })).toBeNull();
  });
});
