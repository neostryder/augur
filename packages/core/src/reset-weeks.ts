import type { AppConfig, FieldSpec, Meter, ProviderSettings, Snapshot } from './types.js';
import { obj } from './util.js';

export type ResetKind = 'restart' | 'refill';
export interface ResetGrant { resetsLeft: number; endsAt: string | null; paused?: boolean; id?: string }
export interface ResetWeek { kind: 'manual' | 'automatic'; endsAt: string; grant: ResetGrant }

const kinds = new Map<string, ResetKind>([['claude', 'refill']]);
export const resetKind = (provider: string): ResetKind => kinds.get(provider) ?? 'restart';
export const RESET_MARGIN_DAYS = 3;
export const RESET_LEAD_DAYS = 28;
export const RESET_DAY_MS = 86400000;

export const resetGrantField = (provider: string): FieldSpec => ({
  key: 'resets', label: 'Limit resets in hand', kind: 'text', placeholder: '0',
  help: (resetKind(provider) === 'refill'
    ? 'Refill resets leave the weekly reset time in place and count toward pace only in a reset week. The claude.ai reading takes precedence. '
    : 'Restart resets start a fresh weekly window when used. Leave this field blank to use the reported count. ') +
    'Enter a count or a list such as 1@2026-12-31 2. A bare count has no expiry.',
});

export const validResetDays = (value: number): boolean => Number.isSafeInteger(value) && value >= 0;
const days = (value: unknown, fallback: number): number =>
  typeof value === 'string' && value.trim() && validResetDays(Number(value)) ? Number(value) : fallback;

export function parseResetEntries(entries: string[]): ResetGrant[] {
  return entries.map(entry => {
    const match = /^(\d+)(?:@(\d{4}-\d{2}-\d{2}))?$/.exec(entry);
    const count = Number(match?.[1]), date = match?.[2];
    if (!match || !Number.isSafeInteger(count)) throw new Error('Use a whole reset count, with an optional @YYYY-MM-DD expiry.');
    const end = date ? new Date(date + 'T23:59:59.999Z') : null;
    if (end && (!Number.isFinite(end.getTime()) || end.toISOString().slice(0, 10) !== date)) throw new Error('Use a valid expiry date in YYYY-MM-DD form.');
    return { resetsLeft: count, endsAt: end?.toISOString() ?? null };
  });
}

export function manualResetGrants(value: unknown): unknown {
  if (typeof value === 'string') {
    const text = value.trim();
    if (text.startsWith('[')) {
      try { return JSON.parse(text) as unknown; } catch { return []; }
    }
    if (text.includes('@') || /\s/.test(text)) {
      try { return parseResetEntries(text.split(/\s+/)); } catch { return []; }
    }
  }
  if (typeof value === 'number' || typeof value === 'string') return [{ resetsLeft: Number(value) }];
  return value;
}

export function openGrants(value: unknown, now: Date): { grants: ResetGrant[]; left: number; endsAt: string | null } {
  const grants: ResetGrant[] = [];
  let left = 0, endsAt: string | null = null;
  for (const raw of Array.isArray(value) ? value : []) {
    const g = obj(raw), value = g.resetsLeft ?? g.count;
    const count = typeof value === 'number' || typeof value === 'string' ? Math.floor(Number(value)) : NaN;
    const end = typeof g.endsAt === 'string' ? Date.parse(g.endsAt) : NaN;
    if (g.paused === true || !Number.isSafeInteger(count) || count < 1 || (g.endsAt != null && (!Number.isFinite(end) || end <= now.getTime()))) continue;
    const expiry = Number.isFinite(end) ? new Date(end).toISOString() : null;
    grants.push({ resetsLeft: count, endsAt: expiry, ...(typeof g.id === 'string' ? { id: g.id } : {}) });
    left += count;
    if (expiry && (endsAt === null || expiry < endsAt)) endsAt = expiry;
  }
  return { grants, left, endsAt };
}

type WeeklyMeter = Pick<Meter, 'resetsAt' | 'windowSeconds'>;
type ResetMeter = WeeklyMeter & { id: string; windowKind?: string };

export function weeklyResetMeter(meters: readonly ResetMeter[] = []): WeeklyMeter | undefined {
  return meters.find(m => m.windowKind === 'weekly' && ['weekly_all', 'seven_day', 'plan_weekly'].includes(m.id))
    ?? meters.find(m => m.windowKind === 'weekly');
}

