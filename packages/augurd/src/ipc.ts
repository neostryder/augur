// The service's control endpoint: a named pipe (a socket file elsewhere), one JSON line per request, every request carrying the token.
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import net from 'node:net';
import { dirname, join } from 'node:path';
import { AUGUR_API_VERSION, PROTOCOL_VERSION, planRouteAdd, resetLedger, routeAddShapeProblems } from '@augur/dispatch-protocol';
import type { AskRequest, AskState, EngineEvent, JobRequest, LedgerChannel, MethodName, Methods, RateCard, RouteAddAnswer, RouteConfig, RpcRequest, RpcResponse, ViewHello, ViewReply } from '@augur/dispatch-protocol';
import { DEFAULT_APPROVAL, RULES_ONLY_PROVIDERS, allPlugins, callEngine, cogitatorBase, fleetOf, fleetOffers, parseResetEntries, providerResetStatus, regularReset, validResetDays, weeklyResetMeter, type EngineApi, type EngineKey, type EngineState, type ProviderAddition, type ResetStatus } from '@augur/core';
import { pipePeer, readPipePeer, type PeerInfo } from './job-stamp.js';
import { DURABLE_REQUEST_ID, DURABLE_TEXT, validStamp } from '@augur/dispatch-protocol';
import { buildAccounting } from './accounting.js';
import type { RouteFile } from './home-files.js';
import type { Store } from './store.js';
import type { Supervisor } from './supervisor.js';
import type { ViewHub, ViewLink } from './views.js';
import { BrowserBridge } from './browser-bridge.js';

/** The usage engine as the control endpoint serves it: its commands and state, and the views connected to it. */
export interface EngineLink { api: EngineApi; views: ViewHub }

const MAX_LINE = 16 * 1024 * 1024;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

const routeDestination = (route: RouteConfig): string | null => {
  const base = route.options?.baseUrl;
  try { return typeof base === 'string' ? new URL(base).host : null; } catch { return null; }
};

/** Limits a file or folder to its owner. POSIX gets a mode; Windows has its access list rewritten to the current user alone, since a mode means nothing there. True when the limit was applied, false when it could not be (the folder's own access list still applies). */
export function ownerOnly(path: string, mode: number): boolean {
  let applied = true;
  try { chmodSync(path, mode); } catch { applied = false; /* a filesystem with no modes */ }
  if (process.platform !== 'win32') return applied;
  try {
    const domain = process.env.USERDOMAIN, who = (domain ? domain + '\\' : '') + userInfo().username;
    execFileSync('icacls', [path, '/inheritance:r', '/grant:r', `${who}:(F)`], { stdio: 'ignore', windowsHide: true, timeout: 10000 });
    return true;
  } catch { return false; /* the profile folder's access list still applies */ }
}

/** The owner's token and the agent token sit in the service's data folder, which is inside the user's profile. Callers read the one for their role from there. When the file cannot be limited to its owner, the service says so on standard error and relies on the folder's access list. */
export function ensureToken(dir: string, file = 'token', warn: (message: string) => void = m => console.error(m)): string {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, file);
  const restrict = (): void => { if (!ownerOnly(path, 0o600)) warn(`The ${file} file could not be limited to its owner, so the folder's access list is all that protects it: ${dir}`); };
  if (existsSync(path)) { const t = readFileSync(path, 'utf8').trim(); if (t.length >= 32) { restrict(); return t; } }
  const token = randomBytes(32).toString('hex');
  writeFileSync(path, token, { mode: 0o600 });
  restrict();
  return token;
}

/** The web app's token, apart from the owner's and the agent's: a browser holds it, so it can be rotated without touching the terminal's or an agent's. Empty when there is none. */
export function webToken(dir: string): string {
  try { const t = readFileSync(join(dir, 'web-token'), 'utf8').trim(); return t.length >= 32 ? t : ''; } catch { return ''; }
}

/** Replaces the web token. Every browser signed in with the old one is signed out. */
export function rotateWebToken(dir: string): string {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 'web-token'), token = randomBytes(32).toString('hex');
  writeFileSync(path, token, { mode: 0o600 });
  ownerOnly(path, 0o600);
  return token;
}

/** Who holds a token: the owner's terminal, app and hooks, or an agent's tool server. An agent can run work and read results, and cannot make the claims that stand in for the owner. */
export type Role = 'owner' | 'agent';

