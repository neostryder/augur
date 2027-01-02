import { describe, expect, it, vi } from 'vitest';
import type { EngineState } from '@augur/core';
import { Screen, ASCII } from '@augur/terminal';
import { Link } from '../src/link.js';
import { NOW, ch, k, setup, state } from './fixtures.js';
import { columnChart, sparkline, UsagePage } from '../src/screens/usage.js';

describe('frame', () => {
  it('shows the tabs, the alert count and the footer hints', () => {
    const { draw } = setup();
    const text = draw(140);
    expect(text.split('\n')[0]).toMatch(/Augur +1 Usage +2 Alerts \(2\) +3 Rules +4 Dispatch +5 Balance +6 Local +7 Settings +8 Setup +Updated 3m ago/);
    expect(text.split('\n').at(-1)).toMatch(/Enter 7-day chart .* \? Help +q Quit/);
  });

  it('says when the service cannot be reached, and quits or retries from there', async () => {
    const { app, link, draw } = setup(null);
    expect(draw()).toContain('The Augur service cannot be reached.');
    expect(draw()).toContain('ENOENT');
    const connect = vi.spyOn(link, 'connect').mockResolvedValue();
    await app.key(ch('r'));
    expect(connect).toHaveBeenCalled();
    expect(await app.key(ch('q'))).toBe('quit');
  });

  it('switches pages with digits and Tab, and opens and closes help', async () => {
    const { app, draw } = setup();
    await app.key(ch('2'));
    expect(app.active).toBe(1);
    await app.key(k('tab'));
    expect(app.active).toBe(2);
    await app.key(k('tab', { shift: true }));
    await app.key(k('tab', { shift: true }));
    expect(app.active).toBe(0);
    await app.key(ch('?'));
    expect(draw()).toContain('Everywhere');
    await app.key(k('escape'));
    expect(draw()).not.toContain('Everywhere');
  });

  it('refreshes on r and shows engine errors in the footer', async () => {
    const { app, link, calls, draw } = setup();
    await app.key(ch('r'));
    expect(calls).toEqual([['refresh', [true]]]);
    link.run = async () => { throw new Error('No route to the engine.'); };
    await app.key(ch('r'));
    expect(draw().split('\n').at(-1)).toContain('No route to the engine.');
  });
});

