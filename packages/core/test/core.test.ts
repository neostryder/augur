import { describe, it, expect } from 'vitest';
import { readFile } from 'node:fs/promises';
import type { Host, ProviderPlugin, Snapshot, Meter } from '../src/types.js';
import { builtinProviders, claude, codex, grok, minimax, openrouter, fal, jev, copilot } from '../src/providers/index.js';
import { genericProvider, readPath, evaluate } from '../src/generic.js';
import { calculatePace } from '../src/pace.js';
import { appendHistory } from '../src/history.js';
import { fetchStatus } from '../src/status.js';
import { evaluateAlerts } from '../src/alerts.js';
import { collect, dueProviders, refreshInterval, DEFAULT_REFRESH_SECONDS, RETRY_SECONDS } from '../src/engine.js';
import { defaultConfig, migrateConfig } from '../src/config.js';
import { compareVersions, releaseChanges } from '../src/changelog.js';
import { providerSessionIssues } from '../src/session-health.js';
import { summaryLine, tooltip } from '../src/summary.js';

const fixture = async (name: string) => JSON.parse(await readFile(new URL(`./fixtures/${name}.json`, import.meta.url), 'utf8'));
it('shows subscription credits in summaries without labeling them dollars', () => {
  const config = defaultConfig(); config.providers = [{ id: 'higgsfield', enabled: true, settings: {} }];
  const snap = { schema: 1, generatedAt: '', providers: { higgsfield: { id: 'higgsfield', name: 'Higgsfield', ok: true, stale: false, fetchedAt: null, error: null, meters: [], money: [{ id: 'available_credits', label: 'Total available credits', amount: 12.5, currency: 'credits' }] } } } as Snapshot;
  expect(tooltip(snap, config)).toContain('12.50 credits');
  expect(summaryLine(snap, config)).toContain('12.50 credits left');
  expect(tooltip(snap, config)).not.toContain('$');
});
const at = new Date('2026-09-26T12:00:00Z');
const fakeHost = (respond: (url: string, headers: Record<string, string>, body?: string) => unknown): Host => ({
  platform: 'windows', now: () => at, secret: async () => 'test-only',
  http: async req => ({ status: 200, headers: {}, body: JSON.stringify(respond(req.url, req.headers ?? {}, req.body)) })
});
const fetchOne = async (plugin: ProviderPlugin, data: unknown, extra?: unknown, settings: Record<string, string | boolean | undefined> = {}) => {
  const host = fakeHost(url => url.includes('models/usage') ? extra : url.endsWith('/key') ? { data: (data as any).key } : url.endsWith('/credits') ? { data: (data as any).credits } : data);
  if (plugin === claude || plugin === codex || plugin === grok) {
    host.readHomeFile = async path => path.includes('.claude') ? JSON.stringify({ claudeAiOauth: { accessToken: 'test-only', expiresAt: at.getTime() + 9999999, subscriptionType: 'pro' } }) :
      path.includes('.codex') ? JSON.stringify({ tokens: { access_token: `a.${btoa(JSON.stringify({ exp: at.getTime() / 1000 + 99999 }))}.c`, account_id: 'test-only' } }) :
      JSON.stringify({ test: { key: 'test-only', expires_at: '2099-01-01T00:00:00Z' } });
  }
  return plugin.fetch(host, settings);
};

it('reports an expired Claude Code session despite a healthy usage reading, then clears on sign-in', async () => {
  const host = fakeHost(() => ({}));
  const config = defaultConfig();
  config.providers = [{ id: 'claude', enabled: true, settings: {} }];
  const plugin: ProviderPlugin = { ...claude, fetch: async () => ({ meters: [], money: [], notes: { resetsChallenge: true } }) };
  let expires = '2026-09-25T00:00:00Z';
  host.run = async (command, args) => {
    expect([command, ...args]).toEqual(['claude', 'auth', 'status']);
    return { code: 0, stdout: JSON.stringify({ loggedIn: true, loginExpiresAt: expires, email: 'PRIVATE_ACCOUNT' }), stderr: '' };
  };
  const expired = await collect(host, config, null, [plugin]);
  expect(expired.providers.claude?.ok).toBe(true);
  expect(providerSessionIssues(expired.providers.claude!)).toEqual(['cli', 'verification']);
  expect(tooltip(expired, config)).toMatch(/^Claude: Sign-in required/);
  expect(JSON.stringify(expired)).not.toContain('PRIVATE_ACCOUNT');
  expires = '2026-10-25T00:00:00Z';
  const signedIn = await collect(host, config, expired, [plugin], { force: true });
  expect(providerSessionIssues(signedIn.providers.claude!)).toEqual(['verification']);
  expect(tooltip(signedIn, config)).toMatch(/^Claude: Browser verification required/);
});

