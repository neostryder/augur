import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { DATA_TIERS, termRegex, type DataTier } from '@augur/core';
import { costFor, findModel, rank, type Rate, type RouteConfig } from '@augur/dispatch-protocol';
import { privateTerms } from '@augur/decision';
import { buildEnv } from './env.js';
import { apiModel, anthropicApi, openaiApi } from './adapters/api.js';
import { optStr } from './adapters/util.js';
import { ChatService, routeClearance, type Caller, type ChatDeps } from './chat/service.js';
import { scriptPath } from './paths.js';
import { object } from './gateway-anthropic.js';
import { gatewayError } from './gateway.js';
import { claudeResponses } from './codex-responses.js';
import type { GatewayRecord, GatewayStore } from './gateway-store.js';

const AUTO = 'augur-auto';
const ACTIVITY = 'write_code';
const MAX_REQUEST = 4 * 1024 * 1024;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const numeric = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;

interface ProviderRoute { wire: 'claude' | 'responses'; automatic: boolean; upstreamModel?: string; rate?: Rate }
export interface CodexProviderConfig {
  port: number;
  tier: DataTier;
  dailyUsd: number;
  dailyRequests: number;
  contextTokens: number;
  outputTokens: number;
  routes: Record<string, ProviderRoute>;
}

export function codexProviderConfig(raw: unknown): CodexProviderConfig {
  const v = object(raw), routes: Record<string, ProviderRoute> = Object.create(null);
  const range = (x: unknown, min: number, max: number): x is number => typeof x === 'number' && Number.isFinite(x) && x >= min && x <= max;
  const integer = (x: unknown, min: number, max: number): x is number => range(x, min, max) && Number.isInteger(x);
  if (!integer(v.port, 1024, 65535) || !DATA_TIERS.includes(v.tier as DataTier) ||
      !range(v.dailyUsd, 0, 1000) || !integer(v.dailyRequests, 1, 10000) ||
      !integer(v.contextTokens, 1024, 262144) || !integer(v.outputTokens, 128, 32768) || v.outputTokens >= v.contextTokens) {
    throw new Error('Check the Codex provider port, data tier, request and spend limits, and context and output sizes.');
  }
  for (const [name, value] of Object.entries(object(v.routes))) {
    const route = object(value), rate = object(route.rate);
    if (!/^[a-z0-9][a-z0-9._/-]{0,120}$/i.test(name) || name === AUTO || (route.wire !== 'claude' && route.wire !== 'responses')) {
      throw new Error('Each Codex route needs a route ID and a claude or responses wire mode.');
    }
    let price: Rate | undefined;
    if (route.rate !== undefined) {
      if (typeof route.upstreamModel !== 'string' || !route.upstreamModel.trim()) throw new Error('Check the upstream model for the configured rates.');
      if (!range(rate.inputPerM, 0, 100000) || !range(rate.outputPerM, 0, 100000)) throw new Error('The route needs input and output prices per million tokens.');
      price = { inputPerM: rate.inputPerM, outputPerM: rate.outputPerM };
    }
    if (route.automatic !== undefined && typeof route.automatic !== 'boolean') throw new Error('Set automatic to true or false for each route.');
    routes[name] = { wire: route.wire, automatic: route.automatic === true, ...(typeof route.upstreamModel === 'string' ? { upstreamModel: route.upstreamModel } : {}), ...(price ? { rate: price } : {}) };
  }
  if (!Object.keys(routes).length) throw new Error('Enable at least one Codex provider route.');
  return { port: v.port, tier: v.tier as DataTier, dailyUsd: v.dailyUsd, dailyRequests: v.dailyRequests,
    contextTokens: v.contextTokens, outputTokens: v.outputTokens, routes };
}

export function codexProviderAuth(ownerCapability: string, port: number): string {
  if (ownerCapability.length < 32) throw new Error('Start Augur to initialize its local credentials.');
  return createHmac('sha256', ownerCapability).update(`Augur local Codex provider v1:${port}`).digest('base64url');
}

export function codexProviderProof(capability: string, challenge: string): string {
  return createHmac('sha256', capability).update('Augur Codex readiness v1:' + challenge).digest('base64url');
}

interface CodexProviderDeps extends Pick<ChatDeps, 'routes' | 'policy' | 'usage'> {
  config(): CodexProviderConfig;
  auth(): string;
  rates(): Record<string, Rate>;
  store: GatewayStore;
  caller: Caller;
  now?: () => number;
}