describe('usage page', () => {
  it('keeps offers collapsed until opened', async () => {
    const s = state();
    s.config.providers = [{ id: 'higgsfield', enabled: true, settings: {} }];
    s.snapshot!.providers.higgsfield = { id: 'higgsfield', name: 'Higgsfield', ok: true, stale: false, fetchedAt: null, error: null, meters: [], money: [], notes: { higgsfieldOffers: [{ name: 'Example Unlimited', starts: 'Jan 2, 2027', expires: 'Jan 9, 2027' }] } };
    const usage = new UsagePage(), t = setup(s, { pages: [usage] });
    expect(t.draw(100, 40)).toContain('Active Higgsfield unlimited offers: 1');
    expect(t.draw(100, 40)).not.toContain('Example Unlimited');
    usage.selected = 'o:higgsfield';
    await t.app.key(k('enter'));
    expect(t.draw(100, 40)).toContain('Example Unlimited, Jan 9, 2027');
  });
  it('draws the most-used limit, each provider and its limits', () => {
    const text = setup().draw();
    expect(text).toMatch(/91% +Claude, week/);
    expect(text).toMatch(/Claude +Max +3m ago/);
    expect(text).toMatch(/Session .*42%/);
    expect(text).toMatch(/Resets in 2h 0m, .* +On pace/);
    expect(text).toMatch(/Week .*91%\n +Near limit/);
    expect(text).toMatch(/Codex +Stale, updated 2h ago/);
    expect(text).toContain('Credits $12.50 of $50.00');
    expect(text).toContain('Refresh failed: Timed out. Showing the figures from 2h ago.');
    expect(text).not.toContain('Jev');
  });

  it('draws seven daily spend blocks with the project detail and activity note', () => {
    const st = state();
    st.config.providers = [{ id: 'openai-api', enabled: true, settings: {} }];
    const days = Array.from({ length: 7 }, (_, day) => ({ date: '2026-11-' + String(day + 2).padStart(2, '0'), spend: day, requests: day }));
    st.snapshot!.providers = { 'openai-api': { id: 'openai-api', name: 'OpenAI API', ok: true, stale: false, error: null, plan: null, fetchedAt: null,
      meters: [], money: [{ id: 'spend', label: 'Spent this month (organization)', amount: 50, currency: 'USD' }, { id: 'project_spend', label: 'Project spend, last 7 days', amount: 21, currency: 'USD', detail: 'Personal' }],
      notes: { openaiDays: days, openaiWeek: { requests: 21, tokens: 48200 } } } };
    const glyphs = new Screen(1, 1).glyphs.levels;
    const strip = [0, 1, 2, 3, 5, 6, 7].map(index => glyphs[index]).join('');
    const out = setup(st).draw();
    expect(out).toContain('Spent this month (organization) $50.00');
    expect(out).toContain('Project spend, last 7 days $21.00 (Personal)');
    expect(out).toContain(strip + '  Project spend, last 7 days');
    expect(out).toContain('Last 7 days: 21 requests, 48,200 tokens');
    st.snapshot!.providers['openai-api']!.notes = {};
    expect(setup(st).draw()).not.toContain(strip);
  });

  it('shows the spend reset date apart from the Monthly credit deadline', () => {
    const st = state();
    st.config.providers = [{ id: 'claude-api', enabled: true, settings: {} }];
    st.snapshot!.providers = { 'claude-api': { id: 'claude-api', name: 'Claude API', ok: true, stale: false, error: null, plan: null, fetchedAt: null, notes: {},
      meters: [{ id: 'monthly_credit', label: 'Monthly credit', usedPct: 8.7, resetsAt: '2026-11-27T00:00:00.000Z', windowSeconds: 2493547, windowKind: 'monthly', detail: '456.27 of 500 left' }],
      money: [{ id: 'credit', label: 'API credit left', amount: 460.55, currency: 'USD' }, { id: 'spend', label: 'Spend this month', amount: 40.45, currency: 'USD', detail: 'Resets 2026-12-01 UTC' }] } };
    const out = setup(st).draw();
    expect(out).toContain('456.27 of 500 left');
    expect(out).toContain('API credit left $460.55   Spend this month $40.45 (Resets 2026-12-01 UTC)');
  });

  it('moves the selection, collapses a provider and reorders providers', async () => {
    const s = setup();
    s.draw();
    const p = s.app.page as UsagePage;
    expect(p.selected).toBe('m:claude|session');
    await s.app.key(k('down'));
    expect(p.selected).toBe('m:claude|week');
    await s.app.key(ch(' '));
    expect(s.calls[0]![0]).toBe('saveConfig');
    expect((s.calls[0]![1][0] as EngineState['config']).layout.collapsed).toEqual(['claude']);
    expect(p.selected).toBe('p:claude');
    await s.app.key(k('up', { alt: true }));
    expect(s.calls.length).toBe(1);
    await s.app.key(k('down', { alt: true }));
    expect((s.calls[1]![1][0] as EngineState['config']).providers.map((x) => x.id)).toEqual(['codex', 'jev', 'claude']);
  });

  it('hides zero money rows and saves the show-hidden choice with h', async () => {
    const st = state();
    st.config.providers = [{ id: 'gemini', enabled: true, settings: {} }];
    st.snapshot!.providers = { gemini: { id: 'gemini', name: 'Gemini', ok: true, stale: false, error: null, plan: null,
      fetchedAt: st.snapshot!.generatedAt, meters: [], money: [{ id: 'month', label: 'Month spend', amount: 0, currency: 'USD' }], notes: {} } };
    const s = setup(st);
    expect(s.draw()).toContain('[ ] Show hidden rows (h)');
    expect(s.draw()).toContain('No usage this month');
    expect(s.draw()).not.toContain('Month spend');
    await s.app.key(ch('h'));
    const config = s.calls[0]![1][0] as EngineState['config'];
    expect(config.layout.showHiddenRows).toBe(true);
    st.config = config;
    expect(s.draw()).toContain('[x] Show hidden rows (h)');
    expect(s.draw()).toContain('Month spend $0.00');
    expect(s.draw()).not.toContain('No usage this month');
    await s.app.key(ch('h'));
    expect((s.calls[1]![1][0] as EngineState['config']).layout.showHiddenRows).toBe(false);
  });

  it('adds a sparkline on a wide terminal', () => {
    expect(setup().draw(130).split('\n').find((l) => l.includes('Session'))).toMatch(/▁ +▄ +42%$/);
  });

  it('opens the usage page and the seven-day chart', async () => {
    const s = setup();
    s.draw();
    await s.app.key(ch('o'));
    expect(s.opened).toEqual(['https://claude.ai/settings/usage']);
    await s.app.key(k('enter'));
    const text = s.draw();
    expect(text).toContain('Claude, Session: last 7 days');
    expect(text).toContain('2 readings');
  });

  it('points to settings when no provider is on', () => {
    const st = state();
    st.config.providers.forEach((p) => { p.enabled = false; });
    expect(setup(st).draw()).toContain('No providers turned on yet.');
  });

  it('draws a sparkline and a column chart from readings', () => {
    const sc = new Screen(30, 1);
    sparkline(sc, 0, 0, 24, [[NOW - 20 * 3600e3, 0], [NOW - 3600e3, 100]], NOW, {});
    expect(sc.row(0).trimEnd()).toBe('    ▁' + ' '.repeat(18) + '█');
    const ascii = new Screen(40, 8, ASCII);
    columnChart(ascii, { x: 0, y: 0, w: 40, h: 8 }, [[NOW - 3600e3, 100], [NOW - 6 * 86400e3, 50]], NOW, {});
    expect(ascii.row(0)).toMatch(/^100%.*#$/);
    expect(ascii.row(6)).toMatch(/^ {5}-+$/);
  });
});

describe('alerts page', () => {
  it('lists the window app alerts newest first and dismisses them', async () => {
    const s = setup();
    await s.app.key(ch('2'));
    const text = s.draw();
    expect(text.indexOf('Codex at 90%')).toBeLessThan(text.indexOf('Claude at 75%'));
    expect(text).not.toContain('Phone only');
    expect(text).toContain('Dismissing an alert here clears it everywhere Augur shows it.');
    await s.app.key(ch('d'));
    expect(s.calls).toEqual([['dismiss', [['a2']]]]);
    await s.app.key(ch('D'));
    expect(s.calls[1]).toEqual(['dismiss', [['a2', 'a1']]]);
  });

  it('says so when there are none', async () => {
    const st = state();
    st.feed.alerts = [];
    const s = setup(st);
    await s.app.key(ch('2'));
    expect(s.draw()).toContain('No alerts.');
  });
});

describe('link', () => {
  it('starts the service once, then keeps trying', async () => {
    const st = state();
    let tries = 0;
    const watch = vi.fn(async () => { tries++; if (tries === 1) throw Object.assign(new Error('not running'), { code: 'unreachable' }); return { state: st, views: [], close() {} }; });
    const launch = vi.fn(async () => ({ pid: 1 }));
    const link = new Link({ watch: watch as never, launch });
    await link.connect();
    expect(launch).toHaveBeenCalledTimes(1);
    expect(link.status).toBe('up');
    expect(link.state).toBe(st);
    link.close();
  });

  it('starts the service again when it is lost after being up', async () => {
    const st = state();
    let handlers: Parameters<typeof import('@augur/augurd').watchEngine>[1] = {};
    let tries = 0;
    const watch = vi.fn(async (_h: unknown, hs: typeof handlers) => {
      tries++;
      if (tries === 2) throw Object.assign(new Error('not running'), { code: 'unreachable' });
      handlers = hs;
      return { state: st, views: [], close() {} };
    });
    const launch = vi.fn(async () => ({ pid: 1 }));
    const link = new Link({ watch: watch as never, launch, retryMs: 1 });
    await link.connect();
    expect(launch).not.toHaveBeenCalled();
    handlers!.closed!(new Error('gone'));
    await vi.waitFor(() => expect(link.status).toBe('up'));
    expect(launch).toHaveBeenCalledTimes(1);
    link.close();
  });

  it('applies changes and reports a dropped connection', async () => {
    const st = state();
    let handlers: Parameters<typeof import('@augur/augurd').watchEngine>[1] = {};
    const link = new Link({ watch: (async (_h: unknown, hs: typeof handlers) => { handlers = hs; return { state: st, views: [], close() {} }; }) as never, retryMs: 60000 });
    const seen: Array<string[] | null> = [];
    link.onChange((keys) => seen.push(keys));
    await link.connect();
    handlers!.change!(['busy'], { busy: true });
    expect(link.state!.busy).toBe(true);
    handlers!.closed!(new Error('gone'));
    expect([link.status, link.error]).toEqual(['down', 'gone']);
    expect(seen).toContainEqual(['busy']);
    link.close();
  });
});
