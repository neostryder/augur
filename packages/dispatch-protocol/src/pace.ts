// Live usage weighed as pace: how fast each provider is burning its windows, and how scarce usage is across providers. Pure.
import type { FleetReading, PolicyFile, ResolvedModel, ResetPattern } from '@augur/core';
import { providerResetStatus, type ResetReading } from '@augur/core';

/** The part of usage.json the rules read. */
export interface UsageMeter {
  id: string;
  label?: string;
  usedPct: number | null;
  windowKind?: string;
  resetsAt?: string | null;
  windowSeconds?: number | null;
  active?: boolean;
}
export interface UsageProvider {
  id?: string;
  meters?: UsageMeter[];
  money?: Array<{ id: string; amount: number; currency?: string }>;
  stale?: boolean;
  fetchedAt?: string | null;
  /** How often the provider is read, in seconds. A provider read less often than `PACE.ignoreMin` keeps its figures longer. */
  refreshSeconds?: number | null;
  notes?: NonNullable<ResetReading['notes']> & { reset_pattern?: ResetPattern; fleet?: FleetReading };
  /** The error of the last read that failed. Figures from before it are kept and marked stale. */
  error?: string | null;
  /** The provider's public status page. */
  status?: { indicator?: string } | null;
}
export interface UsageSnapshot { providers: Record<string, UsageProvider> }

export const PACE = {
  /** Below this share of a window left, headroom shrinks linearly. */
  floorLeft: 0.25,
  /** The share of a window left is capped at 1 minus this, so a fresh window is not over-trusted. */
  minElapsed: 0.05,
  /** How hard shared scarcity pushes toward the cheap routes. */
  scarcityGain: 2,
  /** Figures older than this are ignored and flagged. */
  ignoreMin: 120,
  /** Figures older than this are flagged. */
  staleMin: 20,
  /** A provider read less often than the limits above is flagged at this many refresh intervals old... */
  staleFactor: 1.25,
  /** ...and ignored at this many. */
  ignoreFactor: 1.5,
  /** A pay-as-you-go balance this far above its minimum counts as full headroom. */
  fullBalanceUsd: 5,
  /** A route whose usage factor falls below this is flagged, and below `deny` it is refused. */
  warn: 0.4,
  deny: 0.15,
  /** The minimum balance when a provider's thresholds leave it unset. */
  defaultMinBalance: 0.25,
  /** A pay-as-you-go balance under the larger of this and four times its minimum is flagged. */
  lowBalanceUsd: 1,
} as const;

/** The unused-allowance boost. `pace.<provider>.boost` is the peak; these two shape the fade and the fit guard. */
export const BOOST = {
  /** The boost fades across this last share of a window, and is gone when no time is left. */
  rampEnd: 0.1,
  /** A route the caller scored below this is not boosted. A route with no caller fit still is. */
  fitFloor: 0.6,
} as const;

export const COST_EXPONENT: Record<string, number> = { free: 0, very_cheap: 0.1, cheap: 0.2, moderate: 0.6, high: 1, very_high: 1.5, expensive: 1 };

/** `spent` means a window is at its deny threshold. `down` means a major or critical outage. `resets` counts the limit resets that apply now. */
export interface Headroom { headroom: number; why: string; metered: boolean; spent?: boolean; down?: boolean; resets?: number; sharedWith?: string }

/** Providers whose usage is the same allowance as another provider's, so they read that provider's meters. OpenAI counts a chatgpt.com message and a Codex task against one weekly window. */
export const SHARED_METER: Readonly<Record<string, string>> = { chatgpt: 'codex' };

/**
 * Some subscriptions report a second, separate limit as one more meter of the same provider. Routing treats that meter as its own provider,
 * so work sent there is paced on that limit and not on the first one.
 */
export const SPLIT_POOLS: Readonly<Record<string, { from: string; meter: string; as: string }>> = { grokbot: { from: 'grok', meter: 'grokbot_scoped', as: 'grokbot_week' } };

/** Returns the usage snapshot with each split limit added as its own provider. A provider that already has an entry is left alone, so its own reading is kept. */
export function withSplitPools<T extends UsageSnapshot | null>(usage: T): T {
  if (!usage) return usage;
  let providers: UsageSnapshot['providers'] | null = null;
  for (const [id, pool] of Object.entries(SPLIT_POOLS)) {
    const source = usage.providers[pool.from], meter = source?.meters?.find(m => m.id === pool.meter);
    if (!source || !meter || usage.providers[id]) continue;
    providers ??= { ...usage.providers };
    providers[id] = { ...source, id, meters: [{ ...meter, id: pool.as, active: true }], money: [], notes: {} };
  }
  return providers ? { ...usage, providers } : usage;
}

