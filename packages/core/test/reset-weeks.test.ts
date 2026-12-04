import { describe, expect, it } from 'vitest';
import { defaultConfig, migrateConfig, openGrants, parseResetEntries, providerResetStatus, resetWeek, type ResetGrant } from '../src/index.js';

const friday = { resetsAt: '2026-10-09T12:00:00.000Z', windowSeconds: 604800 };
const now = new Date('2026-10-03T12:00:00Z');
const grant = (endsAt: string | null, resetsLeft = 1): ResetGrant => ({ endsAt, resetsLeft });
const thursday = grant('2026-10-08T18:00:00Z'), saturday = grant('2026-10-10T18:00:00Z');

describe('reset weeks', () => {
  it.each([thursday, saturday, grant('2026-10-11T18:00:00Z')])('uses the same Friday reset for an expiry on $endsAt with a three-day margin', g => {
    expect(resetWeek(now, friday, [g], 3)).toMatchObject({ kind: 'automatic', endsAt: friday.resetsAt, grant: { endsAt: new Date(g.endsAt!).toISOString() } });
    expect(resetWeek(now, friday, [g], 0)?.kind ?? null).toBe(g === thursday ? 'automatic' : null);
  });

  it('puts an expiry at the shifted boundary into the next week', () => {
    expect(resetWeek(now, friday, [grant('2026-10-12T12:00:00Z')], 3)).toBeNull();
  });

  it('moves the earlier grants back past each occupied week', () => {
    const sunday = grant('2026-10-11T18:00:00Z'), grants = [saturday, thursday, sunday];
    expect(resetWeek(now, friday, grants, 3)?.grant.endsAt).toBe('2026-10-11T18:00:00.000Z');
    expect(resetWeek(new Date('2026-09-30T12:00:00Z'), friday, grants, 3)?.grant.endsAt).toBe('2026-10-10T18:00:00.000Z');
    expect(resetWeek(new Date('2026-09-23T12:00:00Z'), friday, grants, 3)?.grant.endsAt).toBe('2026-10-08T18:00:00.000Z');
    expect(resetWeek(new Date('2026-09-30T12:00:00Z'), friday, [grant(saturday.endsAt, 2)], 3)?.grant.resetsLeft).toBe(2);
  });

  it('clears a manual week on request or at the regular reset, and keeps an automatic week', () => {
    const undated = grant(null), later = grant('2026-10-17T18:00:00Z');
    expect(resetWeek(now, friday, [undated], 3, friday.resetsAt)).toEqual({ kind: 'manual', endsAt: friday.resetsAt, grant: undated });
    expect(resetWeek(now, friday, [undated], 3)).toBeNull();
    expect(resetWeek(new Date(friday.resetsAt), friday, [undated], 3, friday.resetsAt)).toBeNull();
    expect(resetWeek(now, friday, [saturday], 3, friday.resetsAt)?.kind).toBe('automatic');
    expect(resetWeek(new Date(friday.resetsAt), friday, [later], 3)?.kind).toBe('automatic');
    expect(resetWeek(new Date(friday.resetsAt), friday, [grant(later.endsAt, 0)], 3, friday.resetsAt)).toBeNull();
    expect(resetWeek(now, friday, [grant(null, 0)], 3, friday.resetsAt)).toBeNull();
  });

  it('needs a meter and a reset time, and drops expired or paused grants', () => {
    expect(resetWeek(now, undefined, [thursday], 3, friday.resetsAt)).toBeNull();
    expect(resetWeek(now, { ...friday, resetsAt: null }, [thursday], 3, friday.resetsAt)).toBeNull();
    expect(resetWeek(now, friday, [{ ...thursday, paused: true }, grant(now.toISOString())], 3, friday.resetsAt)).toBeNull();
  });
});

describe('manual grants', () => {
  it('uses a restart provider reading when its manual field is blank', () => {
    const usage = { notes: { resets_available: 2 } };
    expect(providerResetStatus('codex', usage, now, { resets: '' }).resetsAvailable).toBe(2);
    expect(providerResetStatus('codex', usage, now, { resets: '1' }).resetsAvailable).toBe(1);
  });

  it('accepts counts, preserves expiries across config loads, and uses the same filter as a reading', () => {
    const config = defaultConfig(), row = config.providers.find(p => p.id === 'claude')!;
    const input = [{ count: 2, endsAt: saturday.endsAt }, thursday, { ...thursday, paused: true }, grant(now.toISOString())];
    const loaded = migrateConfig({ ...config, providers: [{ ...row, settings: { resets: input, resetMarginDays: 1, resetLeadDays: 4 } }] });
    const settings = loaded.providers.find(p => p.id === 'claude')!.settings;
    expect(providerResetStatus('claude', undefined, now, settings)).toMatchObject({ resetsAvailable: 3, resetsEndsAt: '2026-10-08T18:00:00.000Z', resetMarginDays: 1, resetLeadDays: 4 });
    expect(openGrants(input, now).left).toBe(3);
    const legacy = migrateConfig({ ...config, providers: [{ ...row, settings: { resets: 2 } }] }).providers.find(p => p.id === 'claude')!.settings;
    expect(providerResetStatus('claude', undefined, now, legacy).grants).toEqual([grant(null, 2)]);
    expect(parseResetEntries(['2', '1@2026-10-10'])).toEqual([grant(null, 2), grant('2026-10-10T23:59:59.999Z')]);
    expect(() => parseResetEntries(['1@2026-02-30'])).toThrow('valid expiry date');
  });
});