it('names the two Claude API monthly bars apart in short summaries, and leaves a lone monthly bar as it was', () => {
  const config = defaultConfig();
  config.providers = [{ id: 'claude-api', enabled: true, settings: {} }];
  const credit: Meter = { id: 'monthly_credit', label: 'Monthly credit', usedPct: 9, windowKind: 'monthly' };
  const budget: Meter = { id: 'monthly_budget', label: 'Monthly budget', usedPct: 81, windowKind: 'monthly' };
  const snap = (meters: Meter[]): Snapshot => ({ schema: 1, generatedAt: at.toISOString(), providers: { 'claude-api': { id: 'claude-api', name: 'Claude API', ok: true, stale: false, fetchedAt: null, error: null, meters, money: [] } } });
  for (const line of [tooltip, summaryLine]) {
    expect(line(snap([credit, budget]), config)).toBe('Claude API 9% mo credit, 81% mo budget');
    expect(line(snap([budget]), config)).toBe('Claude API 81% mo');
  }
});

describe('provider parsers', () => {
  it('parses Claude usage', async () => {
    const result = await fetchOne(claude, await fixture('claude'));
    expect(result.meters[0]?.id).toBe('session');
    expect(result.meters[0]?.windowSeconds).toBe(18000);
    expect(result.meters.some(m => m.windowKind === 'weekly')).toBe(true);
  });
  it('reports the limit resets a person enters for Claude, since its API does not', async () => {
    expect((await fetchOne(claude, await fixture('claude'))).notes?.resets_available).toBeUndefined();
    expect((await fetchOne(claude, await fixture('claude'), undefined, { resets: '1' })).notes?.resets_available).toBe(1);
    expect((await fetchOne(claude, await fixture('claude'), undefined, { resets: 'many' })).notes?.resets_available).toBeUndefined();
  });
  it('parses Codex usage', async () => {
    const result = await fetchOne(codex, await fixture('codex'));
    expect(result.meters.find(m => m.id === 'plan_weekly')?.usedPct).toBe((await fixture('codex')).rate_limit.primary_window.used_percent);
    expect(result.meters[0]?.windowSeconds).toBe(604800);
  });
  it('adds ChatGPT jobs to the Codex card without changing reported percentages', async () => {
    const data = await fixture('codex'), host = fakeHost(() => data);
    host.readHomeFile = async () => JSON.stringify({ tokens: { access_token: `a.${btoa(JSON.stringify({ exp: at.getTime() / 1000 + 99999 }))}.c` } });
    host.secret = async () => null;
    host.jobUsage = async since => {
      expect(since).toBe(at.getTime() - 7 * 86400000);
      const row = { route: 'web', model: 'chat', images: 0, costUsd: null, usage: null };
      return [{ ...row, provider: 'chatgpt', at: at.getTime() }, { ...row, provider: 'other', at: at.getTime() }, { ...row, provider: 'chatgpt', at: at.getTime() + 1 }];
    };
    const result = await codex.fetch(host, {});
    expect(result.notes?.chatgptJobsWeek).toBe(1);
    expect(result.meters.find(m => m.id === 'plan_weekly')?.usedPct).toBe(data.rate_limit.primary_window.used_percent);
  });
  it('parses Grok billing', async () => {
    const result = await fetchOne(grok, await fixture('grok'));
    expect(result.meters[0]?.id).toBe('supergrok');
    expect(result.meters[0]?.usedPct).toBe(48);
    expect(result.meters[0]?.windowSeconds).toBeGreaterThan(0);
    expect(result.money[0]?.id).toBe('prepaid');
  });
  it('reads an omitted Grok percentage as zero for a matching weekly period with no extra usage', async () => {
    const { config } = await fixture('grok');
    delete config.creditUsagePercent;
    delete config.productUsage;
    config.billingPeriodStart = config.currentPeriod.start;
    config.billingPeriodEnd = config.currentPeriod.end;

    const result = await fetchOne(grok, { config });
    expect(result.meters[0]).toMatchObject({ usedPct: 0, windowKind: 'weekly', resetsAt: '2026-09-30T23:29:34.031Z' });

    for (const changed of [
      { onDemandCap: { val: 100 } },
      { onDemandCap: { val: false } },
      { onDemandUsed: { val: 100 } },
      { billingPeriodStart: '2026-09-01T00:00:00Z' },
      { creditUsagePercent: null },
      { productUsage: [{ product: 'GrokBuild', usagePercent: 5 }] },
    ]) {
      const result = await fetchOne(grok, { config: { ...config, ...changed } });
      expect(result.meters[0]?.usedPct).toBeNull();
    }
  });
  it('reads Copilot credits against the spending cap', async () => {
    const data = { copilot_plan: 'enterprise', quota_reset_date_utc: '2026-10-01T00:00:00.000Z', quota_snapshots: { premium_interactions: { credits_used: 253, overage_permitted: true, unlimited: true } } };
    const host = fakeHost(() => data);
    host.run = async (command, args) => command === 'gh' && args.join(' ') === 'auth token' ? { code: 0, stdout: 'test-only', stderr: '' } : { code: 1, stdout: '', stderr: '' };
    const result = await copilot.fetch(host, { capUsd: '250' });
    const meter = result.meters[0]!;
    expect(meter.id).toBe('monthly_credits');
    expect(meter.usedPct).toBe(1);
    expect(meter.resetsAt).toBe('2026-10-01T00:00:00.000Z');
    expect(meter.windowKind).toBe('monthly');
    expect(result.money[0]).toMatchObject({ amount: 2.53, total: 250 });
    expect((await copilot.fetch(host, {})).meters[0]!.usedPct).toBe(1);
    host.run = async () => ({ code: 1, stdout: '', stderr: 'not logged in' });
    await expect(copilot.fetch(host, {})).rejects.toThrow('gh auth login');
  });
  it('parses MiniMax remaining as used', async () => {
    const result = await fetchOne(minimax, await fixture('minimax'));
    expect(result.meters.find(m => m.id === 'general_5h')?.usedPct).toBe(4);
    expect(result.meters.find(m => m.id === 'general_weekly')?.usedPct).toBe(2);
  });
  it('parses OpenRouter through the generic engine', async () => {
    const result = await fetchOne(openrouter, await fixture('openrouter'));
    expect(result.money[0]?.amount).toBe(12.66);
    expect(result.money[0]?.total ?? null).toBeNull();
    expect(result.money.find(m => m.id === 'month')?.amount).toBeGreaterThan(0);
    // No limit is set on the key, so no percentage meter is invented from credits bought.
    expect(result.meters.find(m => m.id === 'key_limit')).toBeUndefined();
  });
  it('parses fal balance and usage', async () => {
    const data = await fixture('fal');
    const result = await fetchOne(fal, data, { summary: data.usage_summary });
    expect(result.money.find(m => m.id === 'balance')?.amount).toBe(2);
    expect(result.money.find(m => m.id === 'month')?.amount).toBeGreaterThan(0);
    expect((result.notes?.top_endpoints as unknown[]).length).toBe(5);
  });
  it('reports Jev health without fake percentages', async () => {
    const host = fakeHost(() => ({ model: 'jev-preview', answers: { billing: { noul: 0.9 } } }));
    const result = await jev.fetch(host, {});
    expect(result.meters).toEqual([]);
    expect(result.detail).toContain('answered');
  });
  it('sends the key to TypeSafe unless a base URL names another Jev-style service', async () => {
    const urls: string[] = [];
    const host = fakeHost(url => { urls.push(url); return { model: 'jev-preview', answers: { billing: { noul: 0.9 } } }; });
    await jev.fetch(host, {});
    await jev.fetch(host, { baseUrl: ' https://jev.example.test/ ' });
    await jev.fetch(host, { baseUrl: 'http://localhost:8787' });
    expect(urls).toEqual(['https://api.typesafe.ai/v1/systemone', 'https://jev.example.test/v1/systemone', 'http://localhost:8787/v1/systemone']);
  });
  it('refuses a base URL that would send the key over plain http to another computer', async () => {
    const host = fakeHost(() => ({ model: 'jev-preview', answers: { billing: { noul: 0.9 } } }));
    await expect(jev.fetch(host, { baseUrl: 'http://jev.example.test' })).rejects.toThrow(/must start with https/);
    await expect(jev.fetch(host, { baseUrl: 'ftp://x' })).rejects.toThrow(/must start with https/);
  });
});

