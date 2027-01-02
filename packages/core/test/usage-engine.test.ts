import { afterEach, describe, expect, it, vi } from 'vitest';
import { callEngine, defaultConfig, detectResets, emptyPolicy, fieldPath, migrateConfig, newProvider, providerResetStatus, setField, UsageEngine } from '../src/index.js';
import type { AppConfig, EngineKey, EngineShell, ProposedRule, ResetEvent, Snapshot } from '../src/index.js';

function fakeShell(saved: AppConfig | null) {
  const files = new Map<string, string>(), secrets = new Map<string, string>(), exported = new Map<string, string>();
  let config = saved ? structuredClone(saved) : null, snapshot: Snapshot | null = null;
  const shell: EngineShell = {
    host: {
      platform: 'linux',
      http: async () => ({ status: 404, headers: {}, body: '' }),
      secret: async (n: string) => secrets.get(n) ?? null,
      readHomeFile: async (p: string) => files.get(p) ?? exported.get(p) ?? null,
      writeHomeFileAtomic: async (p: string, t: string) => { files.set(p, t); },
    } as EngineShell['host'],
    loadConfig: async () => (config ? structuredClone(config) : null),
    saveConfig: async (c) => { config = structuredClone(c); },
    setSecret: async (n, v) => { secrets.set(n, v); },
    deleteSecret: async (n) => { secrets.delete(n); },
    hasSecret: async (n) => secrets.has(n),
    loadSnapshot: async () => snapshot,
    saveSnapshot: async (s) => { snapshot = s; },
    loadHistory: async () => [],
    saveHistory: async () => undefined,
    loadResets: async () => [], appendResets: async () => undefined,
    loadAlertState: async () => ({}),
    saveAlertState: async () => undefined,
    loadAlertFeed: async () => null,
    saveAlertFeed: async () => undefined,
    exportSnapshot: async (p, json) => { exported.set(p, json); },
    notify: async () => undefined,
  };
  return { shell, secrets, exported, saved: () => config };
}

const base = (): AppConfig => {
  const c = migrateConfig(defaultConfig());
  for (const p of c.providers) p.enabled = false;
  return c;
};

let engine: UsageEngine | null = null;
afterEach(() => { engine?.stop(); engine = null; vi.useRealTimers(); });

