import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { buildPolicyFile, cogitatorEntry, emptyPolicy, keyMayGoTo, resolveModel, resolveThresholds } from '@augur/core';
import type { ActivityId, PolicyFile, ResolvedModel, WeightLevel } from '@augur/core';
import type { RouteConfig, ShareChanges, ShareCommand, ShareGrant, ShareRequest, ShareResult, ShareStatus } from '@augur/dispatch-protocol';
import type { RouteFile } from './home-files.js';
import type { KeyStore } from './keystore.js';

type Raw = Record<string, unknown>;
type Mode = 'chat' | 'embeddings' | 'transcribe' | 'speak' | 'images';

const PROVIDER = 'cogitator-share';
const API = '/v1/cogitator';
const ME = API + '/share/me';
const CAPABILITIES = API + '/capabilities';
const REQUESTS = API + '/share/requests';
const REDEEM = API + '/share/redeem';
const INVALID_INVITE = 'That share code is invalid, expired, or already used.';
const REVOKED = 'This share device was revoked or its credentials were refused.';
const SHARE_ID = /^[a-f0-9]{32}$/;
const obj = (value: unknown): Raw => typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Raw : {};
const rows = (value: unknown): Raw[] => Array.isArray(value) ? value.map(obj) : [];
const text = (value: unknown, max = 160): string => typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f-\x9f]/g, '').slice(0, max) : '';
const target = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && Buffer.byteLength(value) <= 256
  && value === value.trim() && !value.startsWith('--') && !/[\p{Cc}\p{Cf}]/u.test(value);
const credential = (value: unknown): value is string => typeof value === 'string' && /^[!-~]{1,4096}$/.test(value);
const newChanges = (): ShareChanges => ({ added: [], removed: [], skipped: [] });

interface ShareProvider {
  type: typeof PROVIDER;
  id: string;
  url: string;
  person: string;
  device: string;
  access: boolean;
  revoked?: boolean;
}

type CredentialRef = Pick<ShareProvider, 'id' | 'access'>;
interface Secrets { key: string; accessId?: string; accessSecret?: string }
interface Snapshot { person: string; device: string; grants: ShareStatus[]; capabilities: Raw }

function origin(value: string): string | null {
  const url = URL.parse(value);
  if (!url || url.username || url.password || url.search || url.hash || !['/', '/v1', '/v1/'].includes(url.pathname)) return null;
  return keyMayGoTo(url.href) ? url.origin : null;
}