/** Only session and weekly windows count. A meter with no kind counts, so a snapshot written by hand still works. */
export const isWindowMeter = (m: UsageMeter): boolean =>
  typeof m.usedPct === 'number' && m.active !== false && (m.windowKind === undefined || m.windowKind === 'session' || m.windowKind === 'weekly');

/** The age, in minutes, past which a provider's figures are flagged and past which they are ignored. A provider read weekly keeps its figures for 1.5 weeks. */
export function freshLimits(p: UsageProvider | undefined): { staleMin: number; ignoreMin: number } {
  const every = typeof p?.refreshSeconds === 'number' && p.refreshSeconds > 0 ? p.refreshSeconds / 60 : 0;
  return { staleMin: Math.max(PACE.staleMin, every * PACE.staleFactor), ignoreMin: Math.max(PACE.ignoreMin, every * PACE.ignoreFactor) };
}

export function ageMinutes(p: UsageProvider | undefined, now: Date): number {
  const t = p?.fetchedAt ? Date.parse(p.fetchedAt) : NaN;
  return Number.isFinite(t) ? Math.max(0, (now.getTime() - t) / 60000) : 0;
}

const pct = (n: number) => `${n.toFixed(0)}%`;

export const resetsInHand = (usage: UsageProvider | undefined, now = new Date()): number =>
  providerResetStatus(usage?.id ?? '', usage, now).resetsAvailable;
export const providerDown = (usage: UsageProvider | undefined): boolean => usage?.status?.indicator === 'major' || usage?.status?.indicator === 'critical';

/**
 * One provider's headroom (0 to 1) and the meter that set it.
 * A provider that other models wait on is spent in full (`drain`): pace does not reduce its headroom, and it reaches 0 only when a window is at its deny threshold.
 * A restart adds a weekly window. A refill adds one weekly window during a reset week.
 */
export function providerHeadroom(usage: UsageProvider | undefined, th: { denyPct: number; minBalance: number | null }, now: Date, drain = false, provider = usage?.id ?? ''): Headroom {
  if (!usage) return { headroom: 1, why: 'no Augur data', metered: false };
  const status = providerResetStatus(provider, usage, now);
  const refill = status.kind === 'refill', resets = refill ? Number(status.week !== null) : status.resetsAvailable;
  const resetWhy = refill && status.resetsAvailable ? `, ${status.why.toLowerCase()}${status.week ? '' : ', refill resets add no room'}` : '';
  const extra: Partial<Headroom> = { ...(resets || resetWhy ? { resets } : {}), ...(providerDown(usage) ? { down: true } : {}) };
  const age = ageMinutes(usage, now);
  if (age > freshLimits(usage).ignoreMin) return { headroom: 1, why: `figures ${Math.floor(age)} min old, not weighed${resetWhy}`, metered: true, ...extra };
  let best: Headroom = { headroom: 1, why: drain ? 'to be spent in full before the models that wait on it' : 'plenty left', metered: true, ...extra };
  const meters = (usage.meters ?? []).filter(isWindowMeter);
  for (const m of meters) {
    const used = (m.usedPct as number) / 100, label = m.label ?? m.id;
    let h: number, why: string, spent = false;
    if ((m.usedPct as number) >= th.denyPct) { h = 0; spent = true; why = `${label} spent (${pct(m.usedPct as number)})${resets ? `, ${resets} limit ${resets === 1 ? 'reset' : 'resets'} in hand` : ''}`; }
    else if (drain) { h = 1; why = `${label} ${pct(m.usedPct as number)} used, to be spent in full`; }
    else {
      let left = 1;
      const reset = m.resetsAt ? Date.parse(m.resetsAt) : NaN;
      if (Number.isFinite(reset) && m.windowSeconds) left = Math.min(1 - PACE.minElapsed, Math.max(0.001, (reset - now.getTime()) / 1000 / m.windowSeconds));
      const cover = m.windowKind === 'weekly' ? resets : 0, room = 1 - used + cover, burn = room / left;
      h = Math.min(1, burn) * Math.min(1, room / PACE.floorLeft);
      why = `${label} ${pct(m.usedPct as number)} used with ${(left * 100).toFixed(0)}% of the window left (burn ${burn.toFixed(2)}${cover ? `, ${cover} limit ${cover === 1 ? 'reset' : 'resets'} in hand` : ''})`;
    }
    if (h < best.headroom || (spent && !best.spent)) best = { headroom: Math.round(h * 1000) / 1000, why, metered: true, ...(spent ? { spent: true } : {}), ...extra };
  }
  if (!meters.length) {
    const balance = usage.money?.find(m => m.id === 'balance')?.amount, floor = th.minBalance ?? PACE.defaultMinBalance;
    if (typeof balance === 'number') {
      const h = balance <= floor ? 0 : Math.min(1, (balance - floor) / PACE.fullBalanceUsd);
      best = { headroom: Math.round(h * 1000) / 1000, why: `balance $${balance.toFixed(2)}`, metered: true, ...(h === 0 ? { spent: true } : {}), ...extra };
    }
  }
  return resetWhy ? { ...best, why: best.why + resetWhy } : best;
}