/** What an agent token may call. Everything else, including every request that records a person's word (a prompt, a pick answer, a grade label) and the engine's settings, is the owner's. */
export const AGENT_METHODS: ReadonlySet<string> = new Set(['ledger_list', 'ledger_get', 'ledger_counts', 'ledger_changes', 'ledger_watch', 'ledger_nodes', 'ledger_refresh', 'ledger_alerts', 'ledger_smoke_latest', 'ping', 'submit', 'submit_durable', 'submission', 'code', 'smoke', 'replay', 'status', 'list', 'events', 'logs', 'result', 'cancel', 'pick', 'pressure', 'balance', 'gate_status', 'gate_report', 'resets', 'reset_plan', 'routes', 'route_add', 'prose_add', 'prose_list', 'prose_status', 'backlog_add', 'backlog_list', 'backlog_status', 'share', 'ask']);

/** A job request as an agent may make it: it cannot say a person is at the terminal or named the model, and it cannot waive the pick or quota checks. */
export function attestAgentRequest(req: JobRequest): JobRequest {
  const { named: _named, allow: _allow, released: _released, browserSchedule: _browserSchedule, ...rest } = req;
  const caller = { ...(rest.caller ?? { kind: 'mcp' as const }) };
  delete caller.interactive;
  return { ...rest, caller: { ...caller, intent: 'automated' } };
}

/** The web token can read and run jobs, change job alert settings, and read delivery health. Execution calls keep the agent restrictions. */
export const HTTP_DISPATCH_METHODS: ReadonlySet<string> = new Set(['ledger_list', 'ledger_get', 'ledger_counts', 'ledger_changes', 'ledger_nodes', 'ledger_refresh', 'ledger_alerts', 'ledger_smoke_latest', 'ledger_settings', 'ledger_settings_set', 'ledger_delivery', 'gateway_admin', 'submit', 'code', 'replay', 'status', 'list', 'events', 'logs', 'result', 'cancel', 'pick', 'routes']);

function durableRequestId(id: unknown): string {
  if (typeof id !== 'string' || !DURABLE_REQUEST_ID.test(id)) throw new Error(DURABLE_TEXT.invalid);
  return id.toLowerCase();
}

export class IpcServer {
  private server: net.Server | null = null;
  private sockets = new Set<net.Socket>();
  private readonly startedAt = Date.now();
  private engine: EngineLink | null = null;
  refreshLedger: () => Promise<void> = async () => {};
  ledgerSettings: () => import('@augur/dispatch-protocol').Methods['ledger_settings']['result'] = () => { throw new Error('Job alert settings are unavailable.'); };
  setLedgerSetting: (key: string, value: string) => void = () => { throw new Error('Job alert settings are unavailable.'); };
  ledgerDelivery: () => import('@augur/dispatch-protocol').LedgerDeliveryState[] = () => [];
  gatewayAdmin: (input: Methods['gateway_admin']['params']) => Promise<Methods['gateway_admin']['result']> = async () => { throw new Error('Gateway settings are unavailable.'); };
  constructor(private sup: Supervisor, private store: Store, private token: string, private routes: () => Record<string, RouteConfig> | null, private rates: () => RateCard = () => ({}), private routeFile: RouteFile | null = null, private agentToken: string | null = null, private aliasRefresh?: (label?: string) => Promise<unknown>, private share?: (input: Methods['share']['params']) => Promise<Methods['share']['result']>, private browser?: BrowserBridge) {}

  /** The web token grants job alert settings; execution calls cannot waive the pick or claim an interactive caller. */
  async dispatch(method: string, params: unknown, peer: PeerInfo = {}): Promise<unknown> {
    if (!HTTP_DISPATCH_METHODS.has(method)) throw new Error(`No dispatch call named ${method}.`);
    if (method === 'submit' && isObj(params) && isObj(params.caller) && 'codexTurn' in params.caller) {
      const { codexTurn: _turn, session: _session, ...caller } = params.caller;
      params = { ...params, caller };
    }
    return this.handle(method as MethodName, params, ['ledger_settings', 'ledger_settings_set', 'ledger_delivery', 'gateway_admin'].includes(method) ? 'owner' : 'agent', peer);
  }

  /** Serves the usage engine's methods from now on. Before this they are refused. */
  attachEngine(engine: EngineLink | null): void { this.engine = engine; }

  ask: (request: AskRequest) => AskState = () => ({ state: 'off' });

  /** The usage engine and its views, for the web app, or null when it is not running. */
  engineLink(): EngineLink | null { return this.engine; }

  private needEngine(): EngineLink {
    if (!this.engine) throw new Error('The usage engine is not running in this service.');
    return this.engine;
  }

  private stateOf(keys?: readonly EngineKey[]): Partial<EngineState> {
    const state = this.needEngine().api.state;
    if (!keys) return state;
    return Object.fromEntries(keys.filter(k => k in state).map(k => [k, state[k]])) as Partial<EngineState>;
  }

