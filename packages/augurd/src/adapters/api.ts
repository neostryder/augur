import { join } from 'node:path';
import type { Adapter, AdapterCapabilities, AttachmentKind, ExtractInput, Extraction, JobRequest, LaunchPlan, PlanContext, RouteConfig, Served, UsageReport } from '@augur/dispatch-protocol';
import { SECRET_NAME, SHARE_BACKUP_NOTICE, headerProblem, stampHeaders, routeSecretName } from '@augur/dispatch-protocol';
import { keyMayGoTo } from '@augur/core';
import { scriptPath } from '../paths.js';
import { keyFileOnly, keyFilePath } from '../secrets.js';
import { optNum, optStr } from './util.js';

const SCRIPT = scriptPath(import.meta.url, 'api-call');
const CAPS: AdapterCapabilities = { permissionRequests: false, sessions: false, reportsUsage: true, sandboxed: false, isolatesWorkspace: false, enforcesReadOnly: true };
const FAILURE_CODES: Record<number, string> = { 72: 'model_not_shared', 73: 'share_unreachable', 74: 'share_server_error', 75: 'gate_closed', 76: 'share_unavailable' };

/**
 * A bare model over HTTP: one prompt in, one text answer out, no tools and no files. It runs as a job like any other, so it can be timed out and cancelled.
 * Route options: `baseUrl`, `model`, `keySource` (`env`, the default, or `store`), `apiKeyEnv` (the environment variable that holds the key, for `env`), `maxTokens`, `timeoutS`,
 * `mode` defaults to chat. Other modes use OpenAI-style endpoints. Access route options name stored credentials so they stay out of the job plan.
 * `cacheTtl` (`5m`, the default, or `1h`, how long an Anthropic-style route keeps the cached part of a prompt that carries the cache-break marker), `headersJson` (extra request headers, never secrets), `requestClass` (`cogitator` sends the source, route, activity and priority class, `none` or nothing sends none) and `maxInput` (the largest prompt, in characters, the supervisor accepts).
 */
/** The priority class a job sends to Cogitator: normal for a person typing at a terminal or an urgent job, low for everything else, so background work never pushes a loaded model out. */
export function requestClass(request: JobRequest): 'low' | 'normal' {
  return request.urgent === true || (request.caller.kind === 'cli' && request.caller.interactive === true) ? 'normal' : 'low';
}

/** What a Cogitator route sends so the gateway can tell Augur's calls from anyone else's: the source, the route, the activity and the priority class. */
export function cogitatorHeaders(request: JobRequest): Record<string, string> {
  return { ...stampHeaders(request.stamp ?? request.caller.stamp ?? {}), 'x-cogitator-source': 'augur', 'x-augur-route': request.route, 'x-cogitator-activity': request.activity, 'x-cogitator-class': requestClass(request) };
}

export function accessArgs(route: RouteConfig): string[] {
  const id = optStr(route.options, 'accessClientIdKey'), secret = optStr(route.options, 'accessClientSecretKey');
  return id && secret ? ['--access-id-key', id, '--access-secret-key', secret] : [];
}

const MODES = ['chat', 'embeddings', 'transcribe', 'speak', 'moderation', 'images'];
const IMAGE_MODELS = new Map([['openai-api/image-fast', 'gpt-image-2.6-flare'], ['openai-api/image-quality', 'gpt-image-2.6-sunburst']]);
const KINDS: Record<string, AttachmentKind[]> = { chat: ['text', 'image'], embeddings: ['text'], transcribe: ['audio'], speak: [], moderation: ['text', 'image'], images: ['image'] };

export function apiModel(route: RouteConfig): string | undefined {
  return optStr(route.options, 'model') ?? (optStr(route.options, 'mode') === 'images' ? IMAGE_MODELS.get(route.model) : undefined);
}

/** The gateway's `x-cogitator-*` headers as the fields a job record keeps. */
export function servedOf(h: Record<string, string>): Served {
  const at = Number(h['chain-position']?.split('/')[0]);
  return { ...(h.host ? { host: h.host } : {}), ...(h.model ? { model: h.model } : {}), ...(Number.isInteger(at) && at >= 0 ? { chainPosition: at } : {}), ...(h.degraded ? { degraded: h.degraded === 'true' || h.degraded === '1' } : {}) };
}

