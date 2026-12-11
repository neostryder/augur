import { describe, expect, it } from 'vitest';
import { defaultConfig, readFleet, withCompactFleet } from '@augur/core';
import type { Snapshot } from '@augur/core';
import { localCard, localPage } from '@augur/view-model';
import { localCardBody, renderLocal } from '../src/views/local';
import { renderDashboard } from '../src/views/dashboard';

const model = (id: string, state: string, idle: number | null = 12, mb = 6144) => ({ id, state, memory_mb: mb, idle_secs: idle, yielded: [] });
const fleet = readFleet({
  self: { name: 'Alpha', ledger: { budget_mb: 65536, used_mb: 24576, free_mb: 40960, models: [model('judge-8b', 'ready'), model('embed-small', 'installed', null, 0)] },
    roles: [{ name: 'judge', chain: ['judge-8b'], refuses_degrade: false }, { name: 'embed', chain: ['embed-small'], refuses_degrade: false }, { name: 'transcribe', chain: ['whisper@Charlie'], refuses_degrade: true }] },
  peers: [{ name: 'Charlie', up: false, error: 'connection <refused>', checked_secs_ago: 9, models: [], ledger: null }] });
const snap = { generatedAt: '2026-10-11T12:00:00Z', providers: { cogitator: { id: 'cogitator', name: 'Cogitator', ok: true, stale: false, error: null, plan: null, detail: '', meters: [], money: [],
  fetchedAt: '2026-10-11T11:59:56Z', links: {}, notes: { fleet } } } } as unknown as Snapshot;
const now = Date.parse('2026-10-11T12:00:00Z');

describe('the local card on the dashboard', () => {
  it('shows the summary, a chip per role, and an Open button', () => {
    const html = localCardBody(localCard(snap)!);
    expect(html).toContain('1 of 2 machines up');
    expect(html).toContain('judge Alpha');
    expect(html).toContain('embed cold');
    expect(html).toContain('transcribe down');
    expect(html).toContain('data-action="local"');
  });

  it('has no Open button on a phone, which gets the summary alone', () => {
    const html = localCardBody(localCard(withCompactFleet(snap))!);
    expect(html).toContain('machines up');
    expect(html).not.toContain('data-action="local"');
    expect(html).toContain('This device shows a summary.');
  });
});

describe('usage row visibility', () => {
  it('hides zero money rows, renders the empty status, and restores rows with the saved flag', () => {
    const config = defaultConfig();
    config.providers = [{ id: 'gemini', enabled: true, settings: {} }];
    const snapshot: Snapshot = { schema: 1, generatedAt: '', providers: { gemini: { id: 'gemini', name: 'Gemini',
      ok: true, stale: false, error: null, plan: null, fetchedAt: null, meters: [], notes: {},
      money: [{ id: 'month', label: 'Month spend', amount: 0, currency: 'USD' }] } } };
    const dashboard = { config, snapshot, history: [], plugins: new Map(), busy: false, twoColumns: false, expanded: null, dark: false, shellKind: 'desktop' as const };
    const hidden = renderDashboard(dashboard);
    expect(hidden).toContain('data-show-hidden-rows');
    expect(hidden).toContain('No usage this month');
    expect(hidden).not.toContain('Month spend');
    config.layout.showHiddenRows = true;
    const shown = renderDashboard(dashboard);
    expect(shown).toContain('data-show-hidden-rows checked');
    expect(shown).toContain('Month spend');
    expect(shown).toContain('$0.00');
    expect(shown).not.toContain('No usage this month');
  });

  it('keeps fleet details without an empty-usage status', () => {
    const config = defaultConfig();
    config.providers = [{ id: 'cogitator', enabled: true, settings: {} }];
    const html = renderDashboard({ config, snapshot: snap, history: [], plugins: new Map(), busy: false, twoColumns: false, expanded: null, dark: false, shellKind: 'desktop' });
    expect(html).toContain('1 of 2 machines up');
    expect(html).not.toContain('No usage this month');
  });
});

describe('the Local page', () => {
  const page = localPage(snap, now);

  it('asks for the provider when there is no reading, and says when it is only waiting', () => {
    expect(renderLocal({ page: null, waiting: false, sel: null, canJobs: false, jobs: null })).toContain('Add the Cogitator provider in settings');
    expect(renderLocal({ page: null, waiting: true, sel: null, canJobs: false, jobs: null })).toContain('Reading the fleet.');
  });

  it('opens the first machine, lists its models, and lets another be picked', () => {
    const html = renderLocal({ page, waiting: false, sel: null, canJobs: false, jobs: null });
    expect(html).toContain('Loaded models, Alpha');
    expect(html).toContain('judge-8b');
    expect(html).toContain('data-action="local-machine" data-value="Charlie"');
    const down = renderLocal({ page, waiting: false, sel: 'Charlie', canJobs: false, jobs: null });
    expect(down).toContain('Loaded models, Charlie');
    expect(down).toContain('down: connection &lt;refused&gt;');
  });

  it('shows the role chains and what each role waits on', () => {
    const html = renderLocal({ page, waiting: false, sel: null, canJobs: false, jobs: null });
    expect(html).toContain('Roles and their chains');
    expect(html).toContain('This role never falls back.');
  });

  it('shows recent local jobs only where the dispatch service is, and says when there are none', () => {
    expect(renderLocal({ page, waiting: false, sel: null, canJobs: false, jobs: null })).not.toContain('Recent local jobs');
    expect(renderLocal({ page, waiting: false, sel: null, canJobs: true, jobs: null })).toContain('Loading jobs.');
    expect(renderLocal({ page, waiting: false, sel: null, canJobs: true, jobs: [] })).toContain('No local jobs yet.');
  });

  it('warns when the last reading is old because the gateway could not be reached', () => {
    const stale = localPage({ ...snap, providers: { cogitator: { ...snap.providers.cogitator!, stale: true } } } as Snapshot, now);
    expect(renderLocal({ page: stale, waiting: false, sel: null, canJobs: false, jobs: null })).toContain('Cogitator is not reachable.');
  });
});