  /** Turns a connection into a view: it gets the whole state now, every change after it, and the engine's requests, which it answers on the same line. */
  private watch(sock: net.Socket, params: unknown): { view: ViewLink; stop: () => void; result: unknown } {
    const engine = this.needEngine();
    const send = (m: EngineEvent) => { if (!sock.destroyed) sock.write(JSON.stringify(m) + '\n'); };
    const hello = ((params ?? {}) as { hello?: ViewHello }).hello ?? { kind: 'terminal' };
    const view = engine.views.add(hello, m => send(m as EngineEvent));
    const offChange = engine.api.onChange(keys => send({ event: 'change', keys, state: this.stateOf(keys) }));
    const offViews = engine.views.onChange(() => send({ event: 'views', views: engine.views.info() }));
    const stop = () => { offChange(); offViews(); engine.views.remove(view); };
    return { view, stop, result: { state: engine.api.state, views: engine.views.info() } };
  }

  private handle(method: MethodName, params: unknown, role: Role = 'owner', peer: PeerInfo = {}): unknown | Promise<unknown> {
    const p = (params ?? {}) as Record<string, unknown>;
    if (role === 'agent' && !AGENT_METHODS.has(method)) throw new Error(`This caller may not use ${String(method)}. It is for the owner's terminal and app.`);
    if (['ledger_list', 'ledger_get', 'ledger_counts', 'ledger_changes'].includes(method)) this.store.ledger.refreshLive(this.sup.list({ running: true, limit: 2147483647 }));
    switch (method) {
      case 'browser_poll':
      case 'browser_claim':
      case 'browser_prepare_site_action':
      case 'browser_execute_site_action':
      case 'browser_disconnect':
      case 'browser_reserve_update':
      case 'browser_reply': {
        if (!this.browser) throw new Error('The Augur browser bridge is unavailable.');
        if (method === 'browser_poll') return this.browser.poll(params);
        if (method === 'browser_claim') return this.browser.claim(params);
        if (method === 'browser_prepare_site_action') return this.browser.prepareSiteAction(params);
        if (method === 'browser_execute_site_action') return this.browser.executeSiteAction(params);
        if (method === 'browser_disconnect') return this.browser.disconnect(params);
        if (method === 'browser_reserve_update') return this.browser.reserveUpdate(params);
        return this.browser.reply(params);
      }
      case 'ledger_list': return this.store.ledger.list(params as never);
      case 'ledger_get': return this.store.ledger.get(String(p.id ?? ''));
      case 'ledger_counts': return this.store.ledger.counts(params as never);
      case 'ledger_smoke_latest': return this.store.ledger.latestSmoke();
      case 'ledger_changes': return this.store.ledger.changes(p.since as string | undefined, p.limit as number | undefined, p.channel as LedgerChannel | undefined);
      case 'ledger_nodes': return this.store.ledger.nodes();
      case 'ledger_alerts': return this.store.ledger.alerts();
      case 'ledger_settings': return this.ledgerSettings();
      case 'ledger_settings_set': this.setLedgerSetting(String(p.key ?? ''), String(p.value ?? '')); return { ok: true };
      case 'ledger_delivery': return this.ledgerDelivery();
      case 'gateway_admin': return this.gatewayAdmin(params as Methods['gateway_admin']['params']);
      case 'ledger_refresh': return this.refreshLedger().then(() => this.store.ledger.nodes());
      case 'ping': return { pid: process.pid, version: PROTOCOL_VERSION, startedAt: this.startedAt, apiVersion: AUGUR_API_VERSION };
      case 'submission': {
        const row = this.store.submission(durableRequestId(p.requestId));
        return row ? { id: row.id } : null;
      }
      case 'submit':
      case 'submit_durable': {
        const request = (method === 'submit_durable' ? p.request : params) as JobRequest;
        if (!isObj(request)) throw new Error('Give a valid job request.');
        const requestId = method === 'submit_durable' ? durableRequestId(p.requestId) : null;
        const existing = requestId ? this.store.submission(requestId) : null;
        if (request?.released !== undefined) throw new Error('Only the service runner may set released.');
        if (role === 'agent' && request?.allow?.includes('unpicked')) throw new Error('An agent cannot skip the pick check.');
        const attested = role === 'agent' ? attestAgentRequest(request) : request;
        const result = requestId ? this.sup.submitDurable(requestId, attested) : this.sup.submit(attested, undefined, null, undefined, true);
        if ('id' in result && !existing) this.sup.attributeJob(result.id, peer);
        return result;
      }
      case 'code': {
        const request = p as unknown as Methods['code']['params'];
        if (!isObj(request.caller)) throw new Error('Give a caller for the coding workflow.');
        const caller = role === 'agent' ? { kind: request.caller.kind, label: request.caller.label, session: request.caller.session, stamp: request.caller.stamp, intent: 'automated' as const } : request.caller;
        const result = this.sup.code({ ...request, caller });
        if ('id' in result) this.sup.attributeJob(result.id, peer);
        return result;
      }
      case 'smoke': {
        if (typeof p.route !== 'string' || !/^[A-Za-z0-9._/-]{1,256}$/.test(p.route) || !isObj(p.caller)) throw new Error('Give a route name and caller.');
        const { caller, parent } = p as unknown as Methods['smoke']['params'];
        return this.sup.smoke({ route: p.route, parent, caller: role === 'agent' ? attestAgentRequest({ caller } as JobRequest).caller : caller }, peer);
      }
      case 'replay': {
        const caller = role === 'agent' ? attestAgentRequest({ caller: p.caller } as JobRequest).caller : p.caller as JobRequest['caller'];
        return this.sup.replay(p.job as string, p.route as string, caller, p.parent as JobRequest['parent'], true);
      }
      case 'share': {
        if (!this.share || !isObj(params)) throw new Error('Cogitator share commands are unavailable.');
        if (role === 'agent' && !['status', 'sync', 'requests', 'request'].includes(p.action as string)) throw new Error("This share action is for the owner's terminal.");
        return this.share(params as Methods['share']['params']);
      }
      case 'alias_refresh': if (role !== 'owner') throw new Error('Alias refresh is for the owner.'); return this.aliasRefresh?.(typeof p.label === 'string' ? p.label : undefined) ?? { error: 'Alias refresh is unavailable.' };
      case 'backlog_add': return this.sup.backlogAdd(p.item, role);
      case 'backlog_approve': return this.sup.backlogApprove(String(p.id ?? ''));
      case 'backlog_list': return this.sup.backlogList(typeof p.status === 'string' ? p.status : undefined);
      case 'backlog_status': return this.sup.backlogStatus();
      case 'backlog_run': return this.sup.backlogRun(p.dryRun === true);
      case 'backlog_drop': return this.sup.backlogDrop(String(p.id ?? ''));
      case 'status': return this.sup.status(String(p.id));
      case 'list': return this.sup.list({ state: p.state as never, running: p.running === true, root: p.root as string | undefined, limit: p.limit as number | undefined });
      case 'conversations': return this.sup.conversations();
      case 'forget_conversation': return this.sup.forgetConversation(String(p.name ?? ''));
      case 'events': return this.store.events(String(p.id), Number(p.since ?? 0));
      case 'logs': return this.sup.logs(String(p.id), p.stream === 'stderr' ? 'stderr' : 'stdout', Number(p.offset ?? 0), Number(p.limit ?? 65536));
      case 'result': {
        const id = String(p.id), split = id.indexOf(':');
        if (split < 0) return this.sup.result(id);
        return id.slice(0, split) === this.store.ledger.node ? this.sup.result(id.slice(split + 1)) : null;
      }
      case 'cancel': return this.sup.cancel(String(p.id));
      case 'ask': return this.ask(p as unknown as AskRequest);
      case 'apply': return this.sup.apply(String(p.id), p.check === true);
      case 'pick': {
        const request = p as Methods['pick']['params'];
        if (role === 'owner') return this.sup.pick(request);
        const { named: _named, ...rest } = request;
        return this.sup.pick({ ...rest, caller: 'automated' });
      }
      case 'human_prompt': return this.sup.humanPrompt(String(p.session ?? ''), String(p.text ?? ''));
      case 'human_codex_choice': return this.sup.humanPrompt(String(p.session ?? ''), String(p.model ?? ''), String(p.turn ?? ''));
      case 'pressure': return this.sup.pressure();
      case 'resets': return resetLedger(this.needEngine().api.state.resets, p);
      case 'reset_plan': return this.resetPlan(p, role);
      case 'pick_answer': return this.sup.pickAnswer(String(p.id ?? ''), String(p.model ?? ''), typeof p.why === 'string' ? p.why : undefined);
      case 'label': return this.sup.label(String(p.id ?? ''), String(p.result ?? ''), typeof p.note === 'string' ? p.note : undefined);
      case 'grade': return this.sup.grade(params as never);
      case 'grade_label': return this.sup.gradeLabel(String(p.id ?? ''), String(p.label ?? ''), typeof p.note === 'string' ? p.note : undefined);
      case 'grade_report': return this.sup.gradeReport(typeof p.rubric === 'string' ? p.rubric : undefined);
      case 'prose_add': return this.sup.proseAdd(params, role === 'agent' && this.needEngine().api.state.config.agentApproval === 'all');
      case 'prose_list': return this.sup.proseList(typeof p.status === 'string' ? p.status as never : undefined);
      case 'prose_status': return this.sup.proseStatus();
      case 'prose_run': {
        const caller = p.caller;
        if (!caller || typeof caller !== 'object' || (caller as { kind?: unknown }).kind !== 'cli' || typeof (caller as { label?: unknown }).label !== 'string') throw new Error('An owner CLI caller is required to run prose requests.');
        return this.sup.proseRun(p.dryRun === true, false, caller as never);
      }
      case 'prose_approve': return this.sup.proseApprove(String(p.id ?? ''));
      case 'balance': return this.sup.balance(typeof p.days === 'number' ? p.days : 7, role !== 'agent');
      case 'gate_status': return this.sup.gateStatus();
      case 'gate_report': return this.sup.gateReport();
      case 'gate_record': return this.sup.gateRecord(params as { kind: string; route: string; scope: string; note?: string });
      case 'routes': {
        const routes = this.routes() ?? {};
        return Object.entries(routes).map(([name, r]) => ({ name, model: r.model, adapter: r.adapter, destination: routeDestination(r),
          problem: this.sup.routeProblem(r, name), capabilities: this.sup.routeCapabilities(r), runtimes: this.sup.runtimes(name, routes) }));
      }
      case 'route_add': return this.routeAdd(params);
      case 'fleet_accept': return this.fleetAccept(String(p.id ?? ''), String(p.name ?? ''));
      case 'engine_state': { const e = this.needEngine(); return { state: this.stateOf(p.keys as EngineKey[] | undefined), views: e.views.info() }; }
      case 'engine_call': return callEngine(this.needEngine().api, String(p.method ?? ''), Array.isArray(p.args) ? p.args : []);
      case 'accounting': { const limit = Math.min(Math.max(Number(p.limit ?? 100), 1), 500); return buildAccounting(this.store.list({ limit: 500 }), this.routes(), this.rates(), limit); }
      default: throw new Error(`unknown method ${String(method)}`);
    }
  }

