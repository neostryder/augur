import { readFileSync, writeFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import type { AppConfig, EngineState } from '@augur/core';
import { Screen } from '@augur/terminal';
import { pages } from '../src/index.js';
import { SettingsPage, type SettingsDeps } from '../src/screens/settings.js';
import { ch, k, setup, state } from './fixtures.js';

function settings(deps: Partial<SettingsDeps> = {}, s: EngineState = state(), results: Record<string, unknown> = {}) {
  const page = new SettingsPage({ platform: 'linux', env: { EDITOR: 'ed' }, ...deps });
  const list = pages();
  list[4] = page;
  const t = setup(s, { pages: list, results });
  t.app.active = 4;
  const saved = () => t.calls.filter(([m]) => m === 'saveConfig').map(([, a]) => a[0] as AppConfig);
  return { ...t, page, saved };
}

describe('settings page', () => {
  it('shows Higgsfield credit thresholds in credits', () => {
    const s = state();
    s.snapshot!.providers.higgsfield = { id: 'higgsfield', name: 'Higgsfield', ok: true, stale: false, fetchedAt: null, error: null, meters: [], money: [{ id: 'available_credits', label: 'Total available credits', amount: 12, currency: 'credits' }] };
    const t = settings({}, s);
    expect(t.page.rows(t.app.ctx()!).find(row => 'id' in row && row.id === 'bal:higgsfield.available_credits')).toMatchObject({ placeholder: 'credits' });
  });
  it('round trips job alert switches through the owner settings calls', async () => {
    const t = settings(), values = { stalled: true, failed: true, overUsualTime: true, usualMultiple: 3, minSamples: 8, stallMinutes: 10, webhookUrl: '', webhookKeyName: '', webhookFormat: 'augur' };
    const calls: unknown[] = [];
    vi.spyOn(t.link, 'call').mockImplementation((async (method: string, params: { key: string; value: string }) => {
      if (method === 'ledger_settings') return { ...values };
      if (method === 'gateway_admin') return { keys: [], links: [], host: 'localhost', port: 0 };
      calls.push(params);
      if (params.key === 'ledgerAlerts.webhookFormat') values.webhookFormat = params.value === 'event' ? 'cresset' : params.value;
      else values.failed = params.value === 'true';
      return { ok: true };
    }) as never);
    await t.page.refresh(t.app.ctx()!);
    t.page.form.focus = 'job-alert-failed'; await t.app.key(ch(' '));
    expect(calls).toEqual([{ key: 'ledgerAlerts.failed', value: 'false' }]);
    expect(values.failed).toBe(false);
    expect(t.draw(100, 200)).toContain('Augur job alert');
    t.page.form.focus = 'job-alert-webhookFormat'; await t.app.key(k('right'));
    expect(calls[1]).toEqual({ key: 'ledgerAlerts.webhookFormat', value: 'event' });
    expect(t.page.rows(t.app.ctx()!).find(row => 'id' in row && row.id === 'job-alert-webhookFormat')).toMatchObject({ value: 'event' });
    const text = t.draw(100, 200);
    expect(text).toContain('< Event payload >'); expect(text).not.toMatch(/cresset/i);
    expect(t.page.rows(t.app.ctx()!).find(row => 'id' in row && row.id === 'job-alert-failed')).toMatchObject({ on: false });
  });
  it('leaves phone pairing off until both addresses are entered', () => {
    const t = settings();
    const rows = t.page.rows(t.app.ctx()!);
    const row = (id: string) => rows.find((item) => 'id' in item && item.id === id);
    expect(row('relay')).toMatchObject({ value: '', placeholder: 'https://relay.example.net' });
    expect(row('pwa')).toMatchObject({ value: '', placeholder: 'https://apps.example.net' });
    expect(row('pair')).toMatchObject({ disabled: true, desc: 'Enter your relay address and phone app address to pair a phone.' });
  });

  it('shows why an invalid phone app address disables pairing', () => {
    const s = state();
    s.config.sync = { relay: 'https://relay.example.net', pwaUrl: 'not a URL', channel: '' };
    const t = settings({}, s);
    expect(t.page.rows(t.app.ctx()!).find(row => 'id' in row && row.id === 'pair')).toMatchObject({
      disabled: true, desc: 'Enter a valid relay address and HTTPS phone app address.',
    });
  });

  it('lists gateway keys and linked people and sends owner actions', async () => {
    const t = settings(), ctx = t.app.ctx()!;
    const key = { id: 'key-id', tier: 'internal', createdAt: 0 };
    const status = { keys: [key], links: [{ id: 'person', name: 'Example Person', externalId: 'external-person' }], host: 'localhost', port: 7431 };
    const call = vi.spyOn(t.link, 'call').mockResolvedValue(status as never);
    await t.page.refresh(ctx);
    const rows = t.page.rows(ctx);
    const buttons = rows.find(row => 'id' in row && row.id === 'gateway-key:key-id');
    const user = rows.find(row => 'id' in row && row.id === 'gateway-user:person');
    expect(buttons).toMatchObject({ kind: 'buttons', label: 'internal' });
    expect(user).toMatchObject({ kind: 'action', label: 'Example Person', desc: 'external-person' });
    if (buttons?.kind === 'buttons') await buttons.buttons.find(item => item.button === 'Revoke')?.run();
    if (user?.kind === 'action') await user.run();
    expect(call).toHaveBeenCalledWith('gateway_admin', { action: 'revoke', id: 'key-id' });
    expect(call).toHaveBeenCalledWith('gateway_admin', { action: 'unlink', id: 'person' });
  });
  it('lists the providers with their switches, then each section', () => {
    const { draw } = settings();
    const text = draw(100, 200);
    expect(text).toMatch(/Claude +\[x\] On  \(Enter for more\)/);
    expect(text).toMatch(/Jev +\[ \] Off/);
    for (const heading of ['Providers', 'Appearance', 'Alerts', 'Custom providers', 'Phone', 'This computer']) expect(text).toContain(heading);
    expect(text).toMatch(/notify-send +Keep in Augur +Claude Code/);
    expect(text).not.toMatch(/Keep in Augur +Claude Code +Phone/);
  });

  it('says what to do about an available update for this kind of install', () => {
    const s = state();
    s.update = { version: '1.3.0', status: 'available', available: { version: '1.4.0' }, changes: null };
    expect(settings({ updateAdvice: 'Run augur update to install it.' }, s).draw(120, 200)).toContain('Version 1.4.0 is available. Run augur update to install it.');
    expect(settings({}, s).draw(120, 200)).toContain('Version 1.4.0 is available.');
  });

  it('starts with the tray pulse on and saves it when toggled off', async () => {
    const { app, page, saved, draw } = settings();
    expect(draw(120, 200)).toMatch(/Pulse the tray arrow +\[x\] On/);
    page.form.focus = 'trayupdatepulse';
    await app.key(ch(' '));
    expect(saved()[0]!.trayUpdatePulse).toBe(false);
  });

  it('names the system column after the platform and adds Phone once paired', () => {
    const s = state();
    s.config.sync = { relay: 'https://r', channel: 'c1', pwaUrl: 'https://p' };
    const { draw } = settings({ platform: 'darwin' }, s);
    expect(draw(110, 200)).toMatch(/macOS +Keep in Augur +Claude Code +Phone/);
  });

  it('turns a provider on with Space and saves the whole config', async () => {
    const { app, page, saved } = settings();
    page.form.focus = 'p:jev';
    await app.key(ch(' '));
    expect(saved()[0]!.providers.find((p) => p.id === 'jev')!.enabled).toBe(true);
  });

  it('opens a provider with Enter: keys are typed masked and saved, sign-ins point to the window app', async () => {
    const { app, page, calls, draw } = settings();
    page.form.focus = 'p:jev';
    await app.key(k('enter'));
    const text = draw(100, 60);
    expect(text).toContain('Signing in needs the window app');
    expect(text).toContain('Refresh every');
    page.form.focus = 'p:jev:apiKey';
    await app.key(k('enter'));
    expect(page.typing()).toBe(true);
    for (const c of 'q1z') await app.key(ch(c));
    expect(app.active).toBe(4);
    expect(draw(100, 60)).not.toContain('q1z');
    await app.key(k('enter'));
    expect(calls).toContainEqual(['setProviderKey', ['jev', 'apiKey', 'q1z']]);
    expect(page.typing()).toBe(false);
  });

  it('cancels an edit with Escape and refuses a bad color', async () => {
    const { app, page, saved, draw } = settings();
    page.open = 'claude';
    page.form.focus = 'p:claude:color';
    await app.key(k('enter'));
    for (const c of 'blue') await app.key(ch(c));
    await app.key(k('escape'));
    expect(saved()).toHaveLength(0);
    await app.key(k('enter'));
    for (const c of 'blue') await app.key(ch(c));
    await app.key(k('enter'));
    expect(saved()).toHaveLength(0);
    expect(draw()).toContain('That is not a hex color');
  });

  it('ticks a cell of the alert grid', async () => {
    const { app, page, saved } = settings();
    page.form.focus = 'outlet:pace';
    const before = state().config.alerts.outlets.pace.augur;
    await app.key(k('right'));
    await app.key(ch(' '));
    expect(saved()[0]!.alerts.outlets.pace.augur).toBe(!before);
  });

  it('shows the idle alert and saves bounded idle settings', async () => {
    const { app, page, saved, draw } = settings();
    const text = draw(120, 200);
    expect(text).toContain('Provider is idle');
    expect(text).toContain('Idle usage threshold (%)');
    expect(text).toContain('Hours below the idle threshold');
    for (const [id, value] of [['idlePct', '8'], ['idleHours', '12']]) {
      page.form.focus = id!;
      await app.key(k('enter'));
      await app.key(k('u', { ctrl: true }));
      for (const c of value!) await app.key(ch(c));
      await app.key(k('enter'));
    }
    expect(saved()[0]!.alerts.idlePct).toBe(8);
    expect(saved()[1]!.alerts.idleHours).toBe(12);
    page.form.focus = 'idlePct';
    await app.key(k('enter'));
    await app.key(k('u', { ctrl: true }));
    for (const c of '101') await app.key(ch(c));
    await app.key(k('enter'));
    expect(saved()).toHaveLength(2);
  });

  it('reads the percentage list the way the window app does', async () => {
    const { app, page, saved } = settings();
    page.form.focus = 'pct';
    await app.key(k('enter'));
    await app.key(k('u', { ctrl: true }));
    for (const c of '95, 50 x 120') await app.key(ch(c));
    await app.key(k('enter'));
    expect(saved()[0]!.alerts.pctThresholds).toEqual([50, 95]);
  });

  it('edits custom providers in the editor, keeping a draft that fails the check', async () => {
    let next = '[{"id":"mine"}]';
    const spawn = vi.fn((cmd: string, file: string) => { expect(cmd).toBe('ed'); expect(readFileSync(file, 'utf8')).toContain('"id": "example"'); writeFileSync(file, next); return true; });
    const { app, page, saved, draw } = settings({ spawn });
    page.form.focus = 'custom';
    await app.key(k('enter'));
    expect(saved()).toHaveLength(0);
    expect(draw(100, 200)).toContain('Each definition needs id, name, auth and requests.');
    spawn.mockImplementation((_cmd, file) => { expect(readFileSync(file, 'utf8')).toBe('[{"id":"mine"}]'); next = '[{"id":"mine","name":"Mine","auth":{"type":"none"},"requests":{"main":{"url":"https://x"}}}]'; writeFileSync(file, next); return true; });
    await app.key(k('enter'));
    expect(saved()[0]!.custom![0]!.id).toBe('mine');
  });

  it('pairs a phone and draws the code with the link, which c copies', async () => {
    const url = 'https://apps.example.net/#pair=abc123';
    const s = state();
    s.config.sync = { relay: 'https://relay.example.net', channel: '', pwaUrl: 'https://apps.example.net' };
    const { app, page, calls, copied, draw } = settings({}, s, { pair: url });
    page.form.focus = 'pair';
    await app.key(k('enter'));
    expect(calls.map(([m]) => m)).toContain('pair');
    const text = draw(100, 50);
    expect(text).toContain('Pair a phone');
    expect(text).toContain(url);
    expect(text).toMatch(/[▀▄█]{6}/);
    expect(draw(60, 20)).toContain('too small for the code');
    await app.key(ch('c'));
    expect(copied).toEqual([url]);
  });

  it('turns start at login on through the service command, where the platform has it', async () => {
    const enable = vi.fn(async () => ({ ok: true, message: 'Augur starts at login.' }));
    const login = { state: () => ({ supported: true, enabled: false }), enable, disable: vi.fn() };
    const { app, page, draw } = settings({ login });
    page.form.focus = 'login';
    await app.key(ch(' '));
    expect(enable).toHaveBeenCalled();
    expect(draw()).toContain('Augur starts at login.');
    const none = settings({ login: { ...login, state: () => ({ supported: false, enabled: false }) } });
    expect(none.draw(100, 200)).not.toContain('Start at login');
  });

  it('shows the full settings on a first run, and Run setup again after that', () => {
    const s = state();
    s.firstRun = true;
    const first = settings({}, s).draw(100, 200);
    expect(first).not.toContain('Start tracking');
    expect(first).not.toContain('Run setup again');
    expect(first).toContain('Appearance');
    expect(settings().draw(100, 200)).toContain('Run setup again');
  });

  it('switches the theme with the arrow keys', async () => {
    const { app, page, saved } = settings();
    page.form.focus = 'theme';
    await app.key(k('right'));
    expect(saved()[0]!.layout.theme).toBe('system');
    await app.key(k('left'));
    expect(saved()[1]!.layout.theme).toBe('light');
  });

  it('scrolls to keep the focused row in view', async () => {
    const { app, page, draw } = settings();
    page.form.focus = 'export';
    const sc = new Screen(100, 20);
    app.draw(sc);
    expect(sc.text()).toContain('Also save the latest numbers');
    await app.key(k('home'));
    expect(draw(100, 20)).toContain('Providers');
  });
});