function inviteOrigin(code: string): string {
  const encoded = /^cgs1\.([A-Za-z0-9_-]{1,512})\.[A-Za-z0-9_-]{1,512}$/.exec(code)?.[1];
  if (!encoded) throw new Error(INVALID_INVITE);
  const host = Buffer.from(encoded, 'base64url').toString('utf8');
  if (/^https?:\/\//.test(host)) {
    const url = origin(host);
    if (!url) throw new Error(INVALID_INVITE);
    return url;
  }
  const url = /^[A-Za-z0-9.:[\]-]+$/.test(host) ? origin('https://' + host) : null;
  if (!url) throw new Error(INVALID_INVITE);
  const parsed = new URL(url);
  return ['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname) ? 'http://' + host : url;
}

function parseRegistry(value: string | null): Raw {
  let raw: unknown;
  try { raw = JSON.parse(value ?? '{}'); }
  catch { throw new Error('The routes file is invalid.'); }
  const registry = obj(raw);
  if (registry !== raw || (registry.routes !== undefined && obj(registry.routes) !== registry.routes)) throw new Error('The routes file is invalid.');
  return registry;
}

function readProvider(raw: Raw): ShareProvider | null {
  const p = obj(raw.cogitatorShare);
  if (p.type !== PROVIDER || typeof p.id !== 'string' || !SHARE_ID.test(p.id) || typeof p.url !== 'string' || origin(p.url) !== p.url
    || typeof p.person !== 'string' || typeof p.device !== 'string' || typeof p.access !== 'boolean') return null;
  return { type: PROVIDER, id: p.id, url: p.url, person: p.person, device: p.device, access: p.access, ...(p.revoked === true ? { revoked: true } : {}) };
}

function secretNames(share: CredentialRef) {
  const prefix = PROVIDER + '.k' + share.id;
  return { key: prefix, id: prefix + '_id', secret: prefix + '_secret' };
}

function retiredCredentials(registry: Raw): CredentialRef[] {
  return rows(registry.cogitatorShareCleanup).flatMap(row =>
    typeof row.id === 'string' && SHARE_ID.test(row.id) && typeof row.access === 'boolean' ? [{ id: row.id, access: row.access }] : []);
}

function owns(raw: unknown, share: ShareProvider | null): boolean {
  return share !== null && obj(raw).shareOwner === share.id;
}

export function shareRoute(registry: Raw, name: string, raw: Raw): Pick<RouteConfig, 'share' | 'options'> | null {
  const p = readProvider(registry);
  if (!p || p.revoked || !owns(raw, p) || raw.adapter !== 'openai-api') return null;
  const options = obj(raw.options), names = secretNames(p);
  if (!target(options.model) || !isMode(options.mode) || (name !== options.model && name !== PROVIDER + '-' + options.model)) return null;
  return {
    share: { keyName: names.key, priority: raw.sharePriority === 'normal' ? 'normal' : 'low',
      ...(target(raw.shareFallback) && raw.shareFallback !== name ? { fallback: raw.shareFallback } : {}) },
    options: { baseUrl: p.url + '/v1', model: options.model, mode: options.mode, keySource: 'store', requestClass: 'cogitator',
      ...(p.access ? { accessClientIdKey: names.id, accessClientSecretKey: names.secret } : {}) },
  };
}

export const ENDPOINT_MODES: Readonly<Record<string, Mode>> = {
  '/v1/chat/completions': 'chat', '/v1/embeddings': 'embeddings', '/v1/audio/transcriptions': 'transcribe',
  '/v1/audio/speech': 'speak', '/v1/images/generations': 'images', '/v1/images/edits': 'images',
};
const ROLE_MODES: Record<string, Mode> = {
  chat: 'chat', vision: 'chat', reason: 'chat', summarize: 'chat', embeddings: 'embeddings', embed: 'embeddings',
  transcribe: 'transcribe', diarize: 'transcribe', speak: 'speak', images: 'images',
};
const isMode = (mode: unknown): mode is Mode => typeof mode === 'string' && Object.values(ENDPOINT_MODES).includes(mode as Mode);

function modeOf(grant: ShareGrant, caps: Raw): Mode | undefined {
  const entries = rows(grant.kind === 'role' ? caps.roles : caps.models);
  const entry = entries.find(row => row.id === grant.id);
  if (grant.kind === 'role' && Object.hasOwn(ROLE_MODES, grant.id)) return ROLE_MODES[grant.id];
  const catalog = cogitatorEntry(grant.id, grant.kind === 'role');
  const media = rows(caps.media).some(row => {
    const output = obj(row.modalities).output;
    return row.model === grant.id && Array.isArray(output) && output.includes('image');
  });
  if (media || catalog?.kind === 'image generation') return 'images';
  if (typeof entry?.endpoint === 'string' && Object.hasOwn(ENDPOINT_MODES, entry.endpoint)) return ENDPOINT_MODES[entry.endpoint];
  if (catalog?.kind === 'embedding') return 'embeddings';
  if (catalog?.kind === 'speech-to-text' || catalog?.kind === 'diarization') return 'transcribe';
  return entry || catalog ? 'chat' : undefined;
}

const CHAT_ACTIVITIES: ActivityId[] = ['research', 'reason_critique', 'draft_prose', 'summarize_extract', 'long_context', 'bulk_tagging', 'typed_decisions', 'read_images', 'translate', 'write_code', 'review_code'];
const ACTIVITIES: Record<Mode, ActivityId[]> = { chat: CHAT_ACTIVITIES, embeddings: ['embed'], transcribe: ['transcribe'], speak: ['speech'], images: ['generate_images', 'image_to_image'] };

export function withSharePolicy(policy: PolicyFile | null, routes: Record<string, RouteConfig> | null): PolicyFile | null {
  const managed = Object.values(routes ?? {}).filter(route => route.share);
  if (!managed.length) return policy;
  const base = policy ?? buildPolicyFile(emptyPolicy(), []);
  const models: Record<string, ResolvedModel> = { ...base.providers[PROVIDER]?.models };
  for (const route of managed) {
    const mode = route.options?.mode, id = route.options?.model;
    if (!isMode(mode) || typeof id !== 'string') continue;
    const saved = Object.values(base.providers).find(provider => Object.hasOwn(provider.models, route.model))?.models[route.model];
    const model = saved ?? resolveModel(PROVIDER, {}, { id, status: 'confirmed', source: 'manual', firstSeen: base.updatedAt,
      rule: { dataTier: 'internal', cost: 'free', activities: Object.fromEntries(ACTIVITIES[mode].map(a => [a, 'normal' satisfies WeightLevel])) } });
    models[route.model] = { ...model, provider: PROVIDER, id, dataTier: model.dataTier === 'public' ? 'public' : 'internal' };
  }
  return { ...base, providers: { [PROVIDER]: { name: 'Cogitator Share', metered: false, thresholds: resolveThresholds(undefined), models }, ...Object.fromEntries(Object.entries(base.providers).filter(([id]) => id !== PROVIDER)) } };
}

function grantRows(me: Raw, clean: (v: unknown, max?: number) => string): ShareStatus[] {
  if (!Array.isArray(me.grants)) throw new Error('The share endpoint returned an invalid grants list.');
  const usage = Array.isArray(me.usage) ? new Map(rows(me.usage).map(row => [row.id, row])) : null;
  const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
  return rows(me.grants).map(row => {
    if (!target(row.id) || clean(row.id, 256) !== row.id || (row.kind !== 'role' && row.kind !== 'model') || (row.class !== 'low' && row.class !== 'normal')) throw new Error('The share endpoint returned an invalid grant.');
    const status = rows(me.status).find(s => s.id === row.id && (s.kind === undefined || s.kind === row.kind)) ?? obj(obj(me.status)[row.id]);
    const state = row.state ?? obj(row.status).state ?? status.state, serving = row.serving ?? obj(row.status).serving ?? status.serving;
    const { day, week } = usage?.get(row.id) ?? obj(obj(me.usage)[row.id]);
    return { id: row.id, kind: row.kind, class: row.class,
      state: state === 'ready' || state === 'loading' || state === 'busy' ? state : 'unavailable',
      serving: serving === 'primary' || serving === 'backup' ? serving : null,
      detail: clean(row.detail ?? obj(row.status).detail ?? status.detail, 240),
      ...(count(day) && count(week) ? { usage: { day, week } } : {}),
    };
  });
}

function safeText(secrets: Secrets) {
  return (value: unknown, max?: number): string => {
    let result = typeof value === 'string' ? value : '';
    for (const secret of [secrets.key, secrets.accessId, secrets.accessSecret]) if (secret) result = result.replaceAll(secret, '[redacted]');
    return text(result, max);
  };
}

function headersFor(secrets: Secrets): Record<string, string> {
  return { authorization: 'Bearer ' + secrets.key, ...(secrets.accessId && secrets.accessSecret ? {
    'CF-Access-Client-Id': secrets.accessId, 'CF-Access-Client-Secret': secrets.accessSecret,
  } : {}) };
}

class ShareHttpError extends Error {
  constructor(message: string, readonly revoked = false) { super(message); }
}

export class CogitatorShare {
  private pending: Promise<unknown> = Promise.resolve();

  constructor(private registry: RouteFile, private store: KeyStore, private fetcher: typeof fetch = fetch) {}

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.pending.then(operation);
    this.pending = result.catch(() => {});
    return result;
  }

  private current(): ShareProvider | null { return readProvider(parseRegistry(this.registry.read())); }

  sync(keyName?: string): Promise<ShareChanges | null> {
    return this.serialize(async () => {
      if (!keyName) await this.cleanRetired();
      const current = this.current();
      if (!current || current.revoked || (keyName && secretNames(current).key !== keyName)) return null;
      return this.install(current, current, await this.snapshot(current, await this.keys(current)));
    });
  }

  command(input: ShareCommand): Promise<ShareResult> {
    return this.serialize(async () => {
      const current = this.current();
      if (input.action === 'join') return this.join(input, current);
      if (!current) throw new Error('Join a Cogitator share with augur share join first.');
      if (input.action === 'leave') return { action: 'leave', ...await this.leave(current) };
      if (current.revoked) throw new Error(REVOKED);
      if (input.action === 'fallback') return this.fallback(current, input);
      const keys = await this.keys(current);
      if (input.action === 'sync') {
        const changes = this.install(current, current, await this.snapshot(current, keys));
        return { action: 'sync', ...changes, cleanupPending: await this.cleanRetired() };
      }
      if (input.action === 'status') return { action: 'status', ...await this.status(current, keys) };
      if (input.action === 'request' || input.action === 'requests') return { action: input.action, requests: await this.requests(current, keys, input) };
      throw new Error('Unknown share command.');
    });
  }

  private fallback(p: ShareProvider, input: Extract<ShareCommand, { action: 'fallback' }>): ShareResult {
    if (!target(input.source) || (input.route !== null && !target(input.route))) throw new Error('Give a share role or route and a fallback route, or pass --clear.');
    const route = input.route;
    let source = input.source;
    this.registry.update(value => {
      const raw = parseRegistry(value), routes = obj(raw.routes);
      if (readProvider(raw)?.id !== p.id) throw new Error('The share changed while it was being read. Try again.');
      if (!owns(routes[source], p)) source = PROVIDER + '-' + source;
      if (!owns(routes[source], p)) throw new Error('The source must be a share route.');
      if (route === source || (route !== null && !Object.hasOwn(routes, route))) throw new Error('The fallback must be a different route in routes.json.');
      const owned = obj(routes[source]);
      if (route === null) delete owned.shareFallback;
      else owned.shareFallback = route;
      const changed = JSON.stringify(raw, null, 2) + '\n';
      return changed === value ? null : changed;
    });
    return { action: 'fallback', source, route };
  }

  private async send(url: string, path: string, method: 'GET' | 'POST' | 'DELETE', keys?: Secrets, body?: Raw): Promise<unknown> {
    const signal = AbortSignal.timeout(path === REDEEM ? 45000 : 8000);
    let response: Response;
    try {
      response = await this.fetcher(url + path, { method, redirect: 'manual', signal,
        headers: { ...(keys ? headersFor(keys) : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    } catch { throw new ShareHttpError('The share endpoint is unreachable.'); }
    if (response.status >= 300 && response.status < 400) throw new ShareHttpError(keys ? REVOKED : 'The share endpoint is unreachable.', !!keys);
    if (response.status === 204 || (method === 'DELETE' && response.ok)) return null;
    const data: unknown = await response.json().catch(() => null);
    if (response.ok && data !== null) return data;
    if (signal.aborted) throw new ShareHttpError('The share endpoint is unreachable.');
    const error = obj(data), code = obj(error.error).code ?? error.code;
    if (path === REDEEM && (code === 'invalid_invite' || [400, 401, 403, 404, 409, 410].includes(response.status))) throw new ShareHttpError(INVALID_INVITE);
    if (code === 'share_paused') throw new ShareHttpError('The share is paused.');
    if (response.status === 401 || response.status === 403) throw new ShareHttpError(REVOKED, true);
    if (response.status === 429) throw new ShareHttpError('The share endpoint is limiting requests. Try again later.');
    throw new ShareHttpError(response.ok ? 'The share endpoint returned an invalid response.' : 'The share endpoint could not complete the request.');
  }

  private async keys(p: ShareProvider): Promise<Secrets> {
    const names = secretNames(p);
    const key = await this.store.get(names.key);
    const [accessId, accessSecret] = p.access ? await Promise.all([this.store.get(names.id), this.store.get(names.secret)]) : [];
    if (!credential(key) || (p.access && (!credential(accessId) || !credential(accessSecret)))) throw new Error('The share credentials are missing. Join the share again with --replace.');
    return { key, ...(accessId && accessSecret ? { accessId, accessSecret } : {}) };
  }

  private async forget(p: CredentialRef): Promise<void> {
    const names = secretNames(p);
    for (const name of p.access ? [names.id, names.secret, names.key] : [names.key]) await this.store.delete(name);
  }

  private async cleanRetired(): Promise<boolean> {
    const registry = parseRegistry(this.registry.read()), active = readProvider(registry)?.id;
    const removed = new Set<string>();
    const retired = retiredCredentials(registry);
    for (const credentials of retired) {
      if (credentials.id === active) continue;
      try { await this.forget(credentials); removed.add(credentials.id); }
      catch { /* A later sync can retry once the system key store accepts deletes. */ }
    }
    if (removed.size) this.registry.update(value => {
      const raw = parseRegistry(value);
      const remaining = retiredCredentials(raw).filter(credentials => !removed.has(credentials.id));
      if (remaining.length) raw.cogitatorShareCleanup = remaining;
      else delete raw.cogitatorShareCleanup;
      return JSON.stringify(raw, null, 2) + '\n';
    });
    return retired.length > removed.size;
  }

  private async save(p: ShareProvider, keys: Secrets): Promise<void> {
    if (this.store.kind === 'file') throw new Error('A Cogitator share needs the system key store.');
    const names = secretNames(p);
    await this.store.set(names.key, keys.key);
    if (keys.accessId && keys.accessSecret) {
      await this.store.set(names.id, keys.accessId);
      await this.store.set(names.secret, keys.accessSecret);
    }
  }

  private async status(p: ShareProvider, keys: Secrets): Promise<Omit<Snapshot, 'capabilities'>> {
    const me = obj(await this.send(p.url, ME, 'GET', keys)), clean = safeText(keys);
    return { person: clean(me.person) || p.person, device: clean(me.device) || p.device, grants: grantRows(me, clean) };
  }

  private async snapshot(p: ShareProvider, keys: Secrets): Promise<Snapshot> {
    const [me, caps] = await Promise.all([this.status(p, keys), this.send(p.url, CAPABILITIES, 'GET', keys)]);
    const capabilities = obj(caps);
    if (!Array.isArray(capabilities.models) || !Array.isArray(capabilities.roles)) throw new Error('The share endpoint returned invalid capabilities.');
    return { ...me, capabilities };
  }

  private install(next: ShareProvider | null, previous: ShareProvider | null, snapshot?: Snapshot): ShareChanges & { routes: string[] } {
    const changes = newChanges(), used: string[] = [];
    this.registry.update(value => {
      const raw = parseRegistry(value), routes = obj(raw.routes);
      if (readProvider(raw)?.id !== previous?.id) throw new Error('The share changed while it was being read. Try again.');
      const was = new Set(Object.keys(routes).filter(name => owns(routes[name], previous)));
      const remaining = new Set(was);
      const seen = new Set<string>();
      if (next && snapshot) for (const grant of snapshot.grants) {
        const name = grant.kind === 'role' ? PROVIDER + '-' + grant.id : grant.id;
        const old = Object.hasOwn(routes, name) ? obj(routes[name]) : {}, oldMode = obj(old.options).mode;
        const mode = modeOf(grant, snapshot.capabilities) ?? (next.id === previous?.id && was.has(name) && isMode(oldMode) ? oldMode : undefined);
        if (seen.has(name) || (!mode || (Object.hasOwn(routes, name) && !was.has(name)))) { changes.skipped.push(name); continue; }
        seen.add(name);
        remaining.delete(name);
        Object.defineProperty(routes, name, { enumerable: true, configurable: true, writable: true, value: {
          model: PROVIDER + '/' + name, adapter: 'openai-api', shareOwner: next.id, sharePriority: grant.class,
          options: { baseUrl: next.url + '/v1', model: grant.id, mode, keySource: 'store' },
          ...(next.id === previous?.id && was.has(name) && target(old.shareFallback) ? { shareFallback: old.shareFallback } : {}),
        } });
        used.push(name);
        if (!was.has(name)) changes.added.push(name);
      }
      for (const name of remaining) { delete routes[name]; changes.removed.push(name); }
      for (const source of used) {
        const owned = obj(routes[source]), route = owned.shareFallback;
        if (typeof route !== 'string' || Object.hasOwn(routes, route)) continue;
        delete owned.shareFallback;
        (changes.droppedFallbacks ??= []).push({ source, route });
      }
      raw.routes = routes;
      if (next) raw.cogitatorShare = next;
      else delete raw.cogitatorShare;
      if (next && previous && next.id !== previous.id) {
        raw.cogitatorShareCleanup = [...retiredCredentials(raw), { id: previous.id, access: previous.access }];
      }
      const changed = JSON.stringify(raw, null, 2) + '\n';
      return changed === value ? null : changed;
    });
    return { ...changes, routes: used };
  }

  private async join(input: Extract<ShareCommand, { action: 'join' }>, previous: ShareProvider | null): Promise<ShareResult> {
    if (previous && input.replace !== true) throw new Error('This machine already has a Cogitator share. Use --replace to replace it.');
    if (typeof input.code !== 'string') throw new Error(INVALID_INVITE);
    if (this.store.kind === 'file') throw new Error('A Cogitator share needs the system key store.');
    const url = inviteOrigin(input.code), device = text(input.device ?? hostname(), 128).trim();
    if (!device) throw new Error('Give the device a name.');
    const redeemed = obj(await this.send(url, REDEEM, 'POST', undefined, { code: input.code, device }));
    const access = obj(redeemed.access);
    if (redeemed.cogitator_share !== 2 || typeof redeemed.url !== 'string' || origin(redeemed.url) !== url || !credential(redeemed.key)
      || !Array.isArray(redeemed.grants) || (redeemed.access !== null && (!credential(access.client_id) || !credential(access.client_secret)))) {
      throw new Error('The share endpoint returned an invalid join response.');
    }
    const keys: Secrets = { key: redeemed.key, ...(typeof access.client_id === 'string' && typeof access.client_secret === 'string' ? { accessId: access.client_id, accessSecret: access.client_secret } : {}) };
    const next: ShareProvider = { type: PROVIDER, id: randomUUID().replaceAll('-', ''), url, person: '', device, access: !!keys.accessId };
    const clean = safeText(keys);
    let snapshot: Snapshot, changes: ShareChanges & { routes: string[] };
    try {
      next.person = clean(redeemed.person);
      next.device = clean(redeemed.device) || clean(device);
      await this.save(next, keys);
      snapshot = await this.snapshot(next, keys);
      changes = this.install(next, previous, snapshot);
    } catch (error) {
      await Promise.allSettled([this.forget(next), this.send(next.url, ME, 'DELETE', keys)]);
      throw error;
    }
    if (previous) await this.revoke(previous).catch(() => {});
    return { action: 'join', person: snapshot.person, device: snapshot.device, ...changes, cleanupPending: await this.cleanRetired() };
  }

  private async revoke(p: ShareProvider): Promise<void> {
    try { await this.send(p.url, ME, 'DELETE', await this.keys(p)); }
    catch (error) { if (!(error instanceof ShareHttpError) || !error.revoked) throw error; }
  }

  private async leave(p: ShareProvider): Promise<ShareChanges> {
    if (!p.revoked) {
      await this.revoke(p);
      this.registry.update(value => {
        const raw = parseRegistry(value);
        if (readProvider(raw)?.id !== p.id) throw new Error('The share changed while it was being read. Try again.');
        raw.cogitatorShare = { ...p, revoked: true };
        return JSON.stringify(raw, null, 2) + '\n';
      });
    }
    await this.forget(p);
    if (await this.cleanRetired()) throw new Error('Unlock the system key store and run augur share leave again to finish removing its credentials.');
    return this.install(null, p);
  }

  private async requests(p: ShareProvider, keys: Secrets, input: ShareCommand): Promise<ShareRequest[]> {
    const clean = safeText(keys);
    if (input.action === 'request' && !target(input.want)) throw new Error('Give a role or model to request.');
    const data = input.action === 'request'
      ? await this.send(p.url, REQUESTS, 'POST', keys, { want: input.want, ...(input.note === undefined ? {} : { note: text(input.note, 1024).trim() }) })
      : await this.send(p.url, REQUESTS, 'GET', keys);
    const payload = obj(data), request = payload.request ?? data;
    const list = Array.isArray(data) ? data : payload.requests ?? (input.action === 'request' ? [request] : null);
    if (!Array.isArray(list)) throw new Error('The share endpoint returned an invalid requests list.');
    return rows(list).map(row => {
      const state = row.state ?? row.status, id = clean(row.id), want = clean(row.want, 256);
      if (!id || !want || (state !== 'pending' && state !== 'approved' && state !== 'denied')) throw new Error('The share endpoint returned an invalid request.');
      const note = clean(row.note, 1024), ownerNote = clean(row.owner_note, 1024);
      return { id, want, state, ...(note ? { note } : {}), ...(ownerNote ? { ownerNote } : {}) };
    });
  }
}