  private async resetPlan(p: Record<string, unknown>, role: Role): Promise<ResetStatus[]> {
    const api = this.needEngine().api, { config, snapshot } = api.state, now = new Date();
    if (p.provider !== undefined && (typeof p.provider !== 'string' || !p.provider.trim())) throw new Error('Provider must be a nonempty id.');
    if (p.action === 'status') {
      return config.providers.filter(row => p.provider === undefined || row.id === p.provider)
        .map(row => providerResetStatus(row.id, snapshot?.providers[row.id], now, row.settings));
    }
    if (role === 'agent' && config.agentApproval !== 'all') throw new Error('Reset settings require permission to apply all edits.');
    const id = p.provider ?? 'claude', row = config.providers.find(item => item.id === id);
    if (!row) throw new Error(`Unknown provider: ${id}.`);
    const usage = snapshot?.providers[row.id], settings = { ...row.settings };
    switch (p.action) {
      case 'set':
        if (p.provider === undefined || !Array.isArray(p.entries) || !p.entries.length || p.entries.some(entry => typeof entry !== 'string')) throw new Error('Give a provider and at least one reset count.');
        settings.resets = JSON.stringify(parseResetEntries(p.entries).filter(grant => grant.resetsLeft > 0));
        break;
      case 'week':
        if (typeof p.on !== 'boolean') throw new Error('Choose week on or off.');
        if (p.on) {
          const end = regularReset(now, weeklyResetMeter(usage?.meters));
          if (end === null) throw new Error(`No weekly reset time for ${id}.`);
          settings.resetWeekUntil = new Date(end).toISOString();
        } else {
          delete settings.resetWeekUntil;
        }
        break;
      case 'margin':
        if (typeof p.days !== 'number' || !validResetDays(p.days)) throw new Error('Margin must be a nonnegative whole number of days.');
        settings.resetMarginDays = String(p.days);
        break;
      default: throw new Error('Choose reset status, set, week, or margin.');
    }
    await api.saveConfig({ ...config, providers: config.providers.map(item => item === row ? { ...row, settings } : item) });
    return [providerResetStatus(row.id, usage, now, settings)];
  }

