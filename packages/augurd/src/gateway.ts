import { createHash } from 'node:crypto';
import { once } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { DATA_TIERS, type DataTier } from '@augur/core';
import { CHAT_FILE_MAX_MB, costFor, findModel, type ChatModelInfo, type ChatUser, type JobRequest, type RateCard, type RouteConfig } from '@augur/dispatch-protocol';
import { anthropicApi, apiModel, openaiApi } from './adapters/api.js';
import { optStr } from './adapters/util.js';
import { ChatService, processCaller, routeClearance, shownError, type Caller, type ChatDeps } from './chat/service.js';
import { replyTokenCeiling } from './chat/settings.js';
import type { ChatStore } from './chat/store.js';
import { buildEnv } from './env.js';
import { object } from './gateway-anthropic.js';
import { gatewayIdentity, GATEWAY_IDENTITY_HEADER, GATEWAY_MESSAGE_HEADER } from './gateway-identity.js';
import type { GatewayRecord, GatewayStore } from './gateway-store.js';
import { scriptPath } from './paths.js';
import { ENDPOINT_MODES } from './share.js';

const caller = processCaller(scriptPath(import.meta.url, 'gateway-call', './gateway-call.ts'));
const MAX_FILE = CHAT_FILE_MAX_MB * 1048576;
const activities: Record<string, JobRequest['activity']> = {
  '/v1/chat/completions': 'research', '/v1/embeddings': 'embed', '/v1/audio/transcriptions': 'transcribe',
  '/v1/audio/speech': 'speech', '/v1/images/generations': 'generate_images', '/v1/images/edits': 'image_to_image',
};

type Body = Record<string, unknown>;
const count = (value: unknown): number | null => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
const amount = (value: unknown): number | null => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;

export interface GatewayTransport {
  locked(): boolean;
  fail(): void;
  accept(): void;
  read(limit: number): Promise<Buffer | null>;
}

export interface GatewayDeps extends Pick<ChatDeps, 'routes' | 'adapters' | 'policy' | 'usage' | 'log' | 'now' | 'caller'> {
  users: Pick<ChatDeps['users'], 'linkGatewayUser' | 'getUser'>;
  store: Pick<GatewayStore, 'tier' | 'record'>;
  messages: Pick<ChatStore, 'takeGatewayMessage'>;
  identitySecret(): Promise<string | null>;
  rates(): RateCard;
  jsonLimit: number;
}

export function gatewayAdminModels(d: Pick<GatewayDeps, 'routes' | 'adapters' | 'policy' | 'usage'>): ChatModelInfo[] {
  const policy = d.policy();
  return Object.entries(d.routes() ?? {}).flatMap(([route, r]) => {
    const mode = optStr(r.options, 'mode');
    if (r.share || r.adapter !== 'openai-api' || !d.adapters.has(r.adapter) || !mode || mode === 'chat') return [];
    const endpoints = Object.keys(activities).filter(path => ENDPOINT_MODES[path] === mode);
    if (!endpoints.length) return [];
    const reasons = endpoints.map(path => routeClearance(d, route, r, 'public', activities[path]!, true));
    const why = openaiApi.validate(r) ?? (reasons.includes(null) ? null : reasons[0]);
    return [{ route, model: r.model, label: optStr(r.options, 'label') ?? r.model, shape: 'openai', local: false, vision: false,
      tierMax: (policy && findModel(policy, r.model)?.model.dataTier) ?? null, usable: !why, ...(why ? { why } : {}), settings: [] }];
  });
}

export function gatewayError(status: number, message: string, code: string) {
  const type = status === 401 ? 'authentication_error' : status === 403 ? 'permission_error' : status === 429 ? 'rate_limit_error' : status >= 500 ? 'server_error' : 'invalid_request_error';
  return { error: { message, type, param: null, code } };
}

export class Gateway {
  private readonly active = new Set<Promise<void>>();

  constructor(private readonly d: GatewayDeps) {}

  async close(): Promise<void> { await Promise.allSettled(this.active); }

  handle(req: IncomingMessage, res: ServerResponse, path: string, transport: GatewayTransport): Promise<void> {
    const task = this.request(req, res, path, transport).finally(() => this.active.delete(task));
    this.active.add(task);
    return task;
  }

