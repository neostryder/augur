import type { HistoryRow } from '../history.js';
import type { AppConfig, Meter, Money, ProviderPlugin, Snapshot } from '../types.js';
import { iso, json, obj, num, round, windowKind } from '../util.js';

const major = (minor: number | null, exponent: number): number | null => minor === null ? null : round(minor / 10 ** exponent, 2);

const MONTH_SECONDS = 2592000;

function budgetMeter(spend: Money | undefined, budgetUsd: number | null, now: Date): Meter[] {
  const reset = Date.parse(spend?.resetsAt ?? '');
  if (!spend || spend.amount === null || spend.currency !== 'USD' || budgetUsd === null || budgetUsd <= 0 || !(reset > now.getTime())) return [];
  const end = new Date(reset), year = end.getUTCFullYear(), month = end.getUTCMonth();
  const seconds = reset === Date.UTC(year, month, 1) ? (reset - Date.UTC(year, month - 1, 1)) / 1000 : null;
  return [{ id: 'monthly_budget', label: 'Monthly budget', usedPct: round(Math.min(100, Math.max(0, 100 * spend.amount / budgetUsd)), 1),
    resetsAt: end.toISOString(), windowSeconds: seconds, windowKind: 'monthly', detail: `$${spend.amount.toFixed(2)} of $${budgetUsd}`, windowPace: true }];
}

/** This rebuilds a budget meter from the last spend reading after a budget edit, without opening the Console. */
export function withClaudeBudget(snapshot: Snapshot, providers: AppConfig['providers'], now: Date): Snapshot {
  const p = snapshot.providers['claude-api'], settings = providers.find(row => row.id === 'claude-api')?.settings;
  if (!p || !settings) return snapshot;
  const meters = [...p.meters.filter(m => m.id !== 'monthly_budget'), ...budgetMeter(p.money.find(m => m.id === 'spend'), num(settings.monthlyBudgetUsd), now)];
  return { ...snapshot, providers: { ...snapshot.providers, 'claude-api': { ...p, meters } } };
}

const BUDGET_ALERTS = 'claude-api.monthly_budget.', BUDGET = `${BUDGET_ALERTS}budget`, REARMED = `${BUDGET_ALERTS}rearmed`, STALE_UNTIL = `${BUDGET_ALERTS}stale_until`;

/** Return the updated alert state after a budget edit, or null when it is unchanged. Percentages in prior history are stale. */
export function rearmClaudeBudget(state: Record<string, unknown>, providers: AppConfig['providers'], history: HistoryRow[], now: Date): Record<string, unknown> | null {
  const budget = Math.max(0, num(providers.find(row => row.id === 'claude-api')?.settings.monthlyBudgetUsd) ?? 0);
  if ((state[BUDGET] ?? 0) === budget) return null;
  const last = typeof state[REARMED] === 'number' ? state[REARMED] : 0;
  return { ...Object.fromEntries(Object.entries(state).filter(([key]) => !key.startsWith(BUDGET_ALERTS))),
    [BUDGET]: budget, [REARMED]: Math.max(now.getTime(), last + 1), [STALE_UNTIL]: Date.parse(history.at(-1)?.t ?? '') || 0 };
}

/** This number is the timestamp of the newest history row that precedes the latest budget edit. */
export function claudeBudgetStaleUntil(state: Record<string, unknown>): number | undefined {
  const at = state[STALE_UNTIL];
  return typeof at === 'number' ? at : undefined;
}

/** Returns the IDs of budget alerts raised before the latest budget edit. */
export function oldClaudeBudgetAlerts(ids: string[], state: Record<string, unknown>): string[] {
  const rearmed = state[REARMED];
  return typeof rearmed === 'number' ? ids.filter(id => id.startsWith(BUDGET_ALERTS) && !id.includes(`.${rearmed}.`)) : [];
}