  private refused(problems: string[]): RouteAddAnswer {
    return { ok: false, problems, text: `Nothing was written. ${problems.join(' ')}` };
  }

  /** Names already in the routes file, including entries the service skips, so an add never overwrites one. */
  private routeNames(): { names: Set<string> } | { error: string } {
    if (!this.routeFile) return { error: 'This service cannot write routes.' };
    const text = this.routeFile.read();
    if (text === null || !text.trim()) return { names: new Set() };
    let data: unknown;
    try { data = JSON.parse(text); } catch { return { error: 'routes.json is not valid JSON, so nothing was written.' }; }
    if (!isObj(data) || (data.routes !== undefined && !isObj(data.routes))) return { error: 'routes.json must be an object with a routes object, so nothing was written.' };
    return { names: new Set(Object.keys(isObj(data.routes) ? data.routes : {})) };
  }

  private writeRoute(name: string, entry: Record<string, unknown>): string | null {
    if (!this.routeFile) return 'This service cannot write routes.';
    let problem: string | null = null;
    try {
      this.routeFile.update(text => {
        let data: Record<string, unknown> = { routes: {} };
        if (text !== null && text.trim()) {
          try { data = JSON.parse(text) as Record<string, unknown>; } catch { problem = 'routes.json is not valid JSON, so nothing was written.'; return null; }
          if (!isObj(data) || (data.routes !== undefined && !isObj(data.routes))) { problem = 'routes.json must be an object with a routes object, so nothing was written.'; return null; }
        }
        const routes = { ...(isObj(data.routes) ? data.routes : {}) };
        if (Object.hasOwn(routes, name)) { problem = `A route named ${name} already exists. Nothing was written.`; return null; }
        routes[name] = entry;
        return `${JSON.stringify({ ...data, routes }, null, 2)}\n`;
      });
    } catch (error) { return (error as Error).message; }
    return problem;
  }

