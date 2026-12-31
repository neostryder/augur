import { describe, expect, it } from 'vitest';
import { pressure, withSplitPools, type UsageSnapshot } from '../src/pace.js';
import type { PolicyFile } from '@augur/core';

const now = new Date('2026-12-30T12:00:00Z');
const meter = (id: string, usedPct: number, active: boolean) => ({ id, label: id, usedPct, resetsAt: '2027-01-02T12:00:00Z', windowSeconds: 604800, windowKind: 'weekly' as const, active });
const usage = (): UsageSnapshot => ({ providers: { grok: { id: 'grok', fetchedAt: now.toISOString(), meters: [meter('seven_day', 0, true), meter('grokbot_scoped', 96, false)], money: [] } } });
const provider = (name: string, label: string) => ({ name, metered: true, thresholds: { warnPct: 80, denyPct: 95, minBalance: null }, models: { [label]: { status: 'confirmed' } } });
const policy = { providers: { grok: provider('SpaceXSI', 'grok/grok'), grokbot: provider('Grok Bot', 'grokbot/agent') } } as unknown as PolicyFile;

describe('split limits', () => {
  it('paces each pool on its own meter', () => {
    const press = pressure(policy, withSplitPools(usage()), now);
    expect(press.grok?.headroom).toBeGreaterThan(0.5);
    expect(press.grokbot).toMatchObject({ headroom: 0, spent: true });
  });

  it('leaves the snapshot alone without that meter, and never replaces a reading of the provider itself', () => {
    const bare: UsageSnapshot = { providers: { grok: { id: 'grok', meters: [meter('seven_day', 3, true)] } } };
    expect(withSplitPools(bare)).toBe(bare);
    const own = usage();
    own.providers.grokbot = { id: 'grokbot', meters: [meter('seven_day', 1, true)] };
    expect(withSplitPools(own)).toBe(own);
    expect(withSplitPools(null)).toBeNull();
  });
});