describe('refresh', () => {
  it.each(['expired', 'unauthorized'])('refreshes Claude on %s and re-reads before writing', async branch => {
    const data = await fixture('claude');
    let reads = 0, writes = 0, usageCalls = 0;
    const host = fakeHost(url => {
      if (url.includes('/oauth/token')) return { access_token: 'new-test-only', expires_in: 3600 };
      usageCalls++;
      return data;
    });
    host.readHomeFile = async () => { reads++; return JSON.stringify({ cli_field: reads, claudeAiOauth: { accessToken: 'old-test-only', refreshToken: 'refresh-test-only', expiresAt: branch === 'expired' ? 0 : at.getTime() + 9999999 } }); };
    host.writeHomeFileAtomic = async (_, value) => { writes++; expect(JSON.parse(value).cli_field).toBe(reads); };
    if (branch === 'unauthorized') {
      const http = host.http;
      host.http = async req => req.url.includes('/api/oauth/usage') && usageCalls++ === 0 ? { status: 401, headers: {}, body: '{}' } : http(req);
    }
    await claude.fetch(host, {});
    expect(writes).toBe(1);
    expect(reads).toBeGreaterThanOrEqual(3);
  });
  it('says to sign in again when the saved Claude login is refused on renewal', async () => {
    const host = fakeHost(() => ({}));
    host.readHomeFile = async () => JSON.stringify({ claudeAiOauth: { accessToken: 'old-test-only', refreshToken: 'refresh-test-only', expiresAt: 0 } });
    host.http = async () => ({ status: 400, headers: {}, body: '{"error":"invalid_grant"}' });
    await expect(claude.fetch(host, {})).rejects.toThrow(/Sign in to Claude Code again/);
  });
  it.each(['expired', 'unauthorized'])('refreshes Codex on %s and preserves latest auth fields', async branch => {
    const data = await fixture('codex');
    let reads = 0, writes = 0, usageCalls = 0;
    const host = fakeHost(url => url.includes('/oauth/token') ? { access_token: `a.${btoa(JSON.stringify({ exp: at.getTime() / 1000 + 10000 }))}.c` } : (usageCalls++, data));
    host.readHomeFile = async () => { reads++; return JSON.stringify({ cli_field: reads, tokens: { access_token: `a.${btoa(JSON.stringify({ exp: branch === 'expired' ? 0 : at.getTime() / 1000 + 10000 }))}.c`, refresh_token: 'test-only', account_id: 'test-only' } }); };
    host.writeHomeFileAtomic = async (_, value) => { writes++; expect(JSON.parse(value).cli_field).toBe(reads); };
    if (branch === 'unauthorized') {
      const http = host.http;
      host.http = async req => req.url.includes('/wham/usage') && usageCalls++ === 0 ? { status: 401, headers: {}, body: '{}' } : http(req);
    }
    await codex.fetch(host, {});
    expect(writes).toBe(1);
    expect(reads).toBeGreaterThanOrEqual(2);
  });
});