  private providerKind(id: string): 'builtin' | 'custom' | 'rules-only' | 'none' {
    const config = this.needEngine().api.state.config;
    if (allPlugins({ ...config, custom: [] }).some(p => p.id === id)) return 'builtin';
    if ((config.custom ?? []).some(d => d.id === id)) return 'custom';
    if (RULES_ONLY_PROVIDERS.some(r => r.id === id) || (config.rulesOnly ?? []).some(r => r.id === id)) return 'rules-only';
    return 'none';
  }

  private routeAddedText(name: string, model: string | null, added: boolean, custom: boolean, baseUrl: string | null): string {
    const parts = [`Added route ${name}.`];
    if (model && added) parts.push(`The model ${model} is unreviewed, so nothing can run it until the owner confirms it in Model rules.`);
    else if (model) parts.push(`The model ${model} is already in the rules and was left as it is.`);
    if (custom) parts.push('The balance reading is stored and stays off until the owner sets its key.');
    if (baseUrl) parts.push(`Its requests go to ${baseUrl}. The owner should check that address before setting a key, since the key is sent there.`);
    parts.push(`Set the key with augur key set ${name}.`);
    return parts.join(' ');
  }

  private async fleetAccept(id: string, name: string): Promise<RouteAddAnswer> {
    const engine = this.needEngine().api, reading = fleetOf(engine.state.snapshot);
    if (!reading || reading.stale || !Number.isFinite(Date.parse(reading.fetchedAt)) || Date.now() - Date.parse(reading.fetchedAt) > 120 * 60000) return this.refused(['Refresh the Cogitator fleet before accepting an offer.']);
    const provider = engine.state.config.policy?.providers.cogitator;
    const models = Object.entries(provider?.models ?? {}).map(([label, model]) => ({ label, id: model.id }));
    const offer = fleetOffers(reading.fleet, models, Object.values(this.routes() ?? {}).map(route => route.model)).find(item => item.id === id);
    if (!offer) return this.refused(['No current Cogitator offer has that id.']);
    const model = { label: offer.model, id };
    if (Object.entries(engine.state.config.policy?.providers ?? {}).some(([provider, policy]) => provider !== 'cogitator' && Object.hasOwn(policy.models, model.label))) return this.refused(['The offered label already belongs to another provider. Choose its label in the app.']);
    const problems = routeAddShapeProblems({ name, model });
    if (problems.length) return this.refused(problems);
    if (!offer.missingRoute || offer.kind === 'image generation' || !offer.kind) {
      const added = await engine.addProvider({ provider: 'cogitator', name: 'Cogitator', models: [model] });
      return { ok: true, model: model.label, text: `${added.added.length ? 'Added' : 'Kept'} ${model.label}. New entries stay unreviewed until confirmed in Model rules.${offer.missingRoute ? ' Configure a compatible route in the app; its endpoint is not established by the catalog.' : ''}` };
    }
    const settings = engine.state.config.providers.find(item => item.id === 'cogitator')?.settings ?? {};
    const mode = offer.kind === 'embedding' ? 'embeddings' : offer.kind === 'speech-to-text' || offer.kind === 'diarization' ? 'transcribe' : offer.kind === 'guard' ? 'moderation' : 'chat';
    return this.routeAdd({ name, provider: 'cogitator', adapter: 'openai-api', model,
      options: { baseUrl: `${cogitatorBase(settings)}/v1`, model: id, keySource: 'store', requestClass: 'cogitator', mode, ...(id === 'judge' ? { maxInput: 24000 } : {}) } }, true);
  }