function make(id: string, shape: 'openai' | 'anthropic'): Adapter {
  return {
    id, transport: 'api', capabilities: CAPS, envAllow: ['DBUS_SESSION_BUS_ADDRESS', 'XDG_RUNTIME_DIR'],
    attachmentKinds(route: RouteConfig) { return KINDS[optStr(route.options, 'mode') ?? 'chat'] ?? []; },
    validate(route: RouteConfig) {
      if (!optStr(route.options, 'baseUrl')) return 'route option baseUrl is required';
      const base = optStr(route.options, 'baseUrl') as string;
      if (!keyMayGoTo(base)) return 'baseUrl must start with https://, or with http:// for this computer or a machine on the home network only, since the key is sent with every request';
      if (!apiModel(route)) return 'route option model is required';
      const source = optStr(route.options, 'keySource') ?? 'env';
      if (source !== 'env' && source !== 'store') return 'keySource must be env or store';
      if (source === 'env' && !optStr(route.options, 'apiKeyEnv')) return 'route option apiKeyEnv (the environment variable that holds the key) is required';
      const mode = optStr(route.options, 'mode');
      if (mode !== undefined && !MODES.includes(mode)) return 'mode must be chat, embeddings, transcribe, speak, moderation, or images';
      if (mode !== undefined && mode !== 'chat' && shape === 'anthropic') return 'an Anthropic-style route can only chat';
      const size = route.options?.imageSize;
      if (size !== undefined && !(typeof size === 'string' && /^(auto|[1-9][0-9]*x[1-9][0-9]*)$/.test(size))) return 'imageSize must be auto or WIDTHxHEIGHT';
      const quality = route.options?.imageQuality;
      if (quality !== undefined && !(typeof quality === 'string' && ['low', 'medium', 'high', 'xhigh', 'max', 'auto'].includes(quality))) return 'imageQuality must be low, medium, high, xhigh, max or auto';
      const count = route.options?.imageCount;
      if (count !== undefined && !(typeof count === 'number' && Number.isInteger(count) && count >= 1 && count <= 4)) return 'imageCount must be a whole number from 1 to 4';
      const format = route.options?.imageFormat;
      if (format !== undefined && !(typeof format === 'string' && ['png', 'jpeg', 'webp'].includes(format))) return 'imageFormat must be png, jpeg or webp';
      for (const k of ['maxImageMb', 'maxAudioMb']) { const v = route.options?.[k]; if (v !== undefined && !(typeof v === 'number' && v > 0)) return `${k} must be a number of megabytes above zero`; }
      const idKey = route.options?.accessClientIdKey, secretKey = route.options?.accessClientSecretKey;
      if (idKey !== undefined || secretKey !== undefined) {
        if (typeof idKey !== 'string' || typeof secretKey !== 'string' || !SECRET_NAME.test(idKey) || !SECRET_NAME.test(secretKey)) return 'Access needs two key store names in provider.field form.';
        if (!route.share && [idKey, secretKey].some(name => name.startsWith('cogitator-share.'))) return 'Share credentials belong to the share provider.';
      }
      const headers = optStr(route.options, 'headersJson');
      if (headers !== undefined) { const bad = headerProblem(headers); if (bad) return bad; }
      const ttl = optStr(route.options, 'cacheTtl');
      if (ttl !== undefined && ttl !== '5m' && ttl !== '1h') return 'cacheTtl must be 5m or 1h, or left out';
      if (ttl !== undefined && shape !== 'anthropic') return 'cacheTtl applies to an Anthropic-style route only';
      const cls = optStr(route.options, 'requestClass');
      if (cls !== undefined && cls !== 'cogitator' && cls !== 'none') return 'requestClass must be cogitator or none, or left out';
      const max = route.options?.maxInput;
      if (max !== undefined && !(typeof max === 'number' && Number.isInteger(max) && max > 0)) return 'maxInput must be a whole number of characters above zero';
      return null;
    },
    plan(request: JobRequest, route: RouteConfig, ctx: PlanContext): LaunchPlan {
      const mode = optStr(route.options, 'mode') ?? 'chat', files = ctx.attachments ?? [];
      if ((request.tools !== 'read' && request.tools !== 'none') || request.output !== 'text_only') throw new Error(mode === 'images' ? 'an images route returns file names. Use tools none or read and output text_only.' : 'an API route returns text only. Use tools none or read and output text_only.');
      if (request.activity === 'embed' !== (mode === 'embeddings')) throw new Error(mode === 'embeddings' ? 'an embeddings route takes only the embed activity.' : 'the embed activity needs a route whose mode is embeddings.');
      if (request.activity === 'transcribe' !== (mode === 'transcribe')) throw new Error(mode === 'transcribe' ? 'a transcribe route takes only the transcribe activity.' : 'the transcribe activity needs a route whose mode is transcribe.');
      if (request.activity === 'speech' !== (mode === 'speak')) throw new Error(mode === 'speak' ? 'a speak route takes only the speech activity.' : 'the speech activity needs a route whose mode is speak.');
      if (request.activity === 'moderate' !== (mode === 'moderation')) throw new Error(mode === 'moderation' ? 'a moderation route takes only the moderate activity.' : 'the moderate activity needs a route whose mode is moderation.');
      if ((request.activity === 'generate_images' || request.activity === 'image_to_image') !== (mode === 'images')) throw new Error(mode === 'images' ? 'an images route takes only the generate_images or image_to_image activities.' : 'the generate_images and image_to_image activities need a route whose mode is images.');
      if (mode === 'images' && files.some(f => f.kind !== 'image')) throw new Error('an images route takes only image attachments.');
      if (request.activity === 'generate_images' && files.length) throw new Error('generate_images takes no attachments.');
      if (request.activity === 'image_to_image' && !files.length) throw new Error('image_to_image needs at least one image attachment.');
      if (mode === 'transcribe' && files.filter(f => f.kind === 'audio').length !== 1) throw new Error('transcribe takes exactly one audio file.');
      const baseUrl = optStr(route.options, 'baseUrl');
      if (!baseUrl || !keyMayGoTo(baseUrl)) throw new Error(`Route ${request.route} has a missing or invalid baseUrl option. Set baseUrl to a valid URL in the route's options.`);
      const o = route.options, share = route.share !== undefined;
      const priority = route.share?.priority === 'low' ? 'low' : requestClass(request);
      const gateway = share ? { 'x-cogitator-source': 'augur', 'x-cogitator-activity': request.activity, 'x-cogitator-class': priority }
        : optStr(o, 'requestClass') === 'cogitator' ? cogitatorHeaders(request) : {};
      const headers = { ...gateway, ...JSON.parse(optStr(o, 'headersJson') ?? '{}') as Record<string, string> };
      const access = accessArgs(route);
      const args = [SCRIPT, '--shape', shape, '--url', optStr(o, 'baseUrl') as string, '--model', apiModel(route) as string,
        ...(optStr(o, 'keySource') === 'store'
          ? ['--key-name', share ? route.share!.keyName : routeSecretName(request.route)]
          : ['--key-env', optStr(o, 'apiKeyEnv') as string]),
        ...access,
        ...(!share && (optStr(o, 'keySource') === 'store' || access.length) ? ['--key-file', keyFilePath(), ...(keyFileOnly() ? ['--key-file-only'] : [])] : []),
        ...(share ? ['--share'] : []),
        ...(route.share?.fallback && request.failover !== false ? ['--share-grant-kind', request.route === apiModel(route) ? 'model' : 'role'] : []),
        ...(shape === 'anthropic' && route.model.startsWith('claude-api/') && new URL(optStr(o, 'baseUrl') as string).origin === 'https://api.anthropic.com' ? ['--fallback-key-name', 'claude-api.apiKey', ...(optStr(o, 'keySource') !== 'store' ? ['--key-file', keyFilePath(), ...(keyFileOnly() ? ['--key-file-only'] : [])] : [])] : []),
        ...(headers ? ['--headers-json', JSON.stringify(headers)] : []),
        ...(mode !== 'chat' ? ['--mode', mode] : []), ...(files.length ? ['--attachments-json', JSON.stringify(files.map(f => ({ path: f.path, kind: f.kind })))] : []),
        ...(mode === 'embeddings' ? ['--result-file', join(ctx.jobDir, 'vectors.json')] : []),
        ...(mode === 'speak' ? ['--result-file', join(ctx.jobDir, 'speech.wav')] : []),
        ...(mode === 'images' ? ['--result-dir', ctx.jobDir, '--image-size', optStr(o, 'imageSize') ?? '1024x1024', '--image-quality', optStr(o, 'imageQuality') ?? 'auto', '--image-count', String(optNum(o, 'imageCount') ?? 1), '--image-format', optStr(o, 'imageFormat') ?? 'png'] : []),
        ...(shape === 'anthropic' && optStr(o, 'cacheTtl') ? ['--cache-ttl', optStr(o, 'cacheTtl') as string] : []),
        '--max-tokens', String(optNum(o, 'maxTokens') ?? 4096), '--timeout-s', String(optNum(o, 'timeoutS') ?? request.timeoutS ?? (mode === 'images' ? 300 : 900))];
      return { command: process.execPath, args, cwd: request.cwd, env: {}, stdin: ctx.prompt };
    },
    extract(input: ExtractInput): Extraction {
      type Out = { share?: boolean; answer?: string; usage?: Omit<UsageReport, 'source'> | null; served?: Record<string, string> };
      let r: Out | null;
      try { r = JSON.parse(input.stdout) as Out; } catch { r = null; }
      if (!r) {
        const failure = input.stderr.trim().split(String.fromCharCode(10)).pop() || 'the API call returned no result';
        const failureCode = FAILURE_CODES[input.exitCode ?? 0];
        return { answer: null, usage: null, failure, ...(failureCode || [70, 71].includes(input.exitCode ?? 0) ? { failureReason: failure } : {}), ...(failureCode ? { failureCode } : {}) };
      }
      const served = r.served ? servedOf(r.served) : null;
      return { answer: r.answer?.trim() || null, usage: r.usage ? { ...r.usage, source: 'reported' } : null, ...(served ? { served } : {}), ...(r.share && served?.degraded ? { notice: SHARE_BACKUP_NOTICE } : {}) };
    },
  };
}

export const openaiApi = make('openai-api', 'openai');
export const anthropicApi = make('anthropic-api', 'anthropic');