describe('generic definitions', () => {
  it('reads indexed and filtered paths and arithmetic without code execution', () => {
    const data = { main: { rows: [{ kind: 'a', value: 4 }, { kind: 'b', value: 8 }] } };
    expect(readPath(data.main, '$.rows[0].value')).toBe(4);
    expect(evaluate('=100 - (main:$.rows[kind=b].value * 2)', data)).toBe(84);
    expect(() => evaluate('=globalThis.process.exit()', data)).toThrow();
  });
  it.each(['bearer', 'header', 'query', 'none'] as const)('supports %s auth', async type => {
    let seenUrl = '', seenHeaders: Record<string, string> = {};
    const plugin = genericProvider({ id: 'sample', name: 'Sample', auth: { type, name: type === 'query' ? 'token' : 'X-Key' },
      requests: { main: { url: 'https://example.test/usage' } }, money: [{ id: 'balance', label: 'Balance', amount: 'main:$.balance' }] });
    const host = fakeHost((url, headers) => { seenUrl = url; seenHeaders = headers; return { balance: 3 }; });
    await plugin.fetch(host, {});
    if (type === 'query') expect(seenUrl).toContain('token=test-only');
    if (type === 'header') expect(seenHeaders['X-Key']).toBe('test-only');
    if (type === 'bearer') expect(seenHeaders.Authorization).toBe('Bearer test-only');
    if (type === 'none') expect(seenHeaders.Authorization).toBeUndefined();
  });
});