  /** Checks the whole request, then writes the route. A problem or an approval hold writes nothing. */
  private async routeAdd(params: unknown, ownerOffer = false): Promise<RouteAddAnswer> {
    const input = isObj(params) ? params : {};
    const names = this.routeNames();
    if ('error' in names) return this.refused([names.error]);
    const engine = this.needEngine();
    const planned = planRouteAdd(input, { existingRoutes: names.names, knownAdapters: new Set(this.sup.knownAdapters()), providerKind: id => this.providerKind(id) });
    if ('problems' in planned) return this.refused(planned.problems);
    const approval = engine.api.state.config.agentApproval ?? DEFAULT_APPROVAL;
    if (approval === 'all' && !ownerOffer) return { ok: false, held: true, text: 'Nothing was written. The approval setting holds every agent edit, so this route was not added. The owner can add it in the app.' };
    const plan = planned.plan;
    // A route that points at a model the rules already hold would borrow that model's review, so the owner adds it.
    const label = plan.model?.label ?? plan.entry.model;
    const known = Object.entries(engine.api.state.config.policy?.providers ?? {}).some(([id, p]) => Object.hasOwn(p.models, label) || (plan.model !== null && id === plan.provider && Object.values(p.models).some(m => m.id === plan.model!.id)));
    if (known && !ownerOffer) return { ok: false, held: true, text: `Nothing was written. The model ${label} is already in the rules, so a route for it needs the owner. The owner can add it in the app.` };
    let added: string[] = [];
    if (plan.model || plan.custom) {
      const addition: ProviderAddition = { provider: plan.provider, name: plan.provider, ...(plan.model ? { models: [plan.model] } : {}), ...(plan.custom ? { custom: plan.custom, usageOff: true as const } : {}) };
      added = (await engine.api.addProvider(addition)).added;
    }
    const again = this.routeNames();
    if ('error' in again) return this.refused([again.error]);
    if (again.names.has(plan.name)) {
      const extra = plan.model && added.includes(plan.model.label) ? ' The model was added and stays unreviewed.' : '';
      return this.refused([`A route named ${plan.name} already exists. The route was not written.${extra}`]);
    }
    const written = this.writeRoute(plan.name, plan.entry);
    if (written) return this.refused([written]);
    const model = plan.model?.label ?? null;
    const base = plan.entry.options.baseUrl;
    let host: string | null = null;
    if (typeof base === 'string') { try { host = new URL(base).host; } catch { host = null; } }
    return { ok: true, text: this.routeAddedText(plan.name, model, model !== null && added.includes(model), plan.custom !== null, host), route: plan.name, model };
  }

  /** The role a token holds, or null. Both tokens are always compared, so the time taken does not say which one was close. */
  private roleOf(given: unknown): Role | null {
    if (typeof given !== 'string' || !given) return null;
    const a = Buffer.from(given), same = (t: string | null): boolean => { const b = Buffer.from(t ?? ''); return t !== null && a.length === b.length && timingSafeEqual(a, b); };
    const owner = same(this.token), agent = same(this.agentToken);
    return owner ? 'owner' : agent ? 'agent' : null;
  }