export function regularReset(now: Date, meter: WeeklyMeter | undefined): number | null {
  const anchor = Date.parse(meter?.resetsAt ?? ''), width = (meter?.windowSeconds ?? 0) * 1000;
  if (!Number.isFinite(anchor) || !Number.isFinite(width) || width <= 0) return null;
  return anchor + (Math.floor((now.getTime() - anchor) / width) + 1) * width;
}

export function resetWeek(now: Date, meter: WeeklyMeter | undefined, grants: readonly ResetGrant[], marginDays: number, manualUntil?: string): ResetWeek | null {
  const next = regularReset(now, meter);
  const open = openGrants(grants, now).grants;
  if (next === null || !open.length) return null;
  const width = meter!.windowSeconds! * 1000, shiftedEnd = next + marginDays * RESET_DAY_MS;
  const dated = open.filter(g => g.endsAt !== null).sort((a, b) => Date.parse(b.endsAt!) - Date.parse(a.endsAt!));
  let slot = Infinity;
  for (const grant of dated) {
    const natural = Math.floor((Date.parse(grant.endsAt!) - shiftedEnd) / width) + 1;
    const last = Math.min(natural, slot);
    slot = last - grant.resetsLeft;
    // Later expiries keep their slots, so every collision shifts the earlier expiry back.
    if (last >= 0 && slot < 0) return { kind: 'automatic', endsAt: new Date(next).toISOString(), grant };
    if (slot < 0) break;
  }
  const manual = Date.parse(manualUntil ?? '');
  if (manual > now.getTime()) {
    return { kind: 'manual', endsAt: new Date(Math.min(manual, next)).toISOString(), grant: dated.at(-1) ?? open[0]! };
  }
  return null;
}

export interface ResetReading {
  meters?: readonly ResetMeter[];
  notes?: { resets_available?: unknown; resetsAvailable?: unknown; resetsEndsAt?: unknown; resetGrants?: unknown; resetSettings?: unknown; webSessions?: unknown };
}

export interface ResetStatus {
  provider: string;
  kind: ResetKind;
  grants: ResetGrant[];
  resetsAvailable: number;
  resetsEndsAt: string | null;
  week: ResetWeek | null;
  why: string;
  resetMarginDays: number;
  resetLeadDays: number;
}

export function providerResetStatus(provider: string, usage: ResetReading | undefined, now: Date, settings?: ProviderSettings): ResetStatus {
  const notes = usage?.notes, stored = settings ?? notes?.resetSettings;
  const prefs = obj(stored), kind = resetKind(provider);
  const reported = notes?.resetGrants ?? [{ resetsLeft: notes?.resetsAvailable ?? notes?.resets_available, endsAt: notes?.resetsEndsAt }];
  // A signed-in reading wins even when it has no grants left.
  const readWeb = prefs.web === true && obj(notes?.webSessions).claude === true;
  const entered = typeof prefs.resets === 'string' && prefs.resets.trim() !== '';
  const source = stored && !readWeb && (kind === 'refill' || entered) ? manualResetGrants(prefs.resets) : reported;
  const { grants, left, endsAt } = openGrants(source, now);
  const resetMarginDays = days(prefs.resetMarginDays, RESET_MARGIN_DAYS), resetLeadDays = days(prefs.resetLeadDays, RESET_LEAD_DAYS);
  const meter = weeklyResetMeter(usage?.meters);
  const week = resetWeek(now, meter, grants, resetMarginDays, typeof prefs.resetWeekUntil === 'string' ? prefs.resetWeekUntil : undefined);
  const why = week?.kind === 'automatic' ? 'Automatic reset week for an expiring grant' : week ? 'Manual reset week'
    : left === 0 ? 'No unused resets' : regularReset(now, meter) === null ? 'No weekly reset time' : 'Outside a reset week';
  return { provider, kind, grants, resetsAvailable: left, resetsEndsAt: endsAt, week, why, resetMarginDays, resetLeadDays };
}

export function resetSettings(settings: ProviderSettings): ProviderSettings {
  const { resets, resetWeekUntil, resetMarginDays, resetLeadDays, web } = settings;
  return { resets, resetWeekUntil, resetMarginDays, resetLeadDays, web };
}

export function withResetSettings(snapshot: Snapshot, providers: AppConfig['providers']): Snapshot {
  return { ...snapshot, providers: Object.fromEntries(Object.entries(snapshot.providers).map(([id, p]) => {
    const settings = providers.find(row => row.id === id)?.settings;
    return [id, settings ? { ...p, notes: { ...p.notes, resetSettings: resetSettings(settings) } } : p];
  })) };
}
