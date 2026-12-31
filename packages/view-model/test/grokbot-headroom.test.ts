import { describe, it, expect } from 'vitest';
import { grokBotMeter } from '@augur/core';
import { providerHeadroom } from '@augur/dispatch-protocol';

describe('Grok Bot limit and routing', () => {
  it('leaves the Grok CLI headroom unchanged when the Grok Bot limit is used up', () => {
    const cli = { id: 'supergrok', label: 'Weekly SuperGrok limit', usedPct: 0, windowKind: 'weekly' as const, windowSeconds: 604800, resetsAt: '2027-01-06T23:29:34Z' };
    const bot = grokBotMeter({ usagePercent: 100, hasLimit: true, periodStart: '2026-12-24T23:27:05Z', resetsAt: '2026-12-31T23:27:05Z' })!;
    const now = new Date('2026-12-31T00:00:00Z');
    const usage = (meters: object[]) => ({ id: 'grok', name: 'SpaceXSI', ok: true, meters, money: [] }) as never;
    const th = { denyPct: 95, minBalance: null };
    expect(providerHeadroom(usage([cli, bot]), th, now)).toEqual(providerHeadroom(usage([cli]), th, now));
  });
});
