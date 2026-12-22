import { afterEach, expect, it, vi } from 'vitest';
import { defaultConfig, type Shell, type Snapshot } from '@augur/core';
import { App } from '../src/app';
import { renderDashboard } from '../src/views/dashboard';

const { pull, collect } = vi.hoisted(() => ({ pull: vi.fn(), collect: vi.fn() }));
vi.mock('@augur/core', async (original) => ({ ...await original<typeof import('@augur/core')>(), pullSnapshot: pull, collectFor: collect }));

const seen = '2026-02-12T09:00:00Z';
const next = '2026-02-12T09:05:00Z';
const desktop = { id: 'codex', name: 'Codex', ok: true, stale: false, error: null, fetchedAt: seen, meters: [], money: [], notes: { fromDesktop: true } };

function paired(seenAt: string | null = seen) {
  vi.stubGlobal('document', { body: { classList: { add: vi.fn(), remove: vi.fn() } } });
  vi.stubGlobal('ResizeObserver', class {});
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  const saveSnapshot = vi.fn(), saveConfig = vi.fn();
  const shell = { kind: 'pwa', host: {}, saveSnapshot, saveConfig, saveHistory: vi.fn(), saveAlertState: vi.fn() };
  const app = new App(shell as unknown as Shell, {} as HTMLElement, {} as HTMLElement);
  const config = defaultConfig();
  config.sync = { relay: 'https://relay.example.com', channel: 'a'.repeat(64), seenAt };
  config.providers = config.providers.filter(p => p.id === 'codex').map(p => ({ ...p, enabled: true }));
  const snapshot: Snapshot = { schema: 1, generatedAt: seen, providers: { codex: desktop } };
  Object.assign(app, { config, snapshot, render: vi.fn(), raise: vi.fn(), alertFailedRefreshes: vi.fn(), loadGateStatus: vi.fn(), updateTray: vi.fn() });
  collect.mockResolvedValue({ schema: 1, generatedAt: next, providers: {} });
  return { app, saved: () => saveSnapshot.mock.calls.at(-1)![0] as Snapshot, saveConfig, config };
}

afterEach(() => { vi.unstubAllGlobals(); vi.resetAllMocks(); });

it.each([seen, '2026-02-11T09:00:00Z', null])('retains only accepted readings when the relay returns %s', async (at) => {
  const { app, saved, saveConfig, config } = paired();
  if (at) pull.mockResolvedValue({ snapshot: { generatedAt: at, providers: {} }, history: [] });
  else pull.mockRejectedValue(new Error('offline'));
  await app.refresh();
  await app.refresh();
  expect(saved().providers.codex).toEqual(desktop);
  expect(config.sync?.seenAt).toBe(seen);
  expect(saveConfig).not.toHaveBeenCalled();
});

it('shows the desktop sync time even after a local refresh', () => {
  const { config } = paired();
  config.sync!.seenAt = new Date(Date.now() - 5 * 60000).toISOString();
  const snapshot: Snapshot = { schema: 1, generatedAt: new Date().toISOString(), providers: {} };
  const html = renderDashboard({ config, snapshot, history: [], plugins: new Map(), busy: false, twoColumns: false, expanded: null, dark: false, shellKind: 'pwa', paired: true });
  expect(html).toContain('Synced 5m ago');
});

it('updates readings without replacing settings on an existing phone', async () => {
  const { app, saved, config } = paired();
  config.layout.theme = 'dark';
  const before = structuredClone(config);
  const reading = { ...desktop, fetchedAt: next };
  pull.mockResolvedValue({ snapshot: { generatedAt: next, providers: { codex: reading } }, history: [], config: { layout: { theme: 'light' } } });
  await app.refresh();
  expect(saved().providers.codex).toEqual(reading);
  expect(config).toEqual({ ...before, sync: { ...before.sync, seenAt: next } });
});

it('drops a missing provider when the desktop sends a newer snapshot', async () => {
  const { app, saved, config } = paired();
  pull.mockResolvedValue({ snapshot: { generatedAt: next, providers: {} }, history: [] });
  await app.refresh();
  expect(saved().providers).toEqual({});
  expect(config.sync?.seenAt).toBe(next);
});

it('does not carry readings to a new pairing', async () => {
  const { app, saved } = paired(null);
  pull.mockResolvedValue(null);
  await app.refresh();
  expect(saved().providers).toEqual({});
});

it('keeps a local reading ahead of cached data', async () => {
  const { app, saved } = paired();
  const local = { ...desktop, fetchedAt: next, notes: {} };
  collect.mockResolvedValue({ schema: 1, generatedAt: next, providers: { codex: local } });
  pull.mockResolvedValue(null);
  await app.refresh();
  expect(saved().providers.codex).toEqual(local);
});
