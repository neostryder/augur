// augurd: the local dispatch service. Jobs run in their own runner processes, so stopping or restarting this process never stops a job.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { LayaBackend, ServerPool, ShadowBackend, createBackend, DEFAULT_SERVERS } from '@augur/decision';
import type { DecisionBackend } from '@augur/decision';
import { ACTIVITIES, UsageEngine, claudeApi, registerBalanceSave } from '@augur/core';
import { createKeyStore, GATEWAY_IDENTITY_SECRET, setGatewayIdentitySecret } from './keystore.js';
import type { KeyStore } from './keystore.js';
import { CogitatorShare, withSharePolicy } from './share.js';
import { appDirs } from './paths.js';
import { LocalJobSummarizer } from './job-summary.js';
import { JobPoller } from './job-poller.js';
import { DesktopAlertSink, LedgerDelivery, OutboxAlertSink, WebhookAlertSink } from './ledger-delivery.js';
import { ProviderAuthAlerts } from './provider-auth-alerts.js';
import { setConfigValue } from './config-edit.js';
import { upgradeBalance, resolveBalance } from '@augur/dispatch-protocol';
import { parseRates } from './accounting.js';
import { enabledAdapters, loadLocalAdapters } from './adapters/index.js';
import { loadConfig } from './config.js';
import { refreshAliasFiles } from './alias-files.js';
import type { AliasSmoke } from './alias-files.js';
import { openRouterEndpoints, providerListings } from './alias-listings.js';
import { DecisionLog } from './decisions.js';
import { createEngineShell } from './engine-shell.js';
import type { NodeEngineShell } from './engine-shell.js';
import { usageLedger } from './usage-ledger.js';
import { routeFile } from './home-files.js';
import { AskDesk } from './ask.js';
import { IpcServer, ensureToken, webToken } from './ipc.js';
import { BrowserBridge } from './browser-bridge.js';
import { webCertNames } from './web-cert.js';
import { MAX_BODY, WebServer, gatewayTlsAuto, webDir } from './web.js';
import { Gateway, gatewayAdminModels } from './gateway.js';
import { GatewayStore } from './gateway-store.js';
import { ChatService, type Caller } from './chat/service.js';
import { UserStore } from './chat/users.js';
import { writeDailyReport, writeLabels } from './balance-files.js';
import { augurHome, dataDir, pipeName } from './paths.js';
import { policySource, routeSource, usageSource, withClaudeSubscriptionRoutes, withCurrentLabels } from './sources.js';
import { Store } from './store.js';
import { Supervisor } from './supervisor.js';
import { CancelRequests } from './cancel-requests.js';
import { JobsLiveWriter } from './jobs-live.js';
import { SessionTitles, codexSessionIndex, desktopSessionsRoot } from './session-titles.js';
import { ViewHub } from './views.js';
import { loadLocalSignIn } from './local-signin.js';
import { loadBrowserSiteActions } from './browser-site-actions.js';
import type { PolicyFile } from '@augur/core';
import type { GatewayKeyCreated, JobRequest, RouteConfig } from '@augur/dispatch-protocol';
import type { SubmitResult } from './supervisor.js';

const TEXT_SMOKE_ACTIVITIES = new Set(['write_code', 'review_code', 'research', 'reason_critique', 'draft_prose', 'summarize_extract', 'long_context', 'bulk_tagging', 'typed_decisions', 'moderate', 'translate', 'reverse_engineering']);

export function singleFlight(run: (label?: string) => Promise<unknown>): (label?: string) => Promise<unknown> {
  let active = false;
  return async (label?: string) => {
    if (active) return { error: 'An alias refresh is already running.' };
    active = true;
    try { return await run(label); } finally { active = false; }
  };
}

registerBalanceSave(upgradeBalance);