describe('the usage engine', () => {
  it('runs a requested SpaceXSI refresh after an in-flight reading', async () => {
    const config = base();
    config.providers.find(provider => provider.id === 'grok')!.enabled = true;
    const f = fakeShell(config);
    f.shell.host.readHomeFile = async path => path === '.grok/auth.json'
      ? JSON.stringify({ account: { key: 'fixture', expires_at: '2099-01-01T00:00:00Z' } }) : null;
    let reads = 0;
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    f.shell.host.http = async request => {
      if (!request.url.includes('/v1/billing')) return { status: 404, headers: {}, body: '' };
      const used = ++reads;
      if (used === 2) await held;
      return { status: 200, headers: {}, body: JSON.stringify({ config: { creditUsagePercent: used } }) };
    };
    engine = new UsageEngine(f.shell);
    await engine.start();
    await vi.waitFor(() => expect(engine?.state.busy).toBe(false));
    const ongoing = engine.refresh(true);
    await vi.waitFor(() => expect(reads).toBe(2));
    const requested = engine.refresh(true, ['grok']);
    release();
    await Promise.all([ongoing, requested]);
    expect(engine.state.snapshot?.providers.grok?.meters[0]?.usedPct).toBe(3);
  });

  it('publishes reset settings to the live snapshot and usage export without another provider read', async () => {
    const config = base(), now = new Date('2026-10-03T12:00:00Z'), end = '2026-10-09T12:00:00.000Z';
    config.exportPath = 'usage.json';
    config.providers.find(p => p.id === 'claude')!.enabled = true;
    const f = fakeShell(config);
    f.shell.host.now = () => now;
    await f.shell.saveSnapshot({ schema: 1, generatedAt: now.toISOString(), providers: { claude: {
      id: 'claude', name: 'Claude', ok: true, stale: false, fetchedAt: now.toISOString(), error: null, money: [],
      meters: [{ id: 'weekly_all', label: 'Week', windowKind: 'weekly', usedPct: 65, resetsAt: end, windowSeconds: 604800 }],
    } } });
    engine = new UsageEngine(f.shell);
    await engine.start();
    const next = structuredClone(engine.state.config);
    next.providers.find(p => p.id === 'claude')!.settings = { resets: '1', resetWeekUntil: end };
    await engine.saveConfig(next);
    expect(f.saved()?.providers.find(p => p.id === 'claude')?.settings.resetWeekUntil).toBe(end);
    const live = engine.state.snapshot?.providers.claude;
    expect(providerResetStatus('claude', live, now)).toMatchObject({ resetsAvailable: 1, week: { kind: 'manual', endsAt: end } });
    const exported = JSON.parse(f.exported.get('usage.json')!) as Snapshot;
    expect(exported.providers.claude?.notes).toEqual(JSON.parse(JSON.stringify(live?.notes)));
  });

  it('shows an edited Claude API budget at once from the last spend, without another Console read', async () => {
    const config = base(), now = new Date('2026-11-08T12:00:00Z');
    config.exportPath = 'usage.json';
    Object.assign(config.providers.find(p => p.id === 'claude-api')!, { enabled: true, settings: { web: true } });
    const f = fakeShell(config);
    f.shell.host.now = () => now;
    let release = () => {}, held: Promise<void> | null = null;
    const read = vi.fn(async () => { await held; return { signedIn: true, accounts: [{ balanceMinor: 46055, spendMinor: 4045, spendResetsAt: '2026-12-01T00:00:00Z' }] }; });
    f.shell.host.webSession = read;
    engine = new UsageEngine(f.shell);
    await engine.start();
    await vi.waitFor(() => expect(engine?.state.snapshot?.providers['claude-api']?.money).toHaveLength(2));
    await vi.waitFor(() => expect(engine?.state.busy).toBe(false));
    const bars = () => engine!.state.snapshot!.providers['claude-api']!.meters.map(m => m.detail);
    const edit = async (monthlyBudgetUsd: string) => {
      const next = structuredClone(engine!.state.config);
      next.providers.find(p => p.id === 'claude-api')!.settings.monthlyBudgetUsd = monthlyBudgetUsd;
      await engine!.saveConfig(next);
    };
    const history = structuredClone(engine.state.history), seen: EngineKey[] = [];
    engine.onChange(k => seen.push(...k));
    expect(bars()).toEqual([]);
    await edit('50');
    expect(bars()).toEqual(['$40.45 of $50']);
    expect(seen).toContain('snapshot');
    expect((JSON.parse(f.exported.get('usage.json')!) as Snapshot).providers['claude-api']!.meters.map(m => m.detail)).toEqual(['$40.45 of $50']);
    await edit('');
    expect(bars()).toEqual([]);
    expect(read).toHaveBeenCalledTimes(1);
    expect(engine.state.history).toEqual(history);
    held = new Promise<void>(resolve => { release = resolve; });
    const ongoing = engine.refresh(true);
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    await edit('100');
    release();
    await ongoing;
    expect(bars()).toEqual(['$40.45 of $100']);
  });

  const budgetEngine = async () => {
    const config = base();
    config.alerts = { ...config.alerts, enabled: true, pctThresholds: [80], paceRatio: { session: null, weekly: null, other: null } };
    Object.assign(config.providers.find(p => p.id === 'claude-api')!, { enabled: true, settings: { web: true, monthlyBudgetUsd: '50' } });
    const f = fakeShell(config), spend = { minor: 4045 };
    let now = Date.parse('2099-11-08T12:00:00Z'), state: Record<string, unknown> = {};
    f.shell.host.now = () => new Date(now);
    f.shell.loadAlertState = async () => state;
    f.shell.saveAlertState = async s => { state = structuredClone(s); };
    f.shell.host.webSession = async () => ({ signedIn: true, accounts: [{ balanceMinor: 46055, spendMinor: spend.minor, spendResetsAt: '2099-12-01T00:00:00Z',
      promos: [{ grantedMinor: 50000, remainingMinor: 5000, grantedAt: '2099-11-01T00:00:00Z', expiresAt: '2099-12-01T00:00:00Z' }] }] });
    const api = engine = new UsageEngine(f.shell);
    await api.start();
    await vi.waitFor(() => expect(api.state.feed.alerts).toHaveLength(2));
    await vi.waitFor(() => expect(api.state.busy).toBe(false));
    const other = { kind: 'percent' as const, severity: 'warn' as const, title: 'T', body: 'B', clears: { when: 'never' as const } };
    await (api as unknown as { raise(i: unknown[]): Promise<void> }).raise([{ ...other, id: 'openai-api.monthly_budget.percent.80.none' }]);
    return {
      f, api, state: () => state,
      budgetIds: () => api.state.feed.alerts.map(a => a.id).filter(id => id.startsWith('claude-api.monthly_budget.')),
      otherIds: () => api.state.feed.alerts.map(a => a.id).filter(id => !id.startsWith('claude-api.monthly_budget.')).sort(),
      bar: () => api.state.snapshot!.providers['claude-api']!.meters.find(m => m.id === 'monthly_budget')?.detail,
      edit: async (monthlyBudgetUsd: string) => {
        const next = structuredClone(api.state.config);
        next.providers.find(p => p.id === 'claude-api')!.settings.monthlyBudgetUsd = monthlyBudgetUsd;
        await api.saveConfig(next);
      },
      change: async (edit: (c: AppConfig) => void) => {
        const next = structuredClone(api.state.config);
        edit(next);
        await api.saveConfig(next);
      },
      wait: (ms: number) => { now += ms; },
      read: async (minor: number, after = 3600000) => { spend.minor = minor; now += after; await api.refresh(true); },
    };
  };
  const others = ['claude-api.monthly_credit.percent.80.2099-12-01T00:00:00.000Z', 'openai-api.monthly_budget.percent.80.none'];

  it.each([['raised', '100', 4045, 8500], ['lowered', '45', 4045, 4050]])('clears and rearms only the Claude API budget alerts when the budget is %s', async (_, budget, same, crossed) => {
    const t = await budgetEngine(), first = t.budgetIds();
    expect(first).toHaveLength(1);
    await t.edit(budget);
    expect(t.budgetIds()).toEqual([]);
    expect(t.otherIds()).toEqual(others);
    expect(Object.keys(t.state())).toContain(others[0]);
    await t.read(same);
    expect(t.budgetIds()).toHaveLength(budget === '45' ? 1 : 0);
    await t.read(crossed);
    const second = t.budgetIds();
    expect(second).toHaveLength(1);
    expect(second).not.toEqual(first);
    await t.api.dismiss(second);
    await t.read(crossed + 10);
    expect(t.budgetIds()).toEqual([]);
    expect(t.otherIds()).toEqual(others);
  });

  it('clears the budget alert on removal and fires again after a budget returns', async () => {
    const t = await budgetEngine(), first = t.budgetIds();
    await t.edit('');
    expect(t.bar()).toBeUndefined();
    expect(t.budgetIds()).toEqual([]);
    expect(t.otherIds()).toEqual(others);
    await t.read(4045);
    expect(t.budgetIds()).toEqual([]);
    await t.edit('50');
    await t.read(4045);
    expect(t.budgetIds()).toHaveLength(1);
    expect(t.budgetIds()).not.toEqual(first);
  });

  it('drops an alert for the old budget when the edit lands while that alert is being sent', async () => {
    const t = await budgetEngine();
    await t.edit('200');
    await t.read(4045);
    let release = () => {};
    const sent = new Promise<void>(resolve => { release = resolve; }), notify = vi.fn(() => sent);
    t.f.shell.notify = notify;
    const ongoing = t.read(17000);
    await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(1));
    await t.edit('1000');
    release();
    await ongoing;
    expect(t.budgetIds()).toEqual([]);
  });

  it('stops the remaining notifications and pushes for the old budget when the edit lands during the first one', async () => {
    const t = await budgetEngine();
    await t.edit('200');
    await t.change(c => { c.alerts.pctThresholds = [50, 80]; });
    await t.read(4045);
    const keys = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
    const b64 = (b: ArrayBuffer | Uint8Array<ArrayBuffer>) => Buffer.from(b as ArrayBuffer).toString('base64url');
    (t.api as unknown as { keeper: { phonePush: unknown } }).keeper.phonePush = { endpoint: 'https://fcm.googleapis.com/fcm/send/x',
      keys: { p256dh: b64(await crypto.subtle.exportKey('raw', keys.publicKey)), auth: b64(crypto.getRandomValues(new Uint8Array(16))) } };
    let release = () => {};
    const sent = new Promise<void>(resolve => { release = resolve; }), notify = vi.fn(() => sent), push = vi.fn(async () => 201);
    t.f.shell.notify = notify;
    t.f.shell.sendWebPush = push;
    const feeds: string[][] = [];
    t.api.onChange(k => { if (k.includes('feed')) feeds.push(t.budgetIds()); });
    const ongoing = t.read(17000);
    await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(1));
    await t.edit('1000');
    expect(t.budgetIds()).toEqual([]);
    release();
    await ongoing;
    expect(notify).toHaveBeenCalledTimes(1);
    expect(push).not.toHaveBeenCalled();
    expect(feeds.flat()).toEqual([]);
    expect(t.budgetIds()).toEqual([]);
    expect(t.otherIds()).toEqual(others);
    await t.read(60000);
    expect(t.budgetIds()).toHaveLength(1);
    expect(notify).toHaveBeenCalledTimes(2);
    expect(push).toHaveBeenCalledTimes(1);
  });

  it.each([['an hour', 3600000], ['a minute', 60000]])('keeps quiet about a stable budget reading when alerts are turned on, with readings %s apart', async (_, gap) => {
    const t = await budgetEngine();
    await t.change(c => { c.alerts.enabled = false; });
    await t.edit('45');
    for (let i = 0; i < 3; i++) await t.read(4045, gap);
    await t.change(c => { c.alerts.enabled = true; });
    await t.read(4045, gap);
    expect(t.budgetIds()).toEqual([]);
    await t.change(c => { c.alerts.pctThresholds = [80, 95]; });
    await t.read(4400, gap);
    expect(t.budgetIds()).toEqual([expect.stringContaining('.percent.95.')]);
  });

  it.each([['an hour', 3600000], ['a minute', 60000]])('fires a threshold added after a budget edit only when a reading crosses it, with readings %s apart', async (_, gap) => {
    const t = await budgetEngine();
    await t.edit('45');
    await t.read(4045, gap);
    await t.api.dismiss(t.budgetIds());
    await t.change(c => { c.alerts.pctThresholds = [80, 85, 95]; });
    await t.read(4045, gap);
    expect(t.budgetIds()).toEqual([]);
    await t.read(4400, gap);
    expect(t.budgetIds()).toEqual([expect.stringContaining('.percent.95.')]);
  });

  it('ignores an old percentage that history folding would carry past the budget edit', async () => {
    const t = await budgetEngine();
    // A provider that is off is missing from the reading, which is when folding keeps its value from the replaced row.
    const enable = (on: boolean) => t.change(c => { c.providers.find(p => p.id === 'claude-api')!.enabled = on; });
    await t.read(4045, 60000);
    await enable(false);
    await t.edit('45');
    await t.read(4045, 180000);
    t.wait(120000);
    await enable(true);
    await vi.waitFor(() => expect(t.bar()).toBe('$40.45 of $45'));
    await vi.waitFor(() => expect(t.api.state.busy).toBe(false));
    expect(t.budgetIds()).toHaveLength(1);
  });

  it('keeps alerts and readings on the saved budget when a refresh follows a failed save', async () => {
    const t = await budgetEngine(), save = t.f.shell.saveConfig, first = t.budgetIds();
    t.f.shell.saveConfig = async () => { throw new Error('disk full'); };
    await expect(t.edit('100')).rejects.toThrow('disk full');
    await t.read(4045);
    expect(t.bar()).toBe('$40.45 of $50');
    expect(t.budgetIds()).toEqual(first);
    expect(t.state()['claude-api.monthly_budget.budget']).toBe(50);
    t.f.shell.saveConfig = save;
    await t.edit('100');
    expect(t.bar()).toBe('$40.45 of $100');
    expect(t.budgetIds()).toEqual([]);
    await t.read(8500);
    expect(t.budgetIds()).toHaveLength(1);
  });

  it('shows the saved budget when a retry follows a failed save', async () => {
    const t = await budgetEngine(), save = t.f.shell.saveConfig;
    t.f.shell.saveConfig = async () => { throw new Error('disk full'); };
    await expect(t.edit('100')).rejects.toThrow('disk full');
    expect(t.bar()).toBe('$40.45 of $50');
    expect(t.budgetIds()).toHaveLength(1);
    t.f.shell.saveConfig = save;
    await t.edit('100');
    expect(t.f.saved()?.providers.find(p => p.id === 'claude-api')?.settings.monthlyBudgetUsd).toBe('100');
    expect(t.bar()).toBe('$40.45 of $100');
    expect(t.budgetIds()).toEqual([]);
  });

  it('keeps Cogitator discoveries as offers even if an older configuration requests automatic imports', async () => {
    const config = base();
    config.providers.find(provider => provider.id === 'cogitator')!.enabled = true;
    config.policy = emptyPolicy();
    config.policy.providers.cogitator = { ...newProvider(), listMode: 'auto' };
    const f = fakeShell(config);
    f.secrets.set('cogitator.manageKey', 'test-manage');
    f.shell.host.http = async () => ({ status: 200, headers: {}, body: JSON.stringify({ self: { name: 'alpha', ledger: { models: [{ id: 'laya' }] } } }) });
    engine = new UsageEngine(f.shell);
    await engine.start();
    await engine.listModels('cogitator');
    expect(engine.state.catalog.cogitator?.models.map(model => model.id)).toEqual(['laya']);
    expect(engine.state.config.policy?.providers.cogitator?.models).toEqual({});
  });

  it('checks updates using the configured channel', async () => {
    const f = fakeShell(base());
    f.shell.checkUpdate = vi.fn(async () => null);
    engine = new UsageEngine(f.shell);
    await engine.start();
    engine.state.update.available = { version: '1.17.0-edge.4' };
    engine.state.update.status = 'available';
    await engine.saveConfig({ ...engine.state.config, updateChannel: 'early' });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(f.shell.checkUpdate).toHaveBeenCalledWith('early');
    expect(engine.state.update.available).toBeNull();
  });

  it('tests a provider key with the engine host and reports only whether it worked', async () => {
    const config = base();
    config.providers.find(provider => provider.id === 'claude-api')!.enabled = true;
    const f = fakeShell(config);
    f.secrets.set('claude-api.apiKey', 'fixture-key');
    let status = 200;
    f.shell.host.http = async () => ({ status, headers: {}, body: '{"data":[]}' });
    engine = new UsageEngine(f.shell);
    await engine.start();
    expect(await engine.testProviderKey('claude-api')).toBe(true);
    status = 401;
    expect(await engine.testProviderKey('claude-api')).toBe(false);
    expect(await engine.testProviderKey('no-such-provider')).toBe(false);
  });

  it('waits on first run until setup finishes, then saves and refreshes', async () => {
    const f = fakeShell(null);
    engine = new UsageEngine(f.shell);
    await engine.start();
    expect(engine.state.firstRun).toBe(true);
    expect(engine.state.snapshot).toBeNull();
    const c = structuredClone(engine.state.config);
    c.exportPath = '.augur/usage.json';
    await engine.finishSetup(c);
    expect(engine.state.firstRun).toBe(false);
    expect(f.saved()?.exportPath).toBe('.augur/usage.json');
    expect(engine.state.snapshot).not.toBeNull();
    expect(JSON.parse(f.exported.get('.augur/usage.json')!).summary).toBeTypeOf('string');
    expect(f.exported.has('.augur/policy.json')).toBe(true);
  });

  it('keeps both rule edits when two views save from older copies', async () => {
    const f = fakeShell(base());
    engine = new UsageEngine(f.shell);
    await engine.start();
    const a = structuredClone(engine.state.config), b = structuredClone(engine.state.config);
    setField(a.policy!, fieldPath('codex', null, 'dataTier'), 'internal', 'desktop', new Date(Date.now() + 1000));
    setField(b.policy!, fieldPath('grok', null, 'dataTier'), 'public', 'desktop', new Date(Date.now() + 2000));
    b.layout.theme = 'dark';
    await engine.saveConfig(a);
    await engine.saveConfig(b);
    const policy = engine.state.config.policy!;
    expect(policy.providers.codex?.defaults.dataTier).toBe('internal');
    expect(policy.providers.grok?.defaults.dataTier).toBe('public');
    expect(engine.state.config.layout.theme).toBe('dark');
  });

  it('stores a provider key, turns the provider on and lists the key by name only', async () => {
    const f = fakeShell(base());
    engine = new UsageEngine(f.shell);
    await engine.start();
    const seen: EngineKey[] = [];
    engine.onChange((k) => seen.push(...k));
    const p = engine.state.config.providers.find((x) => x.id === 'openrouter')!;
    expect(p.enabled).toBe(false);
    await engine.setProviderKey('openrouter', 'apiKey', ' sk-test ');
    expect(f.secrets.get('openrouter.apiKey')).toBe('sk-test');
    expect(engine.state.config.providers.find((x) => x.id === 'openrouter')!.enabled).toBe(true);
    expect(engine.state.secrets).toContain('openrouter.apiKey');
    expect(seen).toContain('secrets');
    await engine.deleteSecret('openrouter.apiKey');
    expect(engine.state.secrets).not.toContain('openrouter.apiKey');
  });

  it('writes the usage file to its new place when the path changes', async () => {
    const f = fakeShell(base());
    engine = new UsageEngine(f.shell);
    await engine.start();
    await engine.refresh(true);
    const c = structuredClone(engine.state.config);
    c.exportPath = 'elsewhere/usage.json';
    await engine.saveConfig(c);
    expect(f.exported.has('elsewhere/usage.json')).toBe(true);
    expect(f.exported.has('elsewhere/policy.json')).toBe(true);
  });

  it('dismisses alerts and tells the views the feed changed', async () => {
    const c = base();
    c.alerts.enabled = true;
    const f = fakeShell(c);
    engine = new UsageEngine(f.shell);
    await engine.start();
    await (engine as unknown as { raise(i: unknown[]): Promise<void> }).raise([{ id: 'x', kind: 'percent', severity: 'warn', title: 'T', body: 'B', clears: { when: 'never' } }]);
    expect(engine.state.feed.alerts.map((a) => a.id)).toContain('x');
    const seen: EngineKey[] = [];
    engine.onChange((k) => seen.push(...k));
    await callEngine(engine, 'dismiss', [['x']]);
    expect(engine.state.feed.alerts.map((a) => a.id)).not.toContain('x');
    expect(seen).toContain('feed');
  });

  it('raises a premium notice once, keeps it dismissed while it applies, and clears it when it stops', async () => {
    const c = base();
    c.alerts.enabled = true;
    const f = fakeShell(c);
    engine = new UsageEngine(f.shell);
    await engine.start();
    const notice = { key: 'await.b1', title: 'A premium task waits', body: 'Approve it.' };
    const ids = () => engine!.state.feed.alerts.filter((a) => a.kind === 'backlog').map((a) => a.id);
    await engine.setPremiumNotices([notice]);
    expect(ids()).toEqual(['backlog.await.b1']);
    await callEngine(engine, 'dismiss', [['backlog.await.b1']]);
    await engine.setPremiumNotices([notice]);
    expect(ids()).toEqual([]);
    await engine.setPremiumNotices([]);
    await engine.setPremiumNotices([notice]);
    expect(ids()).toEqual(['backlog.await.b1']);
    await engine.setPremiumNotices([]);
    expect(ids()).toEqual([]);
  });

  it('stores a proposed rule on an unreviewed model and leaves a route reading off', async () => {
    const f = fakeShell(base());
    engine = new UsageEngine(f.shell);
    await engine.start();
    const def = { id: 'acme2', name: 'Acme Two', auth: { type: 'bearer' as const }, requests: { balance: { url: 'https://api.acme2.example/balance' } }, money: [{ id: 'balance', label: 'Balance', amount: 'balance:$.balance' }] };
    const rule = { dataTier: 'internal', pause: { until: '2099-01-01T00:00:00Z' }, notes: 'no' } as ProposedRule;
    await engine.addProvider({ provider: 'acme2', name: 'Acme Two', custom: def, usageOff: true, models: [{ label: 'acme2/m', id: 'm', rule }] });
    expect(engine.state.config.providers.find(p => p.id === 'acme2')?.enabled).toBe(false);
    const model = engine.state.config.policy?.providers.acme2?.models['acme2/m'];
    expect(model?.status).toBe('unreviewed');
    expect(model?.rule.dataTier).toBe('internal');
    expect(model?.rule.pause).toBeUndefined();
    expect(model?.rule.notes).toBeUndefined();
  });

  it('refuses a command that is not on the list', async () => {
    const f = fakeShell(base());
    engine = new UsageEngine(f.shell);
    await expect(callEngine(engine, 'start', [])).rejects.toThrow(/Unknown engine command/);
  });
});