async function readBody(req: IncomingMessage, cap: number): Promise<string> {
  const stated = Number(req.headers['content-length']);
  if (Number.isFinite(stated) && stated > cap) throw new Error('Request too large.');
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req) {
    const data = Buffer.from(chunk);
    bytes += data.length;
    if (bytes > cap) throw new Error('Request too large.');
    chunks.push(data);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function threadKey(req: IncomingMessage): string | null {
  const value = req.headers['thread-id'];
  return typeof value === 'string' && uuid.test(value) ? hash(value.toLowerCase()) : null;
}

function catalogModel(slug: string, name: string, context: number, priority: number): Record<string, unknown> {
  return { slug, display_name: name, description: 'Augur backup provider', base_instructions: 'Complete the user task. Keep tool calls scoped to the task.',
    supported_reasoning_levels: [], shell_type: 'shell_command', visibility: 'list', supported_in_api: true, priority,
    support_verbosity: false, context_window: context, supports_search_tool: false,
    truncation_policy: { mode: 'tokens', limit: Math.floor(context * 0.8) }, experimental_supported_tools: [], input_modalities: ['text', 'image'] };
}

const same = (left: string, right: string): boolean => {
  const a = Buffer.from(left), b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
};

const upstreamFields = new Set(['model', 'input', 'instructions', 'tools', 'tool_choice', 'parallel_tool_calls',
  'max_output_tokens', 'stream', 'store', 'reasoning', 'text']);
const clientTools = (tools: unknown[]): boolean => tools.every(value => {
  const tool = object(value);
  return tool.type === 'function' || tool.type === 'custom' ||
    (tool.type === 'namespace' && Array.isArray(tool.tools) && tool.tools.every(child => ['function', 'custom'].includes(String(object(child).type))));
});

export function localCodexProvider(d: CodexProviderDeps) {
  const startupPort = d.config().port;
  const available = (config: CodexProviderConfig) => Object.entries(config.routes).flatMap(([name, settings]) => {
    const route = d.routes()?.[name];
    const expected = settings.wire === 'claude' ? anthropicApi : openaiApi;
    if (!route || route.share || route.budget || route.adapter !== expected.id || expected.validate(route) ||
        (optStr(route.options, 'mode') ?? 'chat') !== 'chat' ||
        (settings.upstreamModel && settings.upstreamModel !== apiModel(route))) return [];
    const policy = d.policy();
    if (!policy || findModel(policy, route.model)?.model.output !== 'write_files') return [];
    const rate = settings.rate ?? (d.rates()[route.model]);
    if (!rate || routeClearance(d, name, route, config.tier, ACTIVITY)) return [];
    const url = new URL(optStr(route.options, 'baseUrl')!);
    if (url.protocol === 'http:' && !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) return [];
    if (url.port === String(startupPort) && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) return [];
    return [{ name, route, wire: settings.wire, rate, automatic: settings.automatic }];
  });
  const automatic = (options: ReturnType<typeof available>) => {
    const policy = d.policy();
    if (!policy) return [];
    const eligible = rank(policy, d.usage(), { activity: ACTIVITY, dataTier: d.config().tier, caller: 'automated' });
    return eligible.ranking.flatMap(pick => options.filter(option => option.automatic && option.route.model === pick.model &&
      routeClearance(d, option.name, option.route, d.config().tier, ACTIVITY, true) === null));
  };

  async function request(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const config = d.config();
    const json = (status: number, body: unknown) => {
      if (res.destroyed) return;
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(body));
    };
    const fail = (status: number, message: string, code: string) => json(status, gatewayError(status, message, code));
    if (config.port !== startupPort) return fail(503, 'Restart the Codex provider to use the new port.', 'port_changed');
    if (req.headers.host !== `127.0.0.1:${startupPort}` || req.headers.origin !== undefined || req.headers['sec-fetch-site'] !== undefined) {
      return fail(403, 'The provider accepts local native clients.', 'local_client_required');
    }
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const pathname = url.pathname;
    if (req.method === 'GET' && pathname === '/ready') {
      const challenge = url.searchParams.get('challenge');
      if (!challenge || !/^[A-Za-z0-9_-]{32,64}$/.test(challenge) || url.searchParams.size !== 1) return fail(400, 'Invalid readiness challenge.', 'invalid_challenge');
      return json(200, { proof: codexProviderProof(d.auth(), challenge) });
    }
    if (!same(req.headers.authorization ?? '', 'Bearer ' + d.auth())) return fail(401, 'The Codex provider authorization is invalid.', 'invalid_credentials');
    const options = available(config);
    if (req.method === 'GET' && pathname === '/v1/models') {
      const models = options.map((option, index) => catalogModel(option.name,
        optStr(option.route.options, 'label') ?? option.route.model, config.contextTokens, index + 1));
      if (automatic(options).length) models.unshift(catalogModel(AUTO, 'Augur Auto', config.contextTokens, 0));
      return json(200, { models, object: 'list', data: models.map(model => ({ id: model.slug, object: 'model', owned_by: 'augur' })) });
    }
    if (req.method !== 'POST' || pathname !== '/v1/responses') return fail(404, 'Use the Codex Responses endpoint.', 'not_found');
    if (!/^application\/json\b/i.test(req.headers['content-type'] ?? '')) return fail(415, 'Send a JSON request.', 'invalid_content_type');
    let raw: string, body: Record<string, unknown>;
    try { raw = await readBody(req, MAX_REQUEST); body = object(JSON.parse(raw)); }
    catch { return fail(400, 'The request is invalid or too large.', 'invalid_body'); }
    const requested = body.model;
    if (typeof requested !== 'string' || body.stream !== true || (typeof body.input !== 'string' && !Array.isArray(body.input)) ||
        body.background || body.previous_response_id || body.conversation) {
      return fail(400, 'Use a foreground stream with the conversation in the request.', 'unsupported_request');
    }
    const studentContext = termRegex('ferpa|student records?|student grades?|student submissions?|class roster', privateTerms());
    const conversation = Array.isArray(body.input)
      ? body.input.filter(value => !['developer', 'system'].includes(String(object(value).role)))
      : body.input;
    if (config.tier !== 'regulated' && studentContext.test(JSON.stringify(conversation))) {
      return fail(403, 'The request needs a higher data tier than this profile allows.', 'data_tier_too_high');
    }
    const thread = threadKey(req);
    if (requested === AUTO && !thread) return fail(400, 'Augur Auto requires a Codex thread ID.', 'thread_required');
    const pinned = thread && d.store.codexRoute(thread);
    const pin = (candidate: typeof options[number]) => hash(JSON.stringify([
      candidate.name, candidate.route.model, apiModel(candidate.route), optStr(candidate.route.options, 'baseUrl'), candidate.wire,
    ]));
    const selected = requested === AUTO
      ? automatic(options).find(candidate => !pinned || pin(candidate) === pinned)
      : options.find(candidate => candidate.name === requested && (!pinned || pin(candidate) === pinned));
    if (!selected) return fail(403, 'The chosen route is unavailable for this thread and profile.', 'route_unavailable');
    const route = selected.route, choice = body.tool_choice;
    if (body.tools !== undefined && !Array.isArray(body.tools)) return fail(400, 'Tool definitions must be an array.', 'invalid_tools');
    const supplied = Array.isArray(body.tools) ? body.tools : [];
    const tools = supplied.filter(tool => !['web_search', 'web_search_preview'].includes(String(object(tool).type)));
    if (!clientTools(tools) ||
        (choice && typeof choice === 'object' && ['web_search', 'web_search_preview'].includes(String(object(choice).type)))) {
      return fail(400, 'Use Codex client tools on this provider.', 'unsupported_tool');
    }
    if (tools.length !== supplied.length) {
      if (typeof body.instructions !== 'string' && body.instructions !== undefined) return fail(400, 'Instructions must be text.', 'invalid_body');
      body.instructions = [body.instructions, 'Provider web search is unavailable in this thread. Use available client tools if appropriate.'].filter(Boolean).join('\n\n');
    }
    body.tools = tools;
    const configuredMax = numeric(route.options?.maxTokens);
    const output = Math.min(configuredMax || config.outputTokens, config.outputTokens, numeric(body.max_output_tokens) || config.outputTokens);
    body.max_output_tokens = output;
    body.store = false;
    body = Object.fromEntries(Object.entries(body).filter(([field]) => upstreamFields.has(field)));
    if (selected.wire === 'claude') {
      try { claudeResponses(body); } catch { return fail(400, 'The selected route cannot translate the request.', 'unsupported_request'); }
    } else if (Array.isArray(body.input) && body.input.some(item => Array.isArray(object(item).content) &&
      (object(item).content as unknown[]).some(part => object(part).type === 'input_image' &&
        !/^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+$/i.test(String(object(part).image_url ?? ''))))) {
      return fail(400, 'Supply images inline.', 'unsupported_image');
    }
    // Byte length bounds text conservatively and charges inline images against the full configured context.
    if (Buffer.byteLength(raw) > config.contextTokens - output) {
      return fail(413, 'The input exceeds this backup profile context limit. Start a shorter continuation.', 'context_limit');
    }
    const requestId = hash(JSON.stringify([thread, req.headers['x-codex-turn-metadata'] ?? '', selected.name, body]));
    const inputPrice = Math.max(selected.rate.inputPerM, selected.rate.cachedWritePerM ?? 0, selected.rate.cachedReadPerM ?? 0);
    const reservation = (config.contextTokens * inputPrice + output * selected.rate.outputPerM) / 1_000_000;
    const refusal = d.store.reserveCodex(requestId, thread, pin(selected), reservation, config.dailyUsd, config.dailyRequests);
    if (refusal) return fail(refusal === 'daily_limit' ? 429 : 409,
      refusal === 'daily_limit' ? 'The Codex backup daily limit has been reached.' :
        refusal === 'route_changed' ? 'The thread route has changed. Start a new continuation.' :
        'This request already reached the gateway. Check the turn before retrying.', refusal);
    const policy = d.policy();
    const model = policy && findModel(policy, route.model);
    const row: GatewayRecord = { at: d.now?.() ?? Date.now(), person: 'codex-local', route: selected.name, model: route.model,
      provider: model?.provider ?? route.model.split('/')[0]!, tier: config.tier, inputTokens: null, outputTokens: null,
      cachedReadTokens: null, images: null, costUsd: null, outcome: 'failed' };
    const keys = ChatService.keyArgs(selected.name, route);
    const handle = d.caller(['--endpoint', '/responses', '--shape', selected.wire === 'claude' ? 'anthropic' : 'openai',
      '--url', optStr(route.options, 'baseUrl')!, '--model', apiModel(route)!, ...keys.args, ...ChatService.headers(route),
      '--timeout-s', String(route.options?.timeoutS ?? 600)], JSON.stringify({ body }),
      buildEnv(['XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'NODE_EXTRA_CA_CERTS'],
        { ...keys.env, NODE_USE_ENV_PROXY: '1' }));
    const abort = new AbortController();
    const stop = () => { if (!res.writableEnded) { abort.abort(); handle.stop(); } };
    res.once('close', stop);
    try {
      for await (const item of handle.events) {
        if (abort.signal.aborted || item.t === 'done') break;
        if (item.t === 'error') {
          const code = /^HTTP (401|403|429):/.exec(String(item.message))?.[1];
          if (!res.headersSent) fail(code ? Number(code) : 502, 'The selected provider could not complete the request.', 'provider_error');
          else res.destroy();
          return;
        }
        if (item.t !== 'chunk') continue;
        const event = object(item.body), type = event.type;
        if (typeof type !== 'string' || !/^[a-z_]+(?:\.[a-z_]+)+$/.test(type)) continue;
        const response = object(event.response), usage = object(response.usage);
        if (type === 'response.completed' || type === 'response.incomplete') {
          row.inputTokens = numeric(usage.input_tokens);
          row.outputTokens = numeric(usage.output_tokens);
          const details = object(usage.input_tokens_details);
          row.cachedReadTokens = numeric(details.cached_tokens);
          if (row.inputTokens !== null && row.outputTokens !== null) {
            row.costUsd = costFor(row.inputTokens, row.outputTokens, row.cachedReadTokens ?? 0, numeric(details.cache_write_tokens) ?? 0, selected.rate);
            if (row.costUsd !== null) d.store.settleCodex(requestId, row.costUsd);
          }
          row.outcome = 'done';
        }
        if (!res.headersSent) res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
        if (!res.write(`event: ${type}\ndata: ${JSON.stringify(event)}\n\n`)) await once(res, 'drain', { signal: abort.signal });
      }
      if (row.outcome === 'done') res.end();
      else if (!abort.signal.aborted) {
        if (res.headersSent) res.destroy();
        else fail(502, 'The provider stream ended before a result.', 'provider_error');
      }
    } finally {
      res.off('close', stop);
      if (row.outcome !== 'done') handle.stop();
      if (abort.signal.aborted) row.outcome = 'stopped';
      d.store.record(row);
    }
  }

  return createServer((req, res) => { void request(req, res).catch(() => {
    if (res.headersSent || res.destroyed) { res.destroy(); return; }
    res.writeHead(500, { 'Content-Type': 'application/json' }).end(JSON.stringify(gatewayError(500, 'The Codex backup could not finish the request.', 'gateway_error')));
  }); });
}

export const codexGatewayWorker = scriptPath(import.meta.url, 'gateway-call', './gateway-call.ts');
