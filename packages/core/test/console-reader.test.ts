import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import type { Host } from '../src/types.js';
import { claudeApi, consoleReading } from '../src/providers/claude-api.js';
import { calculatePace } from '../src/pace.js';
import { evaluateAlerts } from '../src/alerts.js';
import { defaultConfig } from '../src/config.js';

const script = readFileSync(new URL('../../../apps/desktop/src-tauri/src/readers/console.js', import.meta.url), 'utf8');

type Answer = { ok: boolean; body?: unknown };
/** Fakes window, document, location and fetch for the script, then collects the payload it would send to augur.invalid. */
async function read(answers: Record<string, Answer>, page: { hostname?: string; title?: string; challenge?: boolean } = {}): Promise<Record<string, unknown> | null> {
  let reported: Record<string, unknown> | null = null;
  const document = { title: page.title ?? 'Billing', readyState: 'complete', querySelector: (sel: string) => (page.challenge && sel.includes('cf-turnstile') ? {} : null) };
  const location = { hostname: page.hostname ?? 'platform.claude.com', set href(v: string) { reported = JSON.parse(decodeURIComponent(v.split('data=')[1]!)); } };
  const fetcher = async (url: string) => {
    const hit = answers[url.split('?')[0]!];
    return { ok: hit?.ok ?? false, json: async () => hit?.body };
  };
  const window = {} as { top?: unknown };
  window.top = window;
  new Function('window', 'document', 'location', 'fetch', script)(window, document, location, fetcher);
  await vi.advanceTimersByTimeAsync(26000);
  return reported;
}

const credits = {
  amount: 46055, currency: 'USD', balance: { money: null, credits: { amount_minor: 46055, exponent: 2 } }, auto_reload_settings: null,
  promo_tranches: [{ name: 'API credit (Team)', remaining_amount_minor_units: 45627, granted_amount_minor_units: 50000, expires_at: '2026-11-27T00:00:00Z', granted_at: '2026-10-29T03:20:53.517000Z', id: 'never-read', scope: { kind: 'scoped' } }],
};

describe('Claude Console credit reader', () => {
  afterEach(() => { vi.useRealTimers(); });

  it.each([
    ['2026-11-25T10:27:18-07:00', '2026-11-25T17:27:18.000Z'],
    [null, '2026-11-27T00:00:00.000Z'],
    ['invalid', '2026-11-27T00:00:00.000Z'],
  ] as const)('shown_expires_at = %s', async (shown, expected) => {
    vi.useFakeTimers();
    const grant = { ...credits.promo_tranches[0]!, shown_expires_at: shown };
    const r = await read({
      '/api/organizations': { ok: true, body: [{ uuid: 'org-1' }] },
      '/api/organizations/org-1/prepaid/credits': { ok: true, body: { ...credits, promo_tranches: [grant] } },
    });
    const end = Date.parse(expected);
    const before = consoleReading(r?.accounts, new Date(end - 1));
    expect(before.meters[0]).toMatchObject({
      resetsAt: expected, windowSeconds: Math.round((end - Date.parse(grant.granted_at)) / 1000),
      detail: '456.27 of 500 left',
    });
    expect(consoleReading(r?.accounts, new Date(end)).meters).toEqual([]);
  });

  it('reports the credit, each promotional grant and the month so far for an organization, and only the fields Augur uses', async () => {
    vi.useFakeTimers();
    const r = await read({
      '/api/organizations': { ok: true, body: [{ uuid: 'org-1', name: 'Personal' }] },
      '/api/organizations/org-1/prepaid/credits': { ok: true, body: credits },
      '/api/organizations/org-1/current_spend': { ok: true, body: { amount: 4045, resets_at: '2026-12-01T00:00:00Z' } },
    });
    expect(r).toEqual({ signedIn: true, accounts: [{ name: 'Personal', currency: 'USD', exponent: 2, balanceMinor: 46055,
      promos: [{ name: 'API credit (Team)', remainingMinor: 45627, grantedMinor: 50000, expiresAt: '2026-11-27T00:00:00Z', grantedAt: '2026-10-29T03:20:53.517000Z' }],
      spendMinor: 4045, spendResetsAt: '2026-12-01T00:00:00Z' }] });
  });

  it('skips an organization with no credit answer, and keeps one whose spend call fails', async () => {
    vi.useFakeTimers();
    const r = await read({
      '/api/organizations': { ok: true, body: [{ uuid: 'a' }, { uuid: 'b', name: 'B' }] },
      '/api/organizations/a/prepaid/credits': { ok: false },
      '/api/organizations/b/prepaid/credits': { ok: true, body: { ...credits, promo_tranches: [] } },
      '/api/organizations/b/current_spend': { ok: false },
    });
    expect(r).toEqual({ signedIn: true, accounts: [{ name: 'B', currency: 'USD', exponent: 2, balanceMinor: 46055, promos: [], spendMinor: null, spendResetsAt: null }] });
  });

  it('says signed out when the organizations call is refused or the page is not the Console, and a challenge when Cloudflare holds the page', async () => {
    vi.useFakeTimers();
    expect(await read({ '/api/organizations': { ok: false } })).toEqual({ signedIn: false, reason: 'signin' });
    expect(await read({}, { hostname: 'accounts.google.com' })).toEqual({ signedIn: false, reason: 'signin' });
    expect(await read({}, { title: 'Just a moment...', challenge: true })).toEqual({ signedIn: false, reason: 'challenge' });
  });
});