describe('unpairing', () => {
  it('deletes the pairing secrets and the push key, and stops pushing to the phone', async () => {
    const c = base();
    c.sync = { relay: 'https://relay.example', channel: 'a'.repeat(64), pwaUrl: 'https://augur.example.com/' };
    const f = fakeShell(c);
    for (const n of ['sync.key', 'sync.writeSecret', 'push.vapid']) f.secrets.set(n, 'x');
    engine = new UsageEngine(f.shell);
    await engine.start();
    await engine.unpair();
    expect([...f.secrets.keys()]).toEqual([]);
    expect(f.saved()?.sync?.channel).toBe('');
  });
});

const reading = (usedPct: number, hour: number, credits = 2): Snapshot => {
  const fetchedAt = new Date(Date.UTC(2026, 9, 3, hour)).toISOString();
  return { schema: 1, generatedAt: fetchedAt, providers: {
    ledger: { id: 'ledger', name: 'Ledger', ok: true, stale: false, fetchedAt, error: null, money: [], notes: { resets_available: credits },
      meters: [{ id: 'weekly', label: 'Weekly', usedPct, windowKind: 'weekly', windowSeconds: 604800 }] },
  } };
};
const record = (api: UsageEngine, snapshot: Snapshot) => {
  (api as unknown as { recordResets(snapshot: Snapshot): void }).recordResets(snapshot);
  api.state.snapshot = snapshot;
};

