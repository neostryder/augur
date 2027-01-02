import { expect, it } from 'vitest';
import { defaultConfig, type ProviderSnapshot, type Snapshot } from '@augur/core';
import { renderDashboard } from '../src/views/dashboard';

const provider: ProviderSnapshot = { id: 'claude-api', name: 'Claude API', ok: true, stale: false, error: null, plan: null, fetchedAt: null, notes: {},
  meters: [{ id: 'monthly_credit', label: 'Monthly credit', usedPct: 8.7, resetsAt: '2026-11-27T00:00:00.000Z', windowSeconds: 2493547, windowKind: 'monthly', detail: '456.27 of 500 left' }],
  money: [{ id: 'credit', label: 'API credit left', amount: 460.55, currency: 'USD' },
    { id: 'spend', label: 'Spend this month', amount: 40.45, currency: 'USD', detail: 'Resets 2026-12-01 UTC <b>' }] };

it('shows the spend reset date in the spend tile, and no date on a tile without one', () => {
  const config = defaultConfig();
  config.providers = [{ id: 'claude-api', enabled: true, settings: {} }];
  const snapshot: Snapshot = { schema: 1, generatedAt: '', providers: { 'claude-api': provider } };
  const html = renderDashboard({ config, snapshot, history: [], plugins: new Map(), busy: false, twoColumns: false, expanded: null, dark: false, shellKind: 'desktop' });
  const tiles = html.split('<div class="tile">').slice(1);
  expect(tiles[0]).toContain('API credit left');
  expect(tiles[0]).not.toContain('Resets');
  expect(tiles[1]).toContain('$40.45');
  expect(tiles[1]).toContain('<div class="l">Resets 2026-12-01 UTC &lt;b&gt;</div>');
});