  private refusal(name: string, route: RouteConfig, path: string, user: ChatUser, tier: DataTier, automated: boolean): string | null {
    if (!user.models.includes(name)) return 'This user cannot use that route.';
    const mode = optStr(route.options, 'mode') ?? 'chat';
    if (route.share || (route.adapter !== 'openai-api' && route.adapter !== 'anthropic-api') || !this.d.adapters.has(route.adapter)) return 'That route is unavailable on the gateway.';
    if (mode !== ENDPOINT_MODES[path] || (route.adapter === 'anthropic-api' && mode !== 'chat')) return 'That route does not support this endpoint.';
    const adapter = route.adapter === 'anthropic-api' ? anthropicApi : openaiApi;
    if (adapter.validate(route)) return 'The owner needs to check the route settings.';
    return routeClearance(this.d, name, route, tier, activities[path]!, automated);
  }

  private async request(req: IncomingMessage, res: ServerResponse, path: string, transport: GatewayTransport): Promise<void> {
    const isList = path === '/v1/models';
    if (!isList && !Object.hasOwn(ENDPOINT_MODES, path)) { this.json(res, 404, gatewayError(404, 'No such endpoint.', 'not_found')); return; }
    const started = this.d.now?.() ?? Date.now();
    const row: GatewayRecord = { at: started, person: null, route: null, model: null, provider: null, tier: null, inputTokens: null, outputTokens: null, cachedReadTokens: null, images: null, costUsd: null, outcome: 'refused' };
    const disconnected = new AbortController();
    const abort = () => { if (!res.writableEnded) disconnected.abort(); };
    res.once('close', abort);
    const fail = (status: number, message: string, code: string) => this.json(res, status, gatewayError(status, message, code));
    try {
      const method = isList ? 'GET' : 'POST';
      if (req.method !== method) { res.setHeader('Allow', method); fail(405, `Use ${method}.`, 'method_not_allowed'); return; }
      if (transport.locked()) { res.setHeader('Retry-After', '60'); fail(429, 'Too many wrong tokens. Wait a minute.', 'locked_out'); return; }
      const token = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? '')?.[1];
      const tier = token ? this.d.store.tier(token) : null;
      const forwarded = req.headersDistinct[GATEWAY_IDENTITY_HEADER];
      const secret = tier && forwarded?.length === 1 ? await this.d.identitySecret() : null;
      if (disconnected.signal.aborted) return;
      const identity = secret && forwarded ? gatewayIdentity(forwarded[0]!, secret, started) : null;
      if (!tier || !identity) { transport.fail(); res.setHeader('WWW-Authenticate', 'Bearer'); fail(401, 'A valid gateway key and signed user identity are required.', 'invalid_credentials'); return; }
      const linked = this.d.users.linkGatewayUser(identity.id, identity.email);
      if (!linked) { transport.fail(); fail(403, 'This person is not set up for the Augur gateway.', 'user_not_linked'); return; }
      transport.accept();
      row.person = linked.id;
      const tierFor = (user: ChatUser): DataTier => DATA_TIERS[Math.min(DATA_TIERS.indexOf(tier), DATA_TIERS.indexOf(user.tierCap))]!;
      row.tier = tierFor(linked);
      const messageId = req.headersDistinct[GATEWAY_MESSAGE_HEADER];
      const digest = messageId?.length === 1 && messageId[0]?.trim() ? createHash('sha256').update(messageId[0]).digest('hex') : null;
      // A forwarded identity does not distinguish a foreground call from a background call.
      const automated = true;
      if (isList) {
        const data = Object.entries(this.d.routes() ?? {}).filter(([name, route]) => Object.keys(activities).some(endpoint => !this.refusal(name, route, endpoint, linked, row.tier!, automated)))
          .map(([id]) => ({ id, object: 'model', created: 0, owned_by: 'augur' }));
        row.outcome = 'done';
        this.json(res, 200, { object: 'list', data });
        return;
      }
      const contentType = req.headers['content-type'] ?? '';
      const multipart = /^multipart\/form-data\s*;/i.test(contentType);
      if (path === '/v1/audio/transcriptions' ? !multipart : multipart ? path !== '/v1/images/edits' : !/^application\/json\b/i.test(contentType)) {
        fail(415, 'The endpoint requires a supported request content type.', 'unsupported_media_type'); return;
      }
      const raw = await transport.read(multipart ? MAX_FILE + 1024 : this.d.jsonLimit);
      if (!raw || disconnected.signal.aborted) return;
      let body: Body = {}, model: unknown, wire: Body;
      try {
        if (multipart) {
          const form = await new Response(new Uint8Array(raw), { headers: { 'content-type': contentType } }).formData();
          const models = form.getAll('model');
          model = models.length === 1 ? models[0] : null;
          if (path === '/v1/audio/transcriptions' && !(form.get('file') instanceof File)) { fail(400, 'Send an audio file in the file field.', 'missing_file'); return; }
          if ([...form.values()].some(part => part instanceof File && part.size > MAX_FILE)) { fail(413, 'The uploaded file is too large.', 'body_too_large'); return; }
          wire = { multipart: { contentType, bytes: raw.toString('base64') } };
        } else {
          body = object(JSON.parse(raw.toString('utf8')));
          model = body.model;
          wire = { body };
        }
      } catch { fail(400, 'The request body is invalid.', 'invalid_body'); return; }
      if (typeof model !== 'string' || !model) { fail(400, 'The request needs a model.', 'model_required'); return; }
      if (path === '/v1/chat/completions' && !Array.isArray(body.messages)) { fail(400, 'The request needs a messages array.', 'messages_required'); return; }
      const user = this.d.users.getUser(linked.id);
      if (!user || user.disabled || user.gatewayUserId !== identity.id) { fail(403, 'This person is not set up for the Augur gateway.', 'user_not_linked'); return; }
      row.tier = tierFor(user);
      const routes = this.d.routes(), route = routes && Object.hasOwn(routes, model) ? routes[model] : undefined;
      if (!route) { fail(404, 'No such model.', 'model_not_found'); return; }
      row.route = model; row.model = apiModel(route) ?? route.model; row.provider = route.model.split('/')[0] ?? null;
      const refusal = this.refusal(model, route, path, user, row.tier, automated);
      if (refusal) { fail(403, refusal, 'model_refused'); return; }
      const cap = replyTokenCeiling(route.options?.maxTokens);
      if (path === '/v1/chat/completions' && cap !== undefined) {
        const limit = Math.min(cap, count(body.max_tokens) ?? cap, count(body.max_completion_tokens) ?? cap);
        if (route.adapter === 'openai-api' && (URL.parse(optStr(route.options, 'baseUrl') ?? '')?.hostname === 'api.openai.com' || body.max_completion_tokens !== undefined)) {
          body.max_completion_tokens = limit;
          delete body.max_tokens;
        } else { body.max_tokens = limit; delete body.max_completion_tokens; }
      }
      const day = new Date(started); day.setHours(0, 0, 0, 0);
      if (disconnected.signal.aborted) return;
      if (!this.d.messages.takeGatewayMessage(user.id, day.getTime(), digest, user.dailyMessages)) { fail(429, 'This user has reached the daily message limit.', 'daily_message_limit'); return; }
      row.outcome = 'failed';
      await this.complete(res, disconnected.signal, path, model, route, body, wire, row);
    } catch {
      if (!disconnected.signal.aborted) {
        row.outcome = 'failed';
        this.d.log('A gateway request failed.');
        if (res.headersSent) res.destroy();
        else fail(500, 'The gateway could not finish the request.', 'gateway_error');
      }
    } finally {
      res.off('close', abort);
      if (disconnected.signal.aborted) row.outcome = 'stopped';
      this.d.store.record(row);
    }
  }

  private async complete(res: ServerResponse, signal: AbortSignal, path: string, name: string, route: RouteConfig, body: Body, wire: Body, row: GatewayRecord): Promise<void> {
    const stream = path === '/v1/chat/completions' && body.stream === true;
    const withUsage = object(body.stream_options).include_usage === true;
    const credentials = ChatService.keyArgs(name, route);
    const env = buildEnv(['DBUS_SESSION_BUS_ADDRESS', 'XDG_RUNTIME_DIR', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'NODE_EXTRA_CA_CERTS'], { ...credentials.env, NODE_USE_ENV_PROXY: '1' });
    const handle = (this.d.caller ?? caller)(['--endpoint', path.slice(3), '--shape', route.adapter === 'anthropic-api' ? 'anthropic' : 'openai', '--url', optStr(route.options, 'baseUrl')!, '--model', apiModel(route)!, ...credentials.args, ...ChatService.headers(route), '--timeout-s', String(route.options?.timeoutS ?? 600)], JSON.stringify(wire), env);
    const stop = () => handle.stop();
    signal.addEventListener('abort', stop, { once: true });
    let finished = false;
    try {
      for await (const event of handle.events) {
        if (signal.aborted) return;
        if (event.t === 'error') {
          const detail = typeof event.message === 'string' && /^HTTP \d{3}/.test(event.message) ? shownError({ kind: 'user', user: row.person! }, event.message) : 'The provider could not complete the request.';
          const error = gatewayError(502, detail, 'provider_error');
          if (!res.headersSent) this.json(res, 502, error);
          else if (stream) res.end(`data: ${JSON.stringify(error)}\n\ndata: [DONE]\n\n`);
          else res.destroy();
          return;
        }
        if (event.t === 'done') { finished = true; break; }
        if (event.t === 'binary') {
          const contentType = typeof event.contentType === 'string' && /^(audio\/[\w.+-]+|text\/plain|application\/octet-stream)(?:;[^\r\n]*)?$/i.test(event.contentType) ? event.contentType : 'application/octet-stream';
          res.writeHead(200, { 'Content-Type': contentType, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
        }
        if (event.t === 'bytes' && typeof event.data === 'string') await this.write(res, Buffer.from(event.data, 'base64'), signal);
        if (event.t !== 'chunk' && event.t !== 'json') continue;
        const payload = object(event.body), usage = object(payload.usage);
        if (Object.keys(usage).length) this.usage(row, route, usage);
        if (path.startsWith('/v1/images/') && Array.isArray(payload.data)) row.images = payload.data.length;
        if (path === '/v1/chat/completions' || path === '/v1/embeddings') payload.model = name;
        if (event.t === 'json') { this.json(res, 200, payload); continue; }
        if (!withUsage && Array.isArray(payload.choices) && !payload.choices.length && payload.usage) continue;
        if (!withUsage) delete payload.usage;
        else payload.usage ??= null;
        if (!res.headersSent) res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
        await this.write(res, `data: ${JSON.stringify(payload)}\n\n`, signal);
      }
      if (!finished || !res.headersSent) throw new Error('The reply process ended early.');
      row.outcome = 'done';
      if (!res.writableEnded) res.end(stream ? 'data: [DONE]\n\n' : undefined);
    } finally { signal.removeEventListener('abort', stop); if (!finished && !signal.aborted) stop(); }
  }

  private usage(row: GatewayRecord, route: RouteConfig, value: Body): void {
    row.inputTokens = count(value.prompt_tokens ?? value.input_tokens) ?? row.inputTokens;
    row.outputTokens = count(value.completion_tokens ?? value.output_tokens) ?? row.outputTokens;
    const details = object(value.prompt_tokens_details);
    row.cachedReadTokens = count(details.cached_tokens) ?? row.cachedReadTokens;
    const rate = this.d.rates()[route.model];
    row.costUsd = amount(value.cost ?? value.cost_usd) ?? (rate && row.inputTokens !== null ? costFor(row.inputTokens, row.outputTokens ?? 0, row.cachedReadTokens ?? 0, count(details.cache_write_tokens) ?? 0, rate) : null);
  }

  private async write(res: ServerResponse, data: string | Buffer, signal: AbortSignal): Promise<void> {
    if (!res.write(data)) await once(res, 'drain', { signal });
  }

  private json(res: ServerResponse, status: number, value: unknown): void {
    if (res.destroyed) return;
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    res.end(JSON.stringify(value));
  }
}