describe('engine, pace, history and alerts', () => {
  const meter: Meter = { id: 'session', label: 'Session', usedPct: 60, resetsAt: '2026-09-26T13:00:00Z', windowSeconds: 7200, windowKind: 'session' };
  const snapshot: Snapshot = { schema: 1, generatedAt: at.toISOString(), providers: { sample: { id: 'sample', name: 'Sample', ok: true, stale: false, fetchedAt: at.toISOString(), error: null,
    meters: [meter], money: [{ id: 'balance', label: 'Balance', amount: 3, currency: 'USD' }] } } };
  it('carries forward prior good data on a provider failure', async () => {
    const plugin: ProviderPlugin = { id: 'sample', name: 'Sample', links: {}, needsLocalLogin: false, fields: [], fetch: async () => { throw new Error('Missing key'); } };
    const result = await collect(fakeHost(() => ({})), { ...defaultConfig(), providers: [{ id: 'sample', enabled: true, settings: {} }] }, snapshot, [plugin], { force: true });
    expect(result.providers.sample?.stale).toBe(true);
    expect(result.providers.sample?.attemptedAt).toBe(at.toISOString());
    expect(result.providers.sample?.meters[0]?.usedPct).toBe(60);
    expect(result.providers.sample?.error).toBe('Missing key');
  });
  it('keeps a reading until its provider interval passes, unless forced', async () => {
    let calls = 0;
    const plugin: ProviderPlugin = { id: 'sample', name: 'Sample', links: {}, needsLocalLogin: false, fields: [], refreshSeconds: 3600,
      fetch: async () => { calls++; return { plan: null, meters: [{ ...meter, usedPct: 70 }], money: [] }; } };
    const config = { ...defaultConfig(), providers: [{ id: 'sample', enabled: true, settings: {} }] };
    const kept = await collect(fakeHost(() => ({})), config, snapshot, [plugin]);
    expect(calls).toBe(0);
    expect(kept.providers.sample?.meters[0]?.usedPct).toBe(60);
    const forced = await collect(fakeHost(() => ({})), config, snapshot, [plugin], { force: true });
    expect(calls).toBe(1);
    expect(forced.providers.sample?.meters[0]?.usedPct).toBe(70);
    // The snapshot records how often the provider is read, so a router can tell a weekly read from a missed one.
    expect(forced.providers.sample?.refreshSeconds).toBe(3600);
    const old = { ...snapshot, providers: { sample: { ...snapshot.providers.sample!, fetchedAt: new Date(at.getTime() - 7200_000).toISOString() } } };
    await collect(fakeHost(() => ({})), { ...config, providers: [{ ...config.providers[0]!, refreshSeconds: 1800 }] }, old, [plugin]);
    expect(calls).toBe(2);
  });
  it('reads unset providers on the default interval and retries failures sooner', () => {
    const config = { ...defaultConfig(), providers: [{ id: 'sample', enabled: true, settings: {} }] };
    const plugin: ProviderPlugin = { id: 'sample', name: 'Sample', links: {}, needsLocalLogin: false, fields: [], fetch: async () => ({ plan: null, meters: [], money: [] }) };
    const ago = (s: number) => new Date(at.getTime() - s * 1000).toISOString();
    const withLast = (last: Partial<Snapshot['providers'][string]>) => ({ ...snapshot, providers: { sample: { ...snapshot.providers.sample!, ...last } } });
    expect(refreshInterval(config, plugin)).toBe(DEFAULT_REFRESH_SECONDS);
    expect(dueProviders(config, null, [plugin], at.getTime())).toEqual(['sample']);
    expect(dueProviders(config, withLast({ fetchedAt: ago(DEFAULT_REFRESH_SECONDS - 60) }), [plugin], at.getTime())).toEqual([]);
    expect(dueProviders(config, withLast({ fetchedAt: ago(DEFAULT_REFRESH_SECONDS) }), [plugin], at.getTime())).toEqual(['sample']);
    expect(dueProviders(config, withLast({ ok: false, attemptedAt: ago(RETRY_SECONDS - 60) }), [plugin], at.getTime())).toEqual([]);
    expect(dueProviders(config, withLast({ ok: false, attemptedAt: ago(RETRY_SECONDS) }), [plugin], at.getTime())).toEqual(['sample']);
  });
  it('calculates pace and handles window edges', () => {
    const pace = calculatePace(meter, [], 'sample', at);
    expect(pace.burnRatio).toBeCloseTo(0.8);
    expect(pace.willExhaustBeforeReset).toBe(true);
    expect(calculatePace(meter, [], 'sample', new Date('2026-09-26T13:00:00Z')).burnRatio).toBeNull();
  });
  it('folds readings closer than a history row apart', () => {
    const at = (s: number) => ({ ...snapshot, generatedAt: new Date(Date.parse('2026-09-26T00:00:00Z') + s * 1000).toISOString() });
    let rows: ReturnType<typeof appendHistory> = [];
    for (let s = 0; s <= 900; s += 15) rows = appendHistory(rows, at(s), 86400);
    expect(rows.length).toBeGreaterThanOrEqual(3);
    expect(rows.length).toBeLessThanOrEqual(5);
    expect(rows.at(-1)?.t).toBe(at(900).generatedAt);
    const failed = { ...at(915), providers: { sample: { ...snapshot.providers.sample!, ok: false } } };
    expect(appendHistory(rows, failed, 86400).at(-1)?.sample).toEqual(rows.at(-1)?.sample);
  });
  it('accepts a 15 second refresh interval and nothing shorter', () => {
    const migrated = (sec: number) => migrateConfig({ ...defaultConfig(), providers: [{ id: 'claude', enabled: true, refreshSeconds: sec, settings: {} }] }).providers.find(p => p.id === 'claude')?.refreshSeconds;
    expect(migrated(15)).toBe(15);
    expect(migrated(5)).toBeNull();
  });
  it('records money and meters, trims rows, and deduplicates alerts', () => {
    const rows = appendHistory([{ t: '2026-09-01T00:00:00Z' }], snapshot, 86400);
    expect(rows).toHaveLength(1);
    expect((rows[0]?.sample as Record<string, number>)['$balance']).toBe(3);
    const config = { ...defaultConfig().alerts, enabled: true, pctThresholds: [50], balanceBelow: { 'sample.balance': 5 }, paceRatio: { session: 0.9, weekly: null, other: null } };
    const first = evaluateAlerts(snapshot, [], config, {});
    expect(first.alerts.map(alert => alert.kind).sort()).toEqual(['balance', 'pace', 'percent']);
    expect(evaluateAlerts(snapshot, [], config, first.firedState).alerts).toEqual([]);
  });
  it('fires an alert once per window even when the provider reports the reset time a little differently each refresh', () => {
    const base = Date.parse('2026-09-26T12:00:00Z'), end = base + 3 * 86400000;
    const snap = (resetsAt: string, used: number) => ({ schema: 1 as const, generatedAt: new Date(base).toISOString(), providers: { p: { id: 'p', name: 'Provider', ok: true, stale: false, fetchedAt: new Date(base).toISOString(), error: null, money: [], meters: [{ id: 'weekly', label: 'Weekly', usedPct: used, resetsAt, windowSeconds: 7 * 86400, windowKind: 'weekly' as const }] } } }) as unknown as Snapshot;
    const config = { ...defaultConfig().alerts, enabled: true, pctThresholds: [], paceRatio: { session: null, weekly: 0.8, other: null } };
    const history = [{ t: new Date(base - 86400000).toISOString(), p: { weekly: 20 } }, { t: new Date(base - 60000).toISOString(), p: { weekly: 60 } }];
    const first = evaluateAlerts(snap(new Date(end).toISOString(), 70), history, config, {});
    expect(first.alerts).toHaveLength(1);
    for (const jitter of [-900, 400, 1000, 4000]) expect(evaluateAlerts(snap(new Date(end + jitter).toISOString(), 70), history, config, first.firedState).alerts).toEqual([]);
    // Keys from windows that ended long ago are dropped.
    const pruned = evaluateAlerts(snap(new Date(end).toISOString(), 70), history, config, { ...first.firedState, 'p.weekly.pace.0.8.2026-07-01T00:00:00.000Z': true });
    expect(Object.keys(pruned.firedState).some(k => k.includes('2026-07-01'))).toBe(false);
    expect(pruned.alerts).toEqual([]);
  });
  it('repeats a pace alert once a day while it holds', () => {
    const base = Date.parse('2026-09-26T12:00:00Z'), end = base + 3 * 86400000, hour = 3600000;
    const snap = (now: number, used: number) => ({ schema: 1 as const, generatedAt: new Date(now).toISOString(), providers: { p: { id: 'p', name: 'Provider', ok: true, stale: false, fetchedAt: new Date(now).toISOString(), error: null, money: [], meters: [{ id: 'weekly', label: 'Weekly', usedPct: used, resetsAt: new Date(end).toISOString(), windowSeconds: 7 * 86400, windowKind: 'weekly' as const }] } } }) as unknown as Snapshot;
    const config = { ...defaultConfig().alerts, enabled: true, pctThresholds: [], paceRatio: { session: null, weekly: 0.8, other: null } };
    const history = Array.from({ length: 50 }, (_, i) => ({ t: new Date(base + (i - 24) * hour - 60000).toISOString(), p: { weekly: 20 + i } }));
    const first = evaluateAlerts(snap(base, 70), history, config, {});
    expect(first.alerts.map(a => a.kind)).toEqual(['pace']);
    const at = (h: number, state: Record<string, boolean | number>) => evaluateAlerts(snap(base + h * hour, 70 + Math.min(h, 26)), history, config, state);
    expect(at(6, first.firedState).alerts).toEqual([]);
    expect(at(23, first.firedState).alerts).toEqual([]);
    const next = at(25, first.firedState);
    expect(next.alerts.map(a => a.kind)).toEqual(['pace']);
    expect(at(30, next.firedState).alerts).toEqual([]);
    // A plain true from an earlier build counts as fired at the first check, so the upgrade does not repeat it at once.
    const old = Object.fromEntries(Object.keys(first.firedState).map(k => [k, true]));
    expect(at(1, old).alerts).toEqual([]);
    expect(at(26, at(1, old).firedState).alerts.map(a => a.kind)).toEqual(['pace']);
  });
  it('alerts once per window when a plan is spent and a limit reset is in hand', () => {
    const base = Date.parse('2026-09-26T12:00:00Z'), end = base + 3 * 86400000;
    const snap = (resetsAt: number, used: number, resets: number | null) => ({ schema: 1 as const, generatedAt: new Date(base).toISOString(), providers: { p: { id: 'p', name: 'Codex', ok: true, stale: false, fetchedAt: new Date(base).toISOString(), error: null, money: [], notes: resets === null ? {} : { resets_available: resets },
      meters: [{ id: 'weekly', label: 'Weekly limit', usedPct: used, resetsAt: new Date(resetsAt).toISOString(), windowSeconds: 7 * 86400, windowKind: 'weekly' as const }] } } }) as unknown as Snapshot;
    const config = { ...defaultConfig().alerts, enabled: true, pctThresholds: [], paceRatio: { session: null, weekly: null, other: null } };
    const first = evaluateAlerts(snap(end, 99, 1), [], config, {});
    expect(first.alerts).toMatchObject([{ kind: 'reset', message: 'Codex: Weekly limit is spent and 1 limit reset is in hand. Use it to keep working on Codex.' }]);
    expect(evaluateAlerts(snap(end + 900, 99, 1), [], config, first.firedState).alerts).toEqual([]);
    expect(evaluateAlerts(snap(end, 99, 0), [], config, {}).alerts).toEqual([]);
    expect(evaluateAlerts(snap(end, 60, 1), [], config, {}).alerts).toEqual([]);
    expect(evaluateAlerts(snap(end, null as unknown as number, null), [], config, {}).alerts).toEqual([]);
    // The spent line follows the provider's own stop threshold.
    expect(evaluateAlerts(snap(end, 92, 2), [], config, {}, { spentAt: { p: 90 } }).alerts[0]?.message).toMatch(/2 limit resets are in hand. Use one/);
    expect(evaluateAlerts(snap(end, 92, 2), [], config, {}).alerts).toEqual([]);
  });
  it('fills config defaults and drops unknown providers', () => {
    const config = migrateConfig({ providers: [{ id: 'unknown', enabled: true }, { id: 'claude', enabled: false }] });
    expect(config.providers.some(p => p.id === 'unknown')).toBe(false);
    expect(config.providers.find(p => p.id === 'claude')?.enabled).toBe(false);
    expect(config.providers.map(p => p.id).sort()).toEqual(builtinProviders.map(p => p.id).sort());
  });
  it('defaults hidden money rows to off and preserves only a boolean layout flag', () => {
    expect(defaultConfig().layout.showHiddenRows).toBe(false);
    expect(migrateConfig({}).layout.showHiddenRows).toBe(false);
    expect(migrateConfig({ layout: { showHiddenRows: 'true' } }).layout.showHiddenRows).toBe(false);
    const config = migrateConfig({ layout: { showHiddenRows: true, hiddenMeters: { gemini: ['$month'] } },
      providers: [{ id: 'openai-api', settings: { monthlyBudgetUsd: '125.50' } }] });
    const saved = migrateConfig(JSON.parse(JSON.stringify(config)));
    expect(saved.layout.showHiddenRows).toBe(true);
    expect(saved.layout.hiddenMeters).toEqual({ gemini: ['$month'] });
    expect(saved.providers.find(p => p.id === 'openai-api')?.settings.monthlyBudgetUsd).toBe('125.50');
  });
  it('keeps jobs off until they are chosen, and reads only an explicit yes', () => {
    expect(migrateConfig({}).dispatch).toEqual({ runJobs: false });
    expect(migrateConfig({ dispatch: { runJobs: 'yes' } }).dispatch).toEqual({ runJobs: false });
    expect(migrateConfig({ dispatch: { runJobs: true } }).dispatch).toEqual({ runJobs: true });
  });
  it('opens the panel at launch unless it was turned off', () => {
    expect(migrateConfig({}).openOnLaunch).toBe(true);
    expect(migrateConfig({ openOnLaunch: false }).openOnLaunch).toBe(false);
    expect(migrateConfig({ openOnLaunch: 'no' }).openOnLaunch).toBe(true);
  });
  it('normalizes the update channel to stable unless it is early', () => {
    expect(migrateConfig({}).updateChannel).toBe('stable');
    expect(migrateConfig({ updateChannel: 'early' }).updateChannel).toBe('early');
    expect(migrateConfig({ updateChannel: 'unknown' }).updateChannel).toBe('stable');
  });

  it('defaults the tray update pulse on and preserves an explicit off setting', () => {
    expect(migrateConfig({}).trayUpdatePulse).toBe(true);
    expect(migrateConfig({ trayUpdatePulse: 'false' }).trayUpdatePulse).toBe(true);
    const config = migrateConfig({ trayUpdatePulse: false });
    expect(migrateConfig(JSON.parse(JSON.stringify(config))).trayUpdatePulse).toBe(false);
  });

});