/** Which provider each route label belongs to. */
export function modelOwners(policy: PolicyFile): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [id, p] of Object.entries(policy.providers)) for (const label of Object.keys(p.models)) out[label] = id;
  return out;
}

/** Providers that a confirmed model waits on through `useAfter`. They are spent in full instead of paced. */
export function drainProviders(policy: PolicyFile): Set<string> {
  const owner = modelOwners(policy), out = new Set<string>();
  for (const p of Object.values(policy.providers)) for (const m of Object.values(p.models)) {
    if (m.status !== 'confirmed') continue;
    for (const label of m.useAfter ?? []) if (owner[label]) out.add(owner[label] as string);
  }
  return out;
}

export function pressure(policy: PolicyFile, usage: UsageSnapshot | null, now = new Date()): Record<string, Headroom> {
  const out: Record<string, Headroom> = {};
  if (!usage) return out;
  const drain = drainProviders(policy);
  for (const [id, p] of Object.entries(policy.providers)) {
    if (!Object.keys(p.models).length) continue;
    const from = SHARED_METER[id], borrowed = from && policy.providers[from] && usage.providers[from] ? from : undefined;
    const h = providerHeadroom(usage.providers[borrowed ?? id], { denyPct: p.thresholds.denyPct, minBalance: p.thresholds.minBalance }, now, drain.has(id), borrowed ?? id);
    out[id] = borrowed ? { ...h, why: `shared with ${policy.providers[borrowed]!.name}: ${h.why}`, sharedWith: borrowed } : h;
  }
  return out;
}

/** The route models a usage factor is computed for: every model in the policy, plus the live Claude session when Claude is listed without it. */
export function factorModels(policy: PolicyFile): Array<{ label: string; provider: string; cost: string }> {
  const rows: Array<{ label: string; provider: string; cost: string }> = [];
  for (const [provider, p] of Object.entries(policy.providers)) for (const [label, m] of Object.entries(p.models)) rows.push({ label, provider, cost: (m as ResolvedModel).cost ?? 'moderate' });
  if (policy.providers.claude && !rows.some(r => r.label === 'claude/live')) rows.push({ label: 'claude/live', provider: 'claude', cost: 'moderate' });
  return rows;
}

/** A model's usage factor is its provider's headroom raised to a power. Costlier models and scarcer usage overall raise the power. */
export function usageFactors(policy: PolicyFile, press: Record<string, Headroom>, only?: readonly string[]): { factors: Record<string, number>; scarcity: number } {
  const rows = factorModels(policy).filter(r => !only || only.includes(r.label));
  const pools = [...new Set(rows.filter(r => press[r.provider]?.metered && !press[r.provider]?.sharedWith).map(r => r.provider))];
  const mean = pools.length ? pools.reduce((s, p) => s + (press[p] as Headroom).headroom, 0) / pools.length : 1;
  const scarcity = 1 + PACE.scarcityGain * (1 - mean);
  const factors: Record<string, number> = {};
  for (const r of rows) factors[r.label] = Math.round(((press[r.provider]?.headroom ?? 1) ** ((COST_EXPONENT[r.cost] ?? 0.6) * scarcity)) * 1000) / 1000;
  return { factors, scarcity: Math.round(scarcity * 100) / 100 };
}

/** Other providers with room to spare, least used first, for a message that says where to send the work instead. */
export function leastUsed(policy: PolicyFile, usage: UsageSnapshot | null, except: string): string[] {
  if (!usage) return [];
  const rows: Array<{ name: string; pct: number }> = [];
  for (const [id, p] of Object.entries(policy.providers)) {
    if (id === except || !p.metered) continue;
    const peak = Math.max(-1, ...(usage.providers[id]?.meters ?? []).filter(isWindowMeter).map(m => m.usedPct as number));
    if (peak >= 0 && peak < p.thresholds.warnPct) rows.push({ name: p.name, pct: peak });
  }
  return rows.sort((a, b) => a.pct - b.pct).map(r => `${r.name} at ${Math.round(r.pct)}%`);
}