describe('the reset ledger in the usage engine', () => {
  it('retries a failed batch with the next refresh in order, without repeating a successful batch', async () => {
    const f = fakeShell(null), persisted: ResetEvent[] = [];
    const append = vi.fn(async (events: ResetEvent[]) => { persisted.push(...events); });
    append.mockRejectedValueOnce(new Error('write failed'));
    f.shell.appendResets = append;
    let hour = 23, used = 40;
    f.shell.host.now = () => new Date(Date.UTC(2026, 9, 3, hour));
    f.shell.host.http = async () => ({ status: 200, headers: {}, body: JSON.stringify({ used }) });
    engine = new UsageEngine(f.shell);
    await engine.start();
    const config = base();
    config.custom = [{ id: 'ledger', name: 'Ledger', auth: { type: 'none' }, requests: { usage: { url: 'https://usage.example/reading' } },
      meters: [{ id: 'weekly', label: 'Weekly', usedPct: 'usage:$.used', windowKind: 'weekly', windowSeconds: 604800 }] }];
    config.providers.push({ id: 'ledger', enabled: true, settings: {} });
    engine.state.config = config;
    engine.state.snapshot = reading(83, 22);
    await engine.refresh(true);
    expect(persisted).toEqual([]);
    hour = 24; used = 0;
    await engine.refresh(true);
    expect(append.mock.calls.map(([events]) => events.length)).toEqual([1, 2]);
    expect(persisted.map(event => event.usedBefore)).toEqual([83, 40]);
    expect(new Set(persisted.map(event => event.id)).size).toBe(2);
    await engine.refresh(true);
    await engine.flush();
    expect(append).toHaveBeenCalledTimes(2);
  });

  it.each(['reset', 'credits'] as const)('does not repeat a loaded %s when the saved snapshot is behind the ledger', async kind => {
    const f = fakeShell(null), before = reading(83, 22), after = reading(kind === 'reset' ? 0 : 83, 23, 1);
    const prior = detectResets(before, after)[0]!;
    if (kind === 'credits') { prior.meter = 'secondary'; prior.id = `${prior.provider}.${prior.meter}.${prior.at}`; }
    f.shell.loadSnapshot = async () => before;
    f.shell.loadResets = async () => [prior];
    f.shell.appendResets = vi.fn(async () => undefined);
    engine = new UsageEngine(f.shell);
    await engine.start();
    record(engine, reading(kind === 'reset' ? 0 : 83, 24, 1));
    await engine.flush();
    expect(engine.state.resets).toEqual([prior]);
    expect(f.shell.appendResets).not.toHaveBeenCalled();
  });

  it('drops the oldest pending events at the queue limit and logs the loss', async () => {
    const f = fakeShell(null), logs: string[] = [], persisted: ResetEvent[] = [];
    f.shell.host.log = message => { logs.push(message); };
    f.shell.appendResets = async events => { persisted.push(...events); };
    engine = new UsageEngine(f.shell);
    await engine.start();
    for (let i = 0; i < 1002; i++) {
      engine.state.snapshot = reading(83, i * 2);
      record(engine, reading(0, i * 2 + 1));
    }
    await engine.flush();
    expect(persisted).toHaveLength(1000);
    expect(persisted[0]!.at).toBe(reading(0, 5).generatedAt);
    expect(persisted.at(-1)!.at).toBe(reading(0, 2003).generatedAt);
    expect(logs).toEqual(Array(2).fill('Reset ledger retry queue exceeded 1000 events; the oldest events were dropped.'));
  }, 30000);

  it('waits for an active append before flushing the queued batch', async () => {
    const f = fakeShell(null), persisted: ResetEvent[] = [];
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    f.shell.appendResets = vi.fn(async events => { await blocked; persisted.push(...events); });
    engine = new UsageEngine(f.shell);
    await engine.start();
    engine.state.snapshot = reading(83, 22);
    record(engine, reading(40, 23));
    await Promise.resolve();
    record(engine, reading(0, 24));
    let flushed = false;
    const flush = engine.flush().then(() => { flushed = true; });
    await Promise.resolve();
    expect(flushed).toBe(false);
    expect(f.shell.appendResets).toHaveBeenCalledTimes(1);
    release();
    await flush;
    expect(persisted.map(event => event.usedBefore)).toEqual([83, 40]);
  });

  it('makes one flush retry after an append rejects and resolves even if the retry rejects', async () => {
    const f = fakeShell(null);
    f.shell.appendResets = vi.fn(async () => { throw new Error('write failed'); });
    engine = new UsageEngine(f.shell);
    await engine.start();
    engine.state.snapshot = reading(83, 22);
    record(engine, reading(0, 23));
    await expect(engine.flush()).resolves.toBeUndefined();
    expect(f.shell.appendResets).toHaveBeenCalledTimes(2);
    expect(engine.state.resets).toHaveLength(1);
  });

  it('bounds a flush of an append that never settles to 3 seconds', async () => {
    vi.useFakeTimers();
    const f = fakeShell(null);
    f.shell.appendResets = () => new Promise(() => undefined);
    engine = new UsageEngine(f.shell);
    await engine.start();
    engine.state.snapshot = reading(83, 22);
    record(engine, reading(0, 23));
    let flushed = false;
    const flush = engine.flush().then(() => { flushed = true; });
    await vi.advanceTimersByTimeAsync(2999);
    expect(flushed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(flush).resolves.toBeUndefined();
  });

  it('starts after 5 seconds when the ledger read never settles and still appends new events', async () => {
    vi.useFakeTimers();
    const f = fakeShell(null), logs: string[] = [];
    f.shell.loadResets = () => new Promise(() => undefined);
    f.shell.host.log = message => { logs.push(message); };
    f.shell.appendResets = vi.fn(async () => undefined);
    engine = new UsageEngine(f.shell);
    let started = false;
    const start = engine.start().then(() => { started = true; });
    await vi.advanceTimersByTimeAsync(4999);
    expect(started).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await start;
    expect(engine.state.resets).toEqual([]);
    engine.state.snapshot = reading(83, 22);
    record(engine, reading(0, 23));
    await engine.flush();
    expect(f.shell.appendResets).toHaveBeenCalledWith(engine.state.resets);
    await vi.advanceTimersByTimeAsync(5000);
    expect(logs).toEqual(['Reset ledger read timed out after 5 seconds; startup will continue.']);
  });

  it('merges a late ledger read by id with events recorded after the timeout', async () => {
    vi.useFakeTimers();
    const f = fakeShell(null);
    let release!: (events: ResetEvent[]) => void;
    f.shell.loadResets = () => new Promise(resolve => { release = resolve; });
    engine = new UsageEngine(f.shell);
    const start = engine.start();
    await vi.advanceTimersByTimeAsync(5000);
    await start;
    engine.state.snapshot = reading(83, 22);
    record(engine, reading(0, 23));
    await engine.flush();
    const fresh = engine.state.resets[0]!, older = detectResets(reading(83, 20), reading(0, 21))[0]!;
    const changed: EngineKey[] = [];
    engine.onChange(keys => changed.push(...keys));
    release([older, fresh]);
    await Promise.resolve();
    expect(engine.state.resets).toEqual([older, fresh]);
    expect(changed).toContain('resets');
  });

  it('loads prior events, records a fresh reset, exports its note, and does not wait for an append', async () => {
    const f = fakeShell(null);
    let at = new Date('2026-10-03T22:00:00.000Z'), used = 83;
    const appended: import('../src/index.js').ResetEvent[] = [];
    f.shell.host.now = () => at;
    f.shell.host.http = async () => ({ status: 200, headers: {}, body: JSON.stringify({ used }) });
    f.shell.appendResets = events => { appended.push(...events); return new Promise(() => undefined); };
    engine = new UsageEngine(f.shell);
    await engine.start();
    const config = base();
    config.exportPath = '.augur/usage.json';
    config.custom = [{ id: 'ledger', name: 'Ledger', auth: { type: 'none' }, requests: { usage: { url: 'https://usage.example/reading' } },
      meters: [{ id: 'weekly', label: 'Weekly', usedPct: 'usage:$.used', windowKind: 'weekly', windowSeconds: 604800 }] }];
    config.providers.push({ id: 'ledger', enabled: true, settings: {} });
    engine.state.config = config;
    await engine.refresh(true);
    expect(appended).toEqual([]);
    at = new Date('2026-10-03T23:00:00.000Z');
    used = 0;
    await engine.refresh(true);
    expect(appended).toHaveLength(1);
    expect(engine.state.resets).toEqual(appended);
    const pattern = { count: 1, early: 1, atLimit: 0, medianGapHours: null, lastAt: at.toISOString(), sample: 'small' };
    expect(engine.state.snapshot?.providers.ledger?.notes?.reset_pattern).toEqual(pattern);
    expect(JSON.parse(f.exported.get('.augur/usage.json')!).providers.ledger.notes.reset_pattern).toEqual(pattern);
    await engine.refresh();
    expect(appended).toHaveLength(1);
    engine.stop();
    f.shell.loadResets = async () => appended;
    engine = new UsageEngine(f.shell);
    await engine.start();
    expect(engine.state.resets).toEqual(appended);
  });

  it('logs ledger load and append failures and completes refreshes', async () => {
    const f = fakeShell(null), logs: string[] = [];
    f.shell.host.log = message => { logs.push(message); };
    f.shell.loadResets = async () => { throw new Error('read failed'); };
    f.shell.appendResets = async () => { throw new Error('write failed'); };
    engine = new UsageEngine(f.shell);
    await engine.start();
    expect(engine.state.resets).toEqual([]);
    expect(logs).toHaveLength(1);
    const make = (usedPct: number, fetchedAt: string): Snapshot => ({ schema: 1, generatedAt: fetchedAt, providers: {
      ledger: { id: 'ledger', name: 'Ledger', ok: true, stale: false, fetchedAt, error: null, money: [],
        meters: [{ id: 'weekly', label: 'Weekly', usedPct, windowKind: 'weekly', windowSeconds: 604800 }] },
    } });
    engine.state.snapshot = make(83, '2026-10-03T22:00:00.000Z');
    const after = make(0, '2026-10-03T23:00:00.000Z');
    (engine as unknown as { recordResets(snapshot: Snapshot): void }).recordResets(after);
    await Promise.resolve();
    await Promise.resolve();
    expect(logs).toHaveLength(2);
    expect(engine.state.resets).toHaveLength(1);
    await engine.refresh(true);
    expect(engine.state.busy).toBe(false);
  });
});

describe('phone pairing settings', () => {
  it('preserves saved addresses and the pairing when one address was omitted', () => {
    const relay = 'https://relay.example', pwaUrl = 'https://phone.example/app/', channel = 'a'.repeat(64);
    expect(migrateConfig({ sync: { relay, pwaUrl, channel, shareKeys: true } }).sync).toMatchObject({ relay, pwaUrl, channel, shareKeys: true });
    expect(migrateConfig({ sync: { pwaUrl, channel } }).sync).toMatchObject({ relay: '', pwaUrl, channel });
  });

  it('keeps the saved pairing when a replacement address is invalid', async () => {
    const config = base();
    config.sync = { relay: 'https://relay.example', pwaUrl: 'not a URL', channel: 'a'.repeat(64) };
    const f = fakeShell(config);
    const key = 'A'.repeat(43);
    f.secrets.set('sync.key', key);
    engine = new UsageEngine(f.shell);
    await engine.start();
    expect(await engine.pair()).toBe('');
    expect(await engine.pairUrl()).toBeNull();
    expect(f.secrets.get('sync.key')).toBe(key);
    expect(f.saved()?.sync?.channel).toBe(config.sync.channel);
  });

  it('leaves pairing unavailable and throws nothing', async () => {
    const f = fakeShell(base());
    const urls: string[] = [];
    f.shell.host.http = async (req) => { urls.push(req.url); return { status: 404, headers: {}, body: '' }; };
    engine = new UsageEngine(f.shell);
    await expect(engine.start()).resolves.toBeUndefined();
    await expect(engine.pair()).resolves.toBe('');
    expect(await engine.pairUrl()).toBeNull();
    expect(f.saved()?.sync?.channel ?? '').toBe('');
    expect(urls.filter((url) => !url.trim())).toEqual([]);
  });
});