/** The backend behind `augur pick --task`, from the service settings. With a shadow set, its answers are compared and logged, never used. */
export function buildDecision(config: ReturnType<typeof loadConfig>, dir: string, env: NodeJS.ProcessEnv = process.env): { primary: DecisionBackend; local?: DecisionBackend } | undefined {
  const d = config.decision;
  if (d.backend === 'none') return undefined;
  const primary0 = createBackend(d.backend, d, env);
  const local = primary0.local ? primary0 : new LayaBackend(new ServerPool(d.servers?.length ? d.servers : DEFAULT_SERVERS));
  const other = d.shadow && d.shadow !== d.backend ? createBackend(d.shadow, d, env) : null;
  const primary = other && other.id !== 'none'
    ? new ShadowBackend(primary0, other, c => { try { appendFileSync(join(dir, 'decision-shadow.jsonl'), JSON.stringify(c) + '\n'); } catch { /* the comparison log is best effort */ } })
    : primary0;
  return { primary, local };
}

export interface ServiceOptions { dir?: string; home?: string; pipe?: string; routesPath?: string; engine?: boolean; scheduleAliasRefresh?: boolean; shareKeys?: KeyStore; gatewayKeys?: KeyStore; gatewayCaller?: Caller }

export function createAliasSmoke(deps: {
  home: string; routes: () => Record<string, RouteConfig> | null; policy: () => PolicyFile | null;
  submit: (request: JobRequest, route: RouteConfig) => SubmitResult; getJob: (id: string) => { state: string; reason?: string | null } | null;
}): AliasSmoke {
  return async (_provider, label, modelId) => {
    const routeRows = deps.routes() ?? {}, routeName = Object.keys(routeRows).find(name => routeRows[name]?.model === label);
    if (!routeName) return { status: 'untested', reason: 'no dispatch route' };
    const current = routeRows[routeName]!;
    if (current.adapter !== 'openai-api' && current.adapter !== 'anthropic-api') return { status: 'untested', reason: 'route cannot guarantee a no-tools run' };
    const saved = deps.policy(), owner = Object.entries(saved?.providers ?? {}).find(([, provider]) => provider.models[label]), model = owner?.[1].models[label];
    if (!model) return { status: 'untested', reason: 'model rule unavailable' };
    const activity = Object.keys(model.activities).find(name => ACTIVITIES.includes(name as typeof ACTIVITIES[number]) && TEXT_SMOKE_ACTIVITIES.has(name));
    if (!activity) return { status: 'untested', reason: `no text-prompt activity is permitted by the rule for ${label}` };
    const route = { ...current, options: { ...current.options, model: modelId } };
    // The service's own smoke job has no agent pick. IPC and MCP callers cannot set this bypass.
    const submit = deps.submit({ route: routeName, activity: activity as typeof ACTIVITIES[number], dataTier: 'public', tools: 'none', output: 'text_only', cwd: deps.home,
      prompt: { text: 'Reply with OK.' }, caller: { kind: 'other', label: 'alias refresh' }, noCharter: true, failover: false, allow: ['unpicked'] }, route);
    if ('rejected' in submit) return { status: 'untested', reason: submit.rejected.reason };
    const deadline = Date.now() + 120000;
    while (Date.now() < deadline) {
      const job = deps.getJob(submit.id);
      if (job && ['completed', 'failed', 'cancelled', 'lost', 'artifact_validation_failed'].includes(job.state)) {
        return job.state === 'completed' ? { status: 'succeeded' } : { status: 'failed', reason: job.reason ?? `smoke job ${job.state}` };
      }
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    return { status: 'failed', reason: 'smoke job timed out' };
  };
}

/** Starts the usage engine and hands it to the control endpoint. A failure is logged and leaves the dispatch side running. */
async function startEngine(server: IpcServer, log: (msg: string) => void, shell: NodeEngineShell, views: ViewHub): Promise<UsageEngine | null> {
  try {
    const api = new UsageEngine(shell);
    await api.start();
    server.attachEngine({ api, views });
    log('usage engine started');
    return api;
  } catch (e) { log(`usage engine did not start: ${(e as Error).message}`); return null; }
}

export async function startService(opts: ServiceOptions = {}) {
  const startedAt = Date.now();
  const dir = opts.dir ?? dataDir(), home = opts.home ?? augurHome();
  mkdirSync(dir, { recursive: true });
  const log = (msg: string) => { try { appendFileSync(join(dir, 'service.log'), `${new Date().toISOString()} ${msg}\n`); } catch { /* logging is best effort */ } };
  const config = loadConfig(dir), store = new Store(dir), token = ensureToken(dir), agentToken = ensureToken(dir, 'agent-token');
  const policy = policySource(join(home, 'policy.json')), usage = usageSource(join(home, 'usage.json'));
  const routesPath = opts.routesPath ?? process.env.AUGURD_ROUTES ?? join(home, 'dispatch', 'routes.json');
  const routes = routeSource(routesPath), registry = routeFile(routesPath);
  const share = new CogitatorShare(registry, opts.shareKeys ?? createKeyStore({ dir: appDirs().config, nativeOnly: true }));
  const syncShare = async (keyName?: string) => {
    try {
      const changes = await share.sync(keyName);
      if (changes?.removed.length) log('Cogitator share removed routes: ' + changes.removed.join(', '));
      for (const { source, route } of changes?.droppedFallbacks ?? []) log(`Cleared fallback for ${source}: ${route} is no longer a route.`);
    } catch { log('Cogitator share sync failed. Run augur share sync for details.'); }
  };
  await syncShare();
  const routesNow = () => {
    const rules = policy.read();
    const explicit = withCurrentLabels(routes.read(), rules);
    if (!config.adapters.includes('claude-exec') || (explicit === null && existsSync(routesPath))) return explicit;
    return withClaudeSubscriptionRoutes(explicit, rules);
  };
  const policyNow = () => withSharePolicy(policy.read(), routes.read());
  const local = await loadLocalAdapters();
  if (local.error) log(`local adapters were not loaded: ${local.error}`);
  const signIns = await loadLocalSignIn(home);
  if (signIns.added.length) log(`local sign-in flows loaded: ${signIns.added.join(', ')}`);
  if (signIns.error) log(`local sign-in flows had a problem: ${signIns.error}`);
  const decision = buildDecision(config, dir), decisions = new DecisionLog(dir, config.learn);
  const ratesPath = join(home, 'dispatch', 'rates.json'), rates = () => parseRates(existsSync(ratesPath) ? readFileSync(ratesPath, 'utf8') : null);
  // With the engine here, the app's mode switch decides whether jobs run; without it, a running service runs them.
  let engine: UsageEngine | null = null;
  const jobsOff = () => engine && engine.state.config.dispatch?.runJobs !== true ? 'Augur is set to usage only, so it does not run jobs. Choose Also run jobs in its settings to turn them on.' : null;
  const ledgerKeys = createKeyStore({ dir: appDirs().config });
  const cogitatorKey = () => engine ? ledgerKeys.get('cogitator.manageKey') : Promise.resolve(null);
  const browserTitles = new SessionTitles(desktopSessionsRoot(), Date.now, undefined, codexSessionIndex());
  const browserActions = await loadBrowserSiteActions(home).catch(() => {
    log('Could not load browser actions from local-browser-actions.mjs');
    return [];
  });
  const browser = new BrowserBridge(token, id => store.get(id), id => browserTitles.lookup(id), id => store.browserProject(id), browserActions);
  const supervisor = new Supervisor({ summarizer: new LocalJobSummarizer('http://127.0.0.1:8470', fetch, cogitatorKey), rates, store, config, dir, home, adapters: enabledAdapters(config.adapters, local.adapters), ...(decision ? { decision } : {}), decisions, browser, browserPipe: opts.pipe ?? pipeName(dir),
    routes: routesNow, policy: policyNow, usage: () => usage.read(), jobsOff, syncShare });
  const smokeAlias = createAliasSmoke({ home, routes: routesNow, policy: () => policy.read(), submit: (request, route) => supervisor.submit(request, route), getJob: id => store.get(id) });
  const views = new ViewHub();
  const shell = createEngineShell({ views, log, jobUsage: async since => [...usageLedger(store.list({ since, limit: 2147483647 }), routesNow(), policyNow(), rates(), dir), ...gatewayStore?.usage(since) ?? []] });
  const listings = { ...providerListings, 'claude-api': async () => (await claudeApi.listModels?.(shell.host, {})) ?? [] };
  const runAliasRefresh = singleFlight(async (label?: string) => refreshAliasFiles(home, listings, label, new Date(), smokeAlias, (provider, modelId) => provider === 'openrouter' ? openRouterEndpoints(modelId) : Promise.resolve(null)));
  const server = new IpcServer(supervisor, store, token, routesNow, rates, registry, agentToken, runAliasRefresh, input => share.command(input), browser);
  const asks = new AskDesk({ command: () => config.askCommand, waiting: job => supervisor.noteWaiting(job), note: (job, detail) => supervisor.noteAsk(job, detail) });
  server.ask = request => asks.ask(request);
  const gatewayPath = join(dir, 'gateway.db');
  let users: UserStore | null = null;
  let gatewayStore = config.web.gatewayPort || existsSync(gatewayPath) ? new GatewayStore(gatewayPath) : null;
  const gatewayKeys = opts.gatewayKeys ?? ledgerKeys;
  const withUsers = <T>(fn: (store: UserStore) => T): T => {
    if (users) return fn(users);
    const store = new UserStore(join(dir, 'chat-users.db'));
    try { return fn(store); } finally { store.close(); }
  };
  server.gatewayAdmin = async input => {
    if (!input || typeof input !== 'object') throw new Error('The gateway command is invalid.');
    let created: GatewayKeyCreated | undefined;
    if (input.action === 'secret') await setGatewayIdentitySecret(gatewayKeys, input.value);
    else if (input.action === 'unlink' && typeof input.id === 'string') withUsers(store => store.unlinkGatewayUser(input.id));
    else if (input.action !== 'list') {
      const keys = gatewayStore ??= new GatewayStore(gatewayPath);
      if (input.action === 'add') created = keys.add(input.tier);
      else if (input.action === 'rotate' && typeof input.id === 'string') created = keys.rotate(input.id);
      else if (input.action === 'revoke' && typeof input.id === 'string') { if (!keys.revoke(input.id)) throw new Error('No such gateway key.'); }
      else throw new Error('The gateway command is invalid.');
    }
    if (!gatewayStore && existsSync(gatewayPath)) gatewayStore = new GatewayStore(gatewayPath);
    const links = existsSync(join(dir, 'chat-users.db')) ? withUsers(store => store.listUsers().flatMap(user => user.gatewayUserId ? [{ id: user.id, name: user.name, externalId: user.gatewayUserId }] : [])) : [];
    return { keys: gatewayStore?.list() ?? [], links, host: config.web.gatewayHost ?? '127.0.0.1', port: config.web.gatewayPort ?? 0, ...(created ? { created } : {}) };
  };
  // The engine is ready before the endpoint opens, so no caller ever finds the service half started.
  const override = process.env.AUGURD_ENGINE === '0' ? false : process.env.AUGURD_ENGINE === '1' ? true : undefined;
  engine = (opts.engine ?? override ?? config.engine) ? await startEngine(server, log, shell, views) : null;
  try { await server.start(opts.pipe ?? pipeName(dir)); }
  catch (e) { engine?.stop(); await engine?.flush(); gatewayStore?.close(); store.close(); throw e; }
  // The web app listens only when the owner turned it on. A port that is taken is logged and leaves the rest of the service running.
  let web: WebServer | null = null, chatWeb: WebServer | null = null, chat: ChatService | null = null;
  let gatewayWeb: WebServer | null = null, gateway: Gateway | null = null;
  const adapters = new Set(enabledAdapters(config.adapters, local.adapters).keys());
  if (config.web.enabled || config.web.chatPort > 0 || config.web.gatewayPort) {
    if (config.web.enabled || config.web.chatPort > 0) ensureToken(dir, 'web-token');
    users = new UserStore(join(dir, 'chat-users.db'));
    chat = new ChatService({ users, dir, routes: routesNow, adapters, policy: () => policy.read(), usage: () => usage.read(), log });
  }
  const chatSettings = { ...config.web, host: config.web.chatHost, port: config.web.chatPort };
  const gatewayHost = config.web.gatewayHost ?? '127.0.0.1';
  const gatewaySettings = { ...config.web, host: gatewayHost, port: config.web.gatewayPort ?? 0, tlsAuto: gatewayTlsAuto(gatewayHost, config.web.tlsAuto) };
  const certNames = [...new Set([...webCertNames(config.web), ...(config.web.chatPort > 0 ? webCertNames(chatSettings) : []), ...(gatewaySettings.port ? webCertNames(gatewaySettings) : [])])];
  if (config.web.enabled) {
    web = new WebServer({ certNames, settings: config.web, chat: chat!, users: users!, gatewayModels: () => gatewayAdminModels({ adapters, routes: routesNow, policy: () => policy.read(), usage: () => usage.read() }), engine: () => server.engineLink(), token: () => webToken(dir), staticDir: webDir(), log, dir, dispatch: (method, params, peer) => server.dispatch(method, params, peer), ledgerCursor: () => store.ledger.globalCursor() });
    try {
      const at = await web.start();
      log(`web app listening on ${at.tls ? 'https' : 'http'}://${at.host}:${at.port}`);
      if (at.fingerprint) log(`web app certificate fingerprint (SHA-256): ${at.fingerprint}`);
      if (!at.tls && !['127.0.0.1', '::1', 'localhost'].includes(at.host)) log('warning: web.tlsAuto is off, so the web app is served over plain HTTP on the network and anyone on the path can read its token. Set web.tlsAuto to auto or on, or set web.tlsCert and web.tlsKey.');
      if (!webDir()) log('warning: this build has no web app to serve, so the address answers 404.');
    } catch (e) { log(`web app did not start: ${(e as Error).message}`); web = null; }
  }
  if (config.web.chatPort > 0) {
    chatWeb = new WebServer({ scope: 'chat', settings: chatSettings, certNames, chat: chat!, users: users!, engine: () => null, token: () => '', staticDir: webDir(), log, dir });
    try {
      const at = await chatWeb.start();
      log(`Chat listens on ${at.tls ? 'https' : 'http'}://${at.host}:${at.port}.`);
      if (at.fingerprint) log(`The chat certificate fingerprint (SHA-256) is ${at.fingerprint}.`);
    } catch (e) { log(`Chat did not start: ${(e as Error).message}`); chatWeb = null; }
  }
  if (gatewaySettings.port && gatewayStore && users && chat) {
    gateway = new Gateway({ users, store: gatewayStore, messages: chat.saved, routes: routesNow, adapters, policy: () => policy.read(), usage: () => usage.read(), caller: opts.gatewayCaller,
      identitySecret: () => process.env.AUGUR_GATEWAY_IDENTITY_SECRET?.trim() ? Promise.resolve(process.env.AUGUR_GATEWAY_IDENTITY_SECRET.trim()) : gatewayKeys.get(GATEWAY_IDENTITY_SECRET), rates, log, jsonLimit: MAX_BODY });
    gatewayWeb = new WebServer({ scope: 'gateway', gateway, settings: gatewaySettings, certNames, dir, log, engine: () => null, token: () => '', staticDir: null });
    try {
      const at = await gatewayWeb.start();
      log(`Gateway listens on ${at.tls ? 'https' : 'http'}://${at.host}:${at.port}.`);
      if (at.fingerprint) log(`The gateway certificate fingerprint (SHA-256) is ${at.fingerprint}.`);
    } catch (e) { log(`Gateway did not start: ${(e as Error).message}`); gatewayWeb = null; }
  }
  // Installed clients still use the original IPC value until their service and app are upgraded together.
  server.ledgerSettings = () => ({
    ...config.ledgerAlerts, webhookFormat: config.ledgerAlerts.webhookFormat === 'event' ? 'cresset' : 'augur', stallMinutes: config.stallMinutes,
  });
  server.setLedgerSetting = (key, value) => {
    if (key !== 'stallMinutes' && (!key.startsWith('ledgerAlerts.') || !Object.hasOwn(config.ledgerAlerts, key.slice(13)))) throw new Error('The job alert setting is invalid.');
    const result = setConfigValue(dir, key, value);
    if (!result.ok) throw new Error(result.error);
    const next = loadConfig(dir);
    config.ledgerAlerts = next.ledgerAlerts; config.stallMinutes = next.stallMinutes;
  };
  const webhook = new WebhookAlertSink(() => config.ledgerAlerts.webhookUrl, () => config.ledgerAlerts.webhookKeyName, name => ledgerKeys.get(name), () => config.ledgerAlerts.webhookFormat);
  const providerAuth = new ProviderAuthAlerts(store.db, store.ledger.node, (id, payload) => webhook.post(id, payload), Date.now, startedAt);
  const delivery = new LedgerDelivery(store.db, [
    { name: 'desktop', sink: new DesktopAlertSink(() => server.engineLink()?.views ?? null),
      preferredSink: () => config.ledgerAlerts.webhookUrl && config.ledgerAlerts.webhookFormat === 'event' ? 'webhook' : null },
    { name: 'outbox', sink: new OutboxAlertSink(home) },
    { name: 'webhook', enabled: () => !!config.ledgerAlerts.webhookUrl, sink: webhook },
  ]);
  store.ledger.setSink(delivery);
  server.ledgerDelivery = () => delivery.status();
  supervisor.reconcile();
  const jobPoller = new JobPoller(store.ledger, () => config.ledgerNodes ?? [], fetch, endpoint => endpoint.keyName ? ledgerKeys.get(endpoint.keyName) : cogitatorKey());
  server.refreshLedger = () => jobPoller.poll();
  void jobPoller.poll();
  const ledgerPoll = setInterval(() => { void jobPoller.poll(); }, 5000);
  const maintainLedger = () => {
    store.ledger.refreshLive(supervisor.list({ running: true, limit: 2147483647 }));
    store.ledger.checkAlerts(config.ledgerAlerts);
    void delivery.tick().catch(() => log('Job alert delivery could not refresh.'));
    if (engine && config.ledgerAlerts.webhookUrl && config.ledgerAlerts.webhookFormat === 'event') {
      void providerAuth.tick(engine.state.snapshot).catch(() => log('Provider sign-in alert delivery could not refresh.'));
    }
  };
  maintainLedger();
  store.ledger.compact(resolveBalance(policy.read()?.balance).ledger.retentionDays);
  const ledgerMaintenance = setInterval(() => { try { maintainLedger(); } catch { log('The job ledger could not refresh.'); } }, 5000);
  const ledgerRetention = setInterval(() => { try { store.ledger.compact(resolveBalance(policy.read()?.balance).ledger.retentionDays); } catch { log('The job ledger could not compact.'); } }, 3600000);
  const sessionTitles = new SessionTitles(desktopSessionsRoot());
  store.ledger.setSessionTitleLookup(id => sessionTitles.lookup(id));
  const jobsLive = new JobsLiveWriter(home, supervisor, () => config.stallMinutes, log, Date.now, id => sessionTitles.lookup(id), store.ledger);
  jobsLive.tick();
  const cancelRequests = new CancelRequests(home, supervisor, log);
  const timer = setInterval(() => { try { supervisor.tick(); } catch (e) { log(`tick failed: ${(e as Error).message}`); } cancelRequests.tick(); jobsLive.tick(); }, 500);
  const daily = setInterval(() => { try { supervisor.purge(); } catch (e) { log(`purge failed: ${(e as Error).message}`); } }, 86400000);
  // The balance report is written once a day, and the check runs hourly so a service left on across midnight still writes it.
  const balanceFile = () => { try { const r = supervisor.balance(7); if (!('error' in r)) { const file = writeDailyReport(home, r, new Date()); if (file) log(`balance report written to ${file}`); } } catch (e) { log(`balance report failed: ${(e as Error).message}`); } };
  const labelFile = () => { try { writeLabels(home, decisions.labels()); } catch (e) { log(`labels file failed: ${(e as Error).message}`); } };
  const hasAliasSeries = () => {
    try {
      const saved = JSON.parse(readFileSync(join(home, 'policy.json'), 'utf8')) as { providers?: Record<string, { models?: Record<string, { series?: unknown }> }> };
      return Object.values(saved.providers ?? {}).some(provider => Object.values(provider.models ?? {}).some(model => !!model.series));
    } catch { return false; }
  };
  const hourlyTasks = () => {
    balanceFile(); labelFile();
    if (config.aliasRefreshHours > 0 && opts.scheduleAliasRefresh !== false && hasAliasSeries()) {
      let last = 0;
      try { const state = JSON.parse(readFileSync(join(home, 'alias-refresh.json'), 'utf8')) as Record<string, { lastRefreshAt?: string }>; last = Math.max(0, ...Object.values(state).map(x => Date.parse(x.lastRefreshAt ?? '') || 0)); } catch { /* no alias refresh has run */ }
      if (!last || Date.now() - last >= config.aliasRefreshHours * 3600000) void runAliasRefresh().catch(e => log(`alias refresh failed: ${(e as Error).message}`));
    }
  };
  hourlyTasks();
  const hourly = setInterval(hourlyTasks, 3600000);
  // Premium notices (tasks waiting for approval, a surplus window ending unspent) reach the tray and the other outlets through the engine's feed.
  const premiumNotices = () => { try { void engine?.setPremiumNotices(supervisor.premiumNotices()).catch(e => log(`premium notices failed: ${(e as Error).message}`)); } catch (e) { log(`premium notices failed: ${(e as Error).message}`); } };
  const notices = setInterval(premiumNotices, 30000);
  notices.unref();
  log('started');
  return {
    supervisor, store, config,
    engine, web, gatewayWeb,
    async stop() { supervisor.stopCoding(); asks.stop(); clearInterval(ledgerMaintenance); await Promise.all([delivery.close(), providerAuth.stop()]); jobPoller.close(); clearInterval(ledgerPoll); clearInterval(ledgerRetention); await web?.close(); await chatWeb?.close(); await gatewayWeb?.close(); await gateway?.close(); chat?.close(); engine?.stop(); clearInterval(timer); clearInterval(daily); clearInterval(hourly); clearInterval(notices); await server.close(); users?.close(); await engine?.flush(); gatewayStore?.close(); store.close(); log('stopped'); },
  };
}

if (process.argv[1] && /(main|augurd)\.(ts|js|mjs)$/.test(process.argv[1].replace(/\\/g, '/'))) {
  // Every way out of the process leaves a line in service.log, so an exit is never silent. A kill the process cannot catch (SIGKILL, taskkill /F) is the one exception.
  const exitLog = (msg: string) => { try { appendFileSync(join(dataDir(), 'service.log'), `${new Date().toISOString()} ${msg}\n`); } catch { /* logging is best effort */ } };
  process.on('exit', code => exitLog(`exited with code ${code}`));
  process.on('uncaughtException', e => { exitLog(`stopped by an uncaught error: ${e.stack ?? e.message}`); process.exit(1); });
  process.on('unhandledRejection', e => { exitLog(`stopped by an unhandled rejection: ${(e as Error)?.stack ?? String(e)}`); process.exit(1); });
  startService().then(svc => {
    const quit = (signal: string) => { exitLog(`received ${signal}`); void svc.stop().then(() => process.exit(0)); };
    process.on('SIGINT', () => quit('SIGINT')); process.on('SIGTERM', () => quit('SIGTERM'));
  }).catch(e => {
    if ((e as NodeJS.ErrnoException).code === 'EADDRINUSE') { console.error('augurd is already running.'); process.exit(0); }
    console.error(e); process.exit(1);
  });
}