export function consoleReading(value: unknown, now: Date, budgetUsd: number | null = null): { meters: Meter[]; money: Money[]; notes: Record<string, unknown> } {
  const meters: Meter[] = [], money: Money[] = [];
  const account = (Array.isArray(value) ? value : []).map(obj).find(a => num(a.balanceMinor) !== null);
  if (account) {
    const exponent = num(account.exponent) ?? 2, currency = typeof account.currency === 'string' ? account.currency : 'USD';
    money.push({ id: 'credit', label: 'API credit left', amount: major(num(account.balanceMinor), exponent), currency });
    let grant: { granted: number; left: number; end: number; start: number | null } | null = null;
    for (const raw of Array.isArray(account.promos) ? account.promos : []) {
      const t = obj(raw), granted = num(t.grantedMinor), left = num(t.remainingMinor), end = typeof t.expiresAt === 'string' ? Date.parse(t.expiresAt) : NaN;
      if (granted === null || granted <= 0 || left === null || !Number.isFinite(end) || end <= now.getTime()) continue;
      if (!grant || granted > grant.granted) grant = { granted, left, end, start: typeof t.grantedAt === 'string' && Number.isFinite(Date.parse(t.grantedAt)) ? Date.parse(t.grantedAt) : null };
    }
    if (grant) {
      const seconds = grant.start !== null && grant.end > grant.start ? Math.round((grant.end - grant.start) / 1000) : MONTH_SECONDS;
      meters.push({ id: 'monthly_credit', label: 'Monthly credit', usedPct: round(Math.min(100, Math.max(0, 100 * (1 - grant.left / grant.granted))), 1),
        resetsAt: new Date(grant.end).toISOString(), windowSeconds: seconds, windowKind: windowKind(seconds),
        detail: `${major(grant.left, exponent)} of ${major(grant.granted, exponent)} left` });
    }
    const spend = major(num(account.spendMinor), exponent);
    const resetsAt = iso(typeof account.spendResetsAt === 'string' ? account.spendResetsAt : null);
    if (spend !== null) money.push({ id: 'spend', label: 'Spend this month', amount: spend, currency,
      detail: resetsAt ? `Resets ${resetsAt.slice(0, 10)} UTC` : null, resetsAt });
    meters.push(...budgetMeter(money.find(m => m.id === 'spend'), budgetUsd, now));
  }
  return { meters, money, notes: { webSessions: { console: true } } };
}

export const claudeApi: ProviderPlugin = {
  id: 'claude-api', name: 'Claude API', needsLocalLogin: false, rulesOnly: true,
  color: { light: '#3987e5', dark: '#5598e7' }, links: { usage: 'https://platform.claude.com/settings/billing' },
  fields: [
    { key: 'apiKey', label: 'API key', kind: 'secret', required: true },
    { key: 'web', label: 'Read credit from the Console', kind: 'toggle', help: 'Shows how much of the monthly credit is used and when it renews, the credit left, and this month\'s spend, read from the Claude Console billing page. Sign in once below.' },
    { key: 'monthlyBudgetUsd', label: 'Monthly budget', kind: 'text', help: 'Monthly budget (USD) is optional. Augur compares Spend this month with your amount and shows pace only when the reset falls at the start of a UTC month. The budget does not prevent spending.' },
    { key: 'signin', label: 'Claude Console', kind: 'signin', site: 'console', help: 'Sign in to platform.claude.com once so Augur can read your credit.' },
  ], modelListMode: 'catalog',
  async fetch(host, settings, options) {
    // The key is never used here: the figures come from the Console page, and only when the reading is turned on and a window is available.
    if (settings?.web !== true || !host.webSession) return { meters: [], money: [] };
    const web = await host.webSession('console', { fresh: options?.force === true }).catch(() => null);
    if (web?.signedIn === false) return { meters: [], money: [], notes: web.reason === 'challenge' ? { consoleChallenge: true } : { consoleSignIn: true } };
    if (web?.signedIn !== true) return { meters: [], money: [] };
    return consoleReading(web.accounts, host.now?.() ?? new Date(), num(settings.monthlyBudgetUsd));
  },
  async testKey(host) {
    const key = await host.secret('claude-api.apiKey');
    if (!key) throw new Error('No API key yet. Add one in settings.');
    try { await json(host, { url: 'https://api.anthropic.com/v1/models?limit=1', headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' } }); }
    catch { throw new Error('The Claude API key test failed. Check the key in Settings and run Test key again.'); }
    return { meters: [], money: [] };
  },
  async listModels(host) {
    const key = await host.secret('claude-api.apiKey');
    if (!key) return [];
    const models: Array<{ id: string; name?: string; created?: string }> = [];
    let after: string | undefined;
    const seen = new Set<string>();
    do {
      const data = obj(await json(host, { url: `https://api.anthropic.com/v1/models?limit=100${after ? `&after_id=${encodeURIComponent(after)}` : ''}`, headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' } }));
      const page = Array.isArray(data.data) ? data.data.map(obj) : [];
      if (!page.length) break;
      for (const model of page) if (typeof model.id === 'string') models.push({ id: model.id, name: typeof model.display_name === 'string' ? model.display_name : undefined, created: typeof model.created_at === 'string' ? model.created_at : undefined });
      const next = data.has_more === true && typeof data.last_id === 'string' ? data.last_id : undefined;
      if (!next || seen.has(next)) break;
      seen.add(next); after = next;
    } while (models.length < 10000);
    return models;
  },
};