describe('changelog', () => {
  const log = ['# Changelog', '', '## [Unreleased]', '', '- [Visible] [UI] **Not out yet.**', '',
    '## [0.6.0] - 2026-09-28', '', '### Added', '', '- [Visible] [UI] **An update button.** It installs at once.', '- [Internal] [Docs] **Tooling only.**',
    '## [0.5.1] - 2026-09-27', '', '### Changed', '', '- [Visible] [Providers] Plain entry with no bold lead.',
    '## [0.5.0] - 2026-09-27', '', '- [Visible] [Sync] **Already installed.**'].join('\n');
  it('lists visible changes newer than the installed version, newest first', () => {
    expect(releaseChanges(log, '0.5.0', '0.6.0')).toEqual([
      { version: '0.6.0', changes: ['An update button.'] },
      { version: '0.5.1', changes: ['Plain entry with no bold lead.'] },
    ]);
    expect(releaseChanges(log, '0.6.0', '0.6.0')).toEqual([]);
  });
  it('orders prerelease versions before releases and compares their identifiers numerically', () => {
    expect(compareVersions('1.17.0-edge.9', '1.17.0')).toBe(-1);
    expect(compareVersions('1.17.0-edge.9', '1.17.0-edge.10')).toBe(-1);
    expect(compareVersions('1.17.0-edge.1', '1.16.0')).toBe(1);
  });
  it('compares versions by number', () => {
    expect(compareVersions('0.10.0', '0.9.9')).toBe(1);
    expect(compareVersions('v0.5.1', '0.5.1')).toBe(0);
    expect(compareVersions('0.5.0', '0.5.1')).toBe(-1);
  });
});