  start(pipe: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const oldMask = process.platform === 'win32' ? null : process.umask(0o077);
      const server = net.createServer(sock => {
        let ledgerStop: (() => void) | null = null;
        let watching: { view: ViewLink; stop: () => void } | null = null;
        this.sockets.add(sock); sock.on('close', () => { this.sockets.delete(sock); ledgerStop?.(); watching?.stop(); watching = null; });
        let buf = '';
        sock.setEncoding('utf8');
        sock.on('error', () => { /* a caller that vanished */ });
        sock.on('data', (chunk: string) => {
          buf += chunk;
          if (buf.length > MAX_LINE) { sock.destroy(); return; }
          let i: number;
          while ((i = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, i); buf = buf.slice(i + 1);
            let req: RpcRequest;
            try { req = JSON.parse(line) as RpcRequest; } catch { sock.write(JSON.stringify({ id: 0, error: { code: 'bad_json', message: 'Request is not JSON.' } }) + '\n'); continue; }
            // `null` and other non-objects parse as JSON and would throw below, before the token is checked.
            if (typeof req !== 'object' || req === null) { sock.write(JSON.stringify({ id: 0, error: { code: 'bad_json', message: 'Request is not a JSON object.' } }) + '\n'); continue; }
            // A view's answer to one of the engine's requests rides the connection that was authorized when it started watching.
            if (watching && typeof (req as unknown as ViewReply).reply === 'string') {
              const r = req as unknown as ViewReply;
              this.engine?.views.reply(r.reply, r.result ?? null, typeof r.error === 'string' ? r.error : undefined, watching.view.id);
              continue;
            }
            // Answered at once, so the whole state is on the line before the first change that follows it.
            if (req.method === 'engine_watch') {
              let res: RpcResponse;
              if (this.roleOf(req.token) !== 'owner') res = { id: req.id, error: { code: 'unauthorized', message: 'Missing or wrong token.' } };
              else if (watching || ledgerStop) res = { id: req.id, error: { code: 'failed', message: 'This connection is already watching.' } };
              else {
                try { const w = this.watch(sock, req.params); watching = w; res = { id: req.id, result: w.result }; }
                catch (e) { res = { id: req.id, error: { code: 'failed', message: (e as Error).message } }; }
              }
              sock.write(JSON.stringify(res) + '\n');
              continue;
            }
            if (req.method === 'ledger_watch') {
              const role = this.roleOf(req.token);
              try {
                if (!role) throw new Error('Missing or wrong token.');
                if (ledgerStop || watching) throw new Error('This connection is already watching.');
                const params = (req.params ?? {}) as { since?: string; channel?: LedgerChannel };
                let cursor = params.since ?? '0';
                this.store.ledger.changes(cursor, 1, params.channel);
                sock.write(JSON.stringify({ id: req.id, result: { cursor } }) + '\n');
                const pump = () => {
                  try {
                    const page = this.store.ledger.changes(cursor, 100, params.channel);
                    for (const change of page.changes) {
                      if (sock.writableLength > 4 * 1024 * 1024) { sock.destroy(); return; }
                      sock.write(JSON.stringify({ event: 'ledger_change', change }) + '\n');
                    }
                    cursor = page.cursor;
                  } catch { sock.destroy(); }
                };
                const timer = setInterval(pump, 250);
                ledgerStop = () => clearInterval(timer);
                pump();
              } catch (error) { sock.write(JSON.stringify({ id: req.id, error: { code: 'failed', message: (error as Error).message } }) + '\n'); }
              continue;
            }
            const respond = async (): Promise<RpcResponse> => {
              if (req.method === 'browser_action' && this.browser) {
                try { return { id: req.id, result: await this.browser.call(req.token, req.params) }; }
                catch (e) { return { id: req.id, error: { code: 'browser_action', message: (e as Error).message } }; }
              }
              const role = this.roleOf(req.token);
              if (!role) return { id: req.id, error: { code: 'unauthorized', message: 'Missing or wrong token.' } };
              try {
                if (req.stamp !== undefined && !validStamp(req.stamp)) throw new Error('The connection stamp is invalid.');
                let params = req.params;
                const submission = req.method === 'submit' || req.method === 'code';
                if (submission && isObj(params) && params.stamp !== undefined && !validStamp(params.stamp)) throw new Error('The job stamp is invalid.');
                if (submission && isObj(params) && isObj(params.caller) && params.caller.stamp !== undefined && !validStamp(params.caller.stamp)) throw new Error('The job stamp is invalid.');
                if (req.method === 'replay' && isObj(params) && isObj(params.caller) && req.stamp) params = { ...params, caller: { ...params.caller, stamp: { ...req.stamp, ...(isObj(params.caller.stamp) ? params.caller.stamp : {}) } } };
                if (submission && isObj(params) && req.stamp) params = { ...params, stamp: { ...req.stamp, ...(isObj(params.caller) && isObj(params.caller.stamp) ? params.caller.stamp : {}), ...(isObj(params.stamp) ? params.stamp : {}) } };
                return { id: req.id, result: (await this.handle(req.method, params, role, req.method === 'submit' || req.method === 'smoke' ? await readPipePeer(sock) : pipePeer(sock))) ?? null };
              } catch (e) { return { id: req.id, error: { code: 'failed', message: (e as Error).message } }; }
            };
            void respond().then(res => { if (!sock.destroyed) sock.write(JSON.stringify(res) + '\n'); });
          }
        });
      });
      server.once('error', e => { if (oldMask !== null) process.umask(oldMask); reject(e); });
      // A socket file is created with no access for anyone but its owner. Every request needs a token, including on Windows.
      if (process.platform !== 'win32') { try { mkdirSync(dirname(pipe), { recursive: true, mode: 0o700 }); } catch { /* the folder exists */ } }
      server.listen(pipe, () => {
        if (oldMask !== null) { process.umask(oldMask); try { chmodSync(pipe, 0o600); } catch { /* gone already */ } }
        server.off('error', reject); this.server = server; resolve();
      });
    });
  }

  close(): Promise<void> { return new Promise(res => { if (!this.server) return res(); this.server.close(() => res()); for (const s of this.sockets) s.destroy(); }); }
}