describe('Claude API credit from the Console', () => {
  const now = new Date('2026-11-08T12:00:00Z');
  const account = { currency: 'USD', exponent: 2, balanceMinor: 46055, spendMinor: 4045, spendResetsAt: '2026-12-01T00:00:00Z',
    promos: [{ name: 'Small', remainingMinor: 300, grantedMinor: 500, expiresAt: '2026-12-31T00:00:00Z' }, { name: 'API credit (Team)', remainingMinor: 45627, grantedMinor: 50000, grantedAt: '2026-10-29T03:20:53Z', expiresAt: '2026-11-27T00:00:00Z' }, { name: 'Gone', remainingMinor: 100, grantedMinor: 90000, expiresAt: '2026-10-01T00:00:00Z' }] };
  const host = (web: unknown | 'fail', seen: unknown[] = []) => ({ now: () => now, webSession: async (site: string, o?: { fresh?: boolean }) => { seen.push([site, o?.fresh]); if (web === 'fail') throw new Error('no window'); return web; } }) as unknown as Host;

  it('shows the largest unexpired grant as a monthly bar that renews on its end date, with the credit left and the spend', () => {
    const out = consoleReading([account], now);
    expect(out.meters).toEqual([
      { id: 'monthly_credit', label: 'Monthly credit', usedPct: 8.7, resetsAt: '2026-11-27T00:00:00.000Z', windowSeconds: 2493547, windowKind: 'monthly', detail: '456.27 of 500 left' },
    ]);
    expect(out.money).toEqual([
      { id: 'credit', label: 'API credit left', amount: 460.55, currency: 'USD' },
      { id: 'spend', label: 'Spend this month', amount: 40.45, currency: 'USD', detail: 'Resets 2026-12-01 UTC', resetsAt: '2026-12-01T00:00:00.000Z' },
    ]);
    expect(out.notes).toEqual({ webSessions: { console: true } });
  });

  it('keeps the grant window and the spend reset apart, and never fills in one from the other', () => {
    const spend = (a: object) => consoleReading([a], now).money.find(m => m.id === 'spend');
    const meter = consoleReading([account], now).meters[0]!;
    expect(consoleReading([{ ...account, spendResetsAt: '2026-12-15T00:00:00Z' }], now).meters[0]).toEqual(meter);
    expect(spend({ ...account, promos: [] })).toEqual(spend(account));
    for (const spendResetsAt of [null, '', 'invalid']) {
      expect(spend({ ...account, spendResetsAt })).toMatchObject({ amount: 40.45, detail: null });
      expect(consoleReading([{ ...account, spendResetsAt }], now).meters[0]).toEqual(meter);
    }
  });

  it.each([
    ['2026-11-30T17:00:00-07:00', '2026-12-01T00:00:00.000Z'],
    ['2026-12-01T09:00:00+09:00', '2026-12-01T00:00:00.000Z'],
    ['2026-12-01T01:00:00+02:00', '2026-11-30T23:00:00.000Z'],
  ])('dates the spend reset %s in UTC, as the budget bar does', (spendResetsAt, expected) => {
    const out = consoleReading([{ ...account, promos: [], spendResetsAt }], now, 100);
    expect(out.money.find(m => m.id === 'spend')).toMatchObject({ detail: `Resets ${expected.slice(0, 10)} UTC`, resetsAt: expected });
    expect(out.meters[0]!.resetsAt).toBe(expected);
  });

  it.each([[200, 50], [50, 200]])('does not read a budget edit from $%i to $%i as a change in spending', (before, after) => {
    const meter = (budget: number) => consoleReading([account], now, budget).meters.find(m => m.id === 'monthly_budget')!;
    const history = [3, 2, 1, 0].map(hours => ({ t: new Date(now.getTime() - hours * 3600000).toISOString(),
      'claude-api': { monthly_budget: meter(hours > 1 ? before : after).usedPct!, $spend: 40.45 } }));
    const pace = calculatePace(meter(after), history, 'claude-api', now);
    expect(pace).toEqual(calculatePace(meter(after), [], 'claude-api', now));
    expect(pace.ratePctPerHour).toBeCloseTo(meter(after).usedPct! / (7.5 * 24));
  });

  it('paces spend against the configured budget on the spend reset, and leaves the grant bar as it was', async () => {
    const plain = consoleReading([account], now);
    const out = await claudeApi.fetch(host({ signedIn: true, accounts: [account] }), { web: true, monthlyBudgetUsd: '50' });
    expect(out.meters).toEqual([plain.meters[0], { id: 'monthly_budget', label: 'Monthly budget', usedPct: 80.9, resetsAt: '2026-12-01T00:00:00.000Z',
      windowSeconds: 30 * 86400, windowKind: 'monthly', detail: '$40.45 of $50', windowPace: true }]);
    expect(out.money).toEqual(plain.money);
    const pace = calculatePace(out.meters[1]!, [], 'claude-api', now);
    expect(pace.burnRatio).toBeCloseTo(0.191 / 0.75);
    expect(pace.willExhaustBeforeReset).toBe(true);
    const snapshot = { schema: 1 as const, generatedAt: now.toISOString(), providers: { 'claude-api': { ...out, id: 'claude-api', name: 'Claude API', ok: true, stale: false, fetchedAt: null, error: null } } };
    const alerts = evaluateAlerts(snapshot, [], { ...defaultConfig().alerts, enabled: true, pctThresholds: [80], paceRatio: { session: null, weekly: null, other: 0.5 } }, {}).alerts;
    expect(alerts.map(a => [a.meterId, a.kind, a.resetsAt])).toEqual([
      ['monthly_budget', 'percent', '2026-12-01T00:00:00.000Z'], ['monthly_budget', 'pace', '2026-12-01T00:00:00.000Z']]);
  });

  it.each([undefined, '', 'invalid', '0', '-10', 'Infinity'])('has no default budget, so %s adds no bar', async (monthlyBudgetUsd) => {
    const out = await claudeApi.fetch(host({ signedIn: true, accounts: [account] }), { web: true, monthlyBudgetUsd });
    expect(out.meters.map(m => m.id)).toEqual(['monthly_credit']);
  });

  it('draws the budget bar only from a dollar spend with a reset still to come, with or without a grant', () => {
    const budget = (a: object, at = now) => consoleReading([{ ...account, promos: [], ...a }], at, 100).meters;
    expect(budget({})).toMatchObject([{ id: 'monthly_budget', detail: '$40.45 of $100' }]);
    expect(budget({ spendMinor: 0 })).toMatchObject([{ usedPct: 0 }]);
    expect(budget({ spendMinor: 25000 })).toMatchObject([{ usedPct: 100, detail: '$250.00 of $100' }]);
    for (const bad of [{ spendMinor: null }, { currency: 'EUR' }, { spendResetsAt: null }, { spendResetsAt: 'invalid' }, { spendResetsAt: '2026-11-01T00:00:00Z' }]) expect(budget(bad)).toEqual([]);
    expect(budget({}, new Date('2026-12-01T00:00:00Z'))).toEqual([]);
  });

  it('takes the window length from a UTC month reset, and gives no pace for any other reset', () => {
    const at = (spendResetsAt: string, when: string) => consoleReading([{ ...account, promos: [], spendResetsAt }], new Date(when), 100).meters[0]!;
    expect(at('2027-01-01T00:00:00Z', '2026-12-31T23:30:00Z').windowSeconds).toBe(31 * 86400);
    expect(at('2027-03-01T00:00:00Z', '2027-02-10T00:00:00Z').windowSeconds).toBe(28 * 86400);
    const other = at('2026-12-15T00:00:00Z', '2026-11-20T00:00:00Z');
    expect(other).toMatchObject({ resetsAt: '2026-12-15T00:00:00.000Z', windowSeconds: null });
    expect(calculatePace(other, [], 'claude-api', new Date('2026-11-20T00:00:00Z')).burnRatio).toBeNull();
  });

  it('gives no bar when no grant is unexpired, and a 30 day bar when the grant date is missing', () => {
    expect(consoleReading([{ ...account, promos: [account.promos[2]] }], now).meters).toEqual([]);
    const bare = consoleReading([{ ...account, promos: [{ remainingMinor: 25000, grantedMinor: 50000, expiresAt: '2026-11-27T00:00:00Z' }] }], now).meters[0]!;
    expect(bare).toMatchObject({ usedPct: 50, windowSeconds: 2592000, windowKind: 'monthly' });
  });

  it('reads only when turned on, asks to skip the cache only on a requested refresh, and names what is missing', async () => {
    const seen: unknown[] = [];
    expect((await claudeApi.fetch(host({ signedIn: true, accounts: [account] }, seen), {})).money).toEqual([]);
    expect(seen).toEqual([]);
    await claudeApi.fetch(host({ signedIn: true, accounts: [] }, seen), { web: true });
    await claudeApi.fetch(host({ signedIn: true, accounts: [] }, seen), { web: true }, { force: true });
    expect(seen).toEqual([['console', false], ['console', true]]);
    expect((await claudeApi.fetch(host({ signedIn: false, reason: 'signin' }), { web: true })).notes).toEqual({ consoleSignIn: true });
    expect((await claudeApi.fetch(host({ signedIn: false, reason: 'challenge' }), { web: true })).notes).toEqual({ consoleChallenge: true });
    expect(await claudeApi.fetch(host('fail'), { web: true })).toEqual({ meters: [], money: [] });
    expect(await claudeApi.fetch(host(null), { web: true })).toEqual({ meters: [], money: [] });
  });
});