describe('provider status badge', () => {
  const links = { status: 'https://status.example/', statusApi: 'https://status.example/api/v2/status.json', statusComponents: ['CLI', 'Codex API'] };
  const page = (overall: string, components: Array<{ name: string; status: string; group?: boolean }>) => fakeHost(url => url.endsWith('/components.json') ? { components } : { status: { indicator: overall, description: 'Partial System Degradation' } });

  it('follows only the components a provider depends on, so an unrelated incident shows nothing', async () => {
    const host = page('minor', [{ name: 'Space', status: 'degraded_performance' }, { name: 'CLI', status: 'operational' }, { name: 'Codex API', status: 'operational' }]);
    expect(await fetchStatus(host, links)).toEqual({ indicator: 'none', description: 'All Systems Operational', url: links.status });
  });

  it('reports the worst of the named components and says which are affected', async () => {
    const host = page('none', [{ name: 'CLI', status: 'degraded_performance' }, { name: 'Codex API', status: 'partial_outage' }, { name: 'Space', status: 'major_outage' }]);
    expect(await fetchStatus(host, links)).toMatchObject({ indicator: 'major', description: 'CLI, Codex API: a partial outage' });
  });

  it('falls back to the whole page when the list names none of the components or cannot be read', async () => {
    expect(await fetchStatus(page('minor', [{ name: 'Other', status: 'operational' }]), links)).toMatchObject({ indicator: 'minor' });
    const broken = fakeHost(() => ({}));
    broken.http = async req => req.url.endsWith('/components.json') ? { status: 500, headers: {}, body: '' } : { status: 200, headers: {}, body: JSON.stringify({ status: { indicator: 'none', description: 'All Systems Operational' } }) };
    expect(await fetchStatus(broken, links)).toMatchObject({ indicator: 'none' });
    expect(await fetchStatus(page('minor', []), { ...links, statusComponents: undefined })).toMatchObject({ indicator: 'minor' });
  });
});

describe('the chat address setting', () => {
  it('keeps an http or https address and drops anything else', async () => {
    const { migrateConfig, webAddress } = await import('../src/config.js');
    expect(webAddress(' https://chat.example.com ')).toBe('https://chat.example.com/');
    expect(webAddress('http://127.0.0.1:3000/app')).toBe('http://127.0.0.1:3000/app');
    for (const bad of ['', '   ', 'chat.example.com', 'javascript:alert(1)', 'file:///c:/x', 42, null, undefined]) expect(webAddress(bad)).toBeNull();
    expect(migrateConfig({ chatUrl: 'https://chat.example.com' }).chatUrl).toBe('https://chat.example.com/');
    expect(migrateConfig({ chatUrl: 'nonsense' }).chatUrl).toBeNull();
    expect(migrateConfig({}).chatUrl).toBeNull();
  });
});
