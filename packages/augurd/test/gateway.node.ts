import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { get } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { buildPolicyFile, emptyPolicy, fieldPath, importPolicy, setField } from '@augur/core';
import type { RouteConfig } from '@augur/dispatch-protocol';
import { UserStore } from '../src/chat/users.js';
import { ChatStore, memoryBlobs } from '../src/chat/store.js';
import { DEFAULT_CONFIG } from '../src/config.js';
import { Gateway } from '../src/gateway.js';
import { gatewayIdentity } from '../src/gateway-identity.js';
import { GatewayStore } from '../src/gateway-store.js';
import { MAX_BODY, WebServer } from '../src/web.js';

const secret = 'gateway-test-signing-value', email = 'person@example.com';
const at = 1_800_000_000_000, now = () => at;
const claims = { sub: 'external-person', email, name: 'A Person', role: 'admin', iss: 'open-webui', iat: at / 1000 - 1, exp: at / 1000 + 60 };
const encoded = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');
function sign(patch: Record<string, unknown> = {}, key = secret, alg = 'HS256'): string {
  const data = `${encoded({ alg })}.${encoded({ ...claims, ...patch })}`;
  return `${data}.${createHmac('sha256', key).update(data).digest('base64url')}`;
}

const chatPath = '/v1/chat/completions';
const model = (options: string, tier = 'internal') => ({ id: options, rule: { dataTier: tier, activities: {
  research: 'normal', embed: 'normal', transcribe: 'normal', speech: 'normal', generate_images: 'normal', image_to_image: 'normal',
} } });
const when = new Date(at);
const policy = emptyPolicy();
importPolicy(policy, { providers: { test: { defaults: { output: 'text_only', askFirst: false }, models: {
  'test/standard': model('upstream'), 'test/public': model('upstream', 'public'), 'test/unreviewed': model('upstream'),
} } } }, when);
for (const label of ['test/standard', 'test/public']) setField(policy, fieldPath('test', label, 'status'), 'confirmed', 'test', when);
const rules = buildPolicyFile(policy, [{ id: 'test', name: 'Test', metered: false }], when);

type ObjectValue = Record<string, unknown>;
const fixtureUsage = { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15, cost: 0.12 };
const calls = [{ id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{"area":"north"}' } }];
const tools = [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } }];
const picture = { type: 'image_url', image_url: { url: 'data:image/png;base64,YQ==' } };
const messages = [{ role: 'user', content: [{ type: 'text', text: 'private-prompt-marker' }, picture] }, { role: 'assistant', content: null, tool_calls: calls }, { role: 'tool', tool_call_id: 'call_1', content: 'private-tool-marker' }];
const chatReply = { choices: [{ index: 0, message: { role: 'assistant', content: 'private-reply-marker', reasoning_content: 'private-reason-marker', tool_calls: calls }, finish_reason: 'tool_calls' }], usage: fixtureUsage };

async function launch(t: TestContext, upstream?: (req: IncomingMessage, res: ServerResponse, request: Request) => Promise<void>, dailyMessages: number | null = null, network = false) {
  const root = mkdtempSync(join(tmpdir(), 'augur-gateway-')), path = join(root, 'gateway.db');
  const store = new GatewayStore(path, now), users = new UserStore(null, now), quota = new ChatStore(null, memoryBlobs(), now);
  const previous = process.env.GATEWAY_FIXTURE_PROVIDER_KEY;
  process.env.GATEWAY_FIXTURE_PROVIDER_KEY = 'test-only-provider-value';
  let upstreamError: unknown;
  const fake = createServer((req, res) => {
    void (async () => {
      const buffers: Buffer[] = [];
      for await (const part of req) buffers.push(part as Buffer);
      const request = new Request(`http://example.com${req.url}`, { method: 'POST', headers: req.headers as HeadersInit, body: new Uint8Array(Buffer.concat(buffers)) });
      if (!upstream) { res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(chatReply)); return; }
      await upstream(req, res, request);
    })().catch(error => { upstreamError = error; if (!res.headersSent) res.writeHead(500); res.end(); });
  });
  fake.listen(0, '127.0.0.1');
  await once(fake, 'listening');
  const address = fake.address();
  assert.ok(address && typeof address !== 'string');
  const route = (mode: string, label = 'standard', adapter = 'openai-api'): RouteConfig => ({ model: `test/${label}`, adapter, options: {
    baseUrl: `http://127.0.0.1:${address.port}${adapter === 'anthropic-api' ? '' : '/v1'}`, model: 'upstream', mode, apiKeyEnv: 'GATEWAY_FIXTURE_PROVIDER_KEY', maxTokens: 20,
  } });
  const routes = { chat: route('chat'), anthropic: route('chat', 'standard', 'anthropic-api'), vectors: route('embeddings'), transcribe: route('transcribe'), speak: route('speak'), images: route('images'),
    low: route('chat', 'public'), unreviewed: route('chat', 'unreviewed'), denied: route('chat'), shell: route('chat', 'standard', 'codex-exec') };
  users.addUser({ id: 'person', name: 'A Person', email, models: Object.keys(routes).filter(k => k !== 'denied'), tierCap: 'internal', dailyMessages });
  const key = store.add('regulated');
  const gateway = new Gateway({ users, store, messages: quota, now, rates: () => ({}), jsonLimit: MAX_BODY, log: () => {},
    routes: () => routes, adapters: new Set(['openai-api', 'anthropic-api', 'codex-exec']), policy: () => rules, usage: () => null, identitySecret: async () => secret });
  const web = new WebServer({ scope: 'gateway', gateway, settings: { ...DEFAULT_CONFIG.web, host: network ? '0.0.0.0' : DEFAULT_CONFIG.web.host, port: 0 }, dir: root, staticDir: null, engine: () => null, token: () => '', log: () => {} });
  t.after(async () => {
    await web.close(); await gateway.close();
    fake.closeAllConnections();
    await new Promise<void>(done => fake.close(() => done()));
    store.close(); users.close(); quota.close();
    if (previous === undefined) delete process.env.GATEWAY_FIXTURE_PROVIDER_KEY;
    else process.env.GATEWAY_FIXTURE_PROVIDER_KEY = previous;
    rmSync(root, { force: true, recursive: true });
    if (upstreamError) throw upstreamError;
  });
  const bound = await web.start(), url = `http://${bound.host}:${bound.port}`;
  const request = (path: string, body?: ObjectValue | FormData, headers: Record<string, string> = {}, signal?: AbortSignal) => fetch(url + path, {
    method: body ? 'POST' : 'GET', headers: { Authorization: `Bearer ${key.token}`, 'X-OpenWebUI-User-Jwt': sign(), ...(body && !(body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}), ...headers },
    ...(body ? { body: body instanceof FormData ? body : JSON.stringify(body) } : {}), signal,
  });
  const records = () => {
    const read = new DatabaseSync(path, { readOnly: true });
    try { return read.prepare('SELECT * FROM gateway_requests ORDER BY id').all(); } finally { read.close(); }
  };
  /** A record is written after its response ends, so a test waits for the rows it expects instead of reading at once. */
  const settled = async (ready: number | ((rows: ReturnType<typeof records>) => boolean)) => { const done = (): boolean => typeof ready === 'number' ? records().length >= ready : ready(records()); for (let waited = 0; !done() && waited < 3000; waited += 20) await new Promise(resolve => setTimeout(resolve, 20)); return records(); };
  return { key, store, users, request, records, settled, root, bound };
}

async function jsonError(response: Response, status: number, code: string): Promise<string> {
  assert.equal(response.status, status);
  const { error } = await response.json() as { error: { message: string; type: string; param: null; code: string } };
  assert.equal(error.code, code);
  assert.equal(error.param, null);
  assert.ok(error.type && error.message);
  return error.message;
}

test('signed identities link once, survive email changes, and can be unlinked', async t => {
  const f = await launch(t);
  assert.deepEqual(gatewayIdentity(sign(), secret, at), { id: claims.sub, email });
  for (const invalid of [sign({}, 'wrong-key'), sign({}, secret, 'none'), sign({ exp: at / 1000 }), sign({ iss: 'different-service' }), sign({ role: undefined }), sign() + '\n', '']) {
    assert.equal(gatewayIdentity(invalid, secret, at), null);
  }
  await jsonError(await f.request('/v1/models', undefined, { 'X-OpenWebUI-User-Jwt': sign({}, 'wrong-key') }), 401, 'invalid_credentials');
  assert.equal(f.users.getUser('person')?.gatewayUserId, undefined);
  const refused = await jsonError(await f.request('/v1/models', undefined, { 'X-OpenWebUI-User-Jwt': sign({ email: 'other@example.com' }) }), 403, 'user_not_linked');
  assert.equal(refused, 'This person is not set up for the Augur gateway.');
  assert.equal((await f.request('/v1/models')).status, 200);
  assert.equal(f.users.getUser('person')?.gatewayUserId, claims.sub);
  assert.equal((await f.request('/v1/models', undefined, { 'X-OpenWebUI-User-Jwt': sign({ email: 'other@example.com' }) })).status, 200);
  await jsonError(await f.request('/v1/models', undefined, { 'X-OpenWebUI-User-Jwt': sign({ sub: 'external-other' }) }), 403, 'user_not_linked');
  assert.ok(f.users.unlinkGatewayUser('person'));
  assert.equal(f.users.getUser('person')?.gatewayUserId, undefined);
  assert.equal((await f.request('/v1/models', undefined, { 'X-OpenWebUI-User-Jwt': sign({ sub: 'external-other' }) })).status, 200);
  const rotated = f.store.rotate(f.key.key.id);
  assert.equal(f.store.tier(f.key.token), null);
  assert.equal(f.store.tier(rotated.token), 'regulated');
  assert.ok(f.store.revoke(rotated.key.id));
  assert.equal(f.store.tier(rotated.token), null);
});

test('network binds use a certificate and share the chat lockout rules', async t => {
  const f = await launch(t, undefined, null, true);
  assert.equal(f.bound.tls, true);
  assert.ok(f.bound.fingerprint);
  const ca = readFileSync(join(f.root, 'web-cert', 'cert.pem'));
  const request = (token: string, path = '/v1/models') => new Promise<{ status?: number; headers: IncomingMessage['headers'] }>((resolve, reject) => {
    get({ host: '127.0.0.1', port: f.bound.port, path, ca, headers: { Authorization: `Bearer ${token}`, 'X-OpenWebUI-User-Jwt': sign() } }, res => {
      res.resume();
      res.once('end', () => resolve({ status: res.statusCode, headers: res.headers }));
      res.once('error', reject);
    }).once('error', reject);
  });
  assert.equal((await request(f.key.token)).status, 200);
  for (let i = 0; i < 11; i++) assert.equal((await request('wrong')).status, 401);
  const locked = await request(f.key.token);
  assert.equal(locked.status, 429);
  assert.equal(locked.headers['retry-after'], '60');
  assert.equal(locked.headers['set-cookie'], undefined);
  assert.equal((await request(f.key.token, '/chat/')).status, 404);
});

test('listing hides disallowed models and refusals explain clearance and limits', async t => {
  const f = await launch(t, undefined, 1);
  const list = await (await f.request('/v1/models')).json() as { data: Array<{ id: string }> };
  assert.deepEqual(list.data.map(item => item.id), ['chat', 'anthropic', 'vectors', 'transcribe', 'speak', 'images']);
  assert.match(await jsonError(await f.request(chatPath, { model: 'low', messages }), 403, 'model_refused'), /public data at most/);
  await jsonError(await f.request(chatPath, { model: 'denied', messages }), 403, 'model_refused');
  await jsonError(await f.request(chatPath, { model: 'missing', messages }), 404, 'model_not_found');
  const headers = { 'X-OpenWebUI-Message-Id': 'example-message' };
  for (let i = 0; i < 2; i++) assert.equal((await f.request(chatPath, { model: 'chat', messages }, headers)).status, 200);
  await jsonError(await f.request(chatPath, { model: 'chat', messages }), 429, 'daily_message_limit');
  const recorded = await f.settled(rows => rows.length >= 5 && rows.filter(row => row.outcome === 'done' && row.route === 'chat').length >= 2);
  assert.equal(recorded.filter(row => row.outcome === 'done' && row.route === 'chat').length, 2);
  assert.ok(recorded.filter(row => row.person === 'person').every(row => row.tier === 'internal'));
  assert.equal((await f.request('/')).status, 404);
  assert.equal((await f.request('/api/chat/models')).status, 404);
  assert.equal((await f.request('/v1/not-an-endpoint')).status, 404);
  const browser = await f.request('/v1/models', undefined, { Origin: 'https://example.com' });
  assert.equal(browser.status, 403);
  assert.equal(browser.headers.get('access-control-allow-origin'), null);
  await jsonError(await f.request(chatPath, { model: 'chat', messages, padding: 'x'.repeat(MAX_BODY) }), 413, 'body_too_large');
});

test('chat forwards tool calls and images, caps tokens, and makes one content-free usage row per reply', async t => {
  const sent: ObjectValue[] = [];
  const f = await launch(t, async (_req, res, request) => {
    const body = await request.json() as ObjectValue;
    sent.push(body);
    if (body.stream === true) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: {"choices":[{"index":0,"delta":{"content":"<th"}}]}\n\n');
      const delta = { ...chatReply.choices[0]!.message, reasoning_content: undefined, content: 'ink>private-reason-marker</think>private-reply-marker' };
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: 'tool_calls' }] })}\n\n`);
      res.end(`data: ${JSON.stringify({ choices: [], usage: fixtureUsage })}\n\ndata: [DONE]\n\n`);
    } else res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(chatReply));
  });
  const response = await f.request(chatPath, { model: 'chat', messages, tools, max_tokens: 40 });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ...chatReply, model: 'chat' });
  for (const include_usage of [true, false]) {
    const streamed = await f.request(chatPath, { model: 'chat', messages, tools, stream: true, stream_options: { include_usage }, max_completion_tokens: 40 });
    const frames = (await streamed.text()).split('\n\n').filter(Boolean).map(frame => frame.slice(6));
    assert.equal(frames.pop(), '[DONE]');
    const chunks = frames.map(frame => JSON.parse(frame) as ObjectValue);
    assert.equal(chunks.length, include_usage ? 3 : 2);
    if (include_usage) assert.deepEqual(chunks[2]?.usage, fixtureUsage);
    else assert.ok(chunks.every(chunk => !Object.hasOwn(chunk, 'usage')));
    assert.match(JSON.stringify(chunks[1]), /tool_calls.*reasoning_content.*private-reason-marker/);
  }
  assert.deepEqual(sent[0]?.messages, messages);
  assert.deepEqual(sent[0]?.tools, tools);
  assert.equal(sent[0]?.model, 'upstream');
  assert.equal(sent[0]?.max_tokens, 20);
  assert.equal(sent[1]?.max_completion_tokens, 20);
  assert.deepEqual(sent[2]?.stream_options, { include_usage: true });
  const rows = await f.settled(3);
  assert.equal(rows.length, 3);
  assert.ok(rows.every(row => row.input_tokens === 12 && row.output_tokens === 3 && row.cost_usd === 0.12 && row.outcome === 'done'));
  assert.ok(!JSON.stringify(rows).includes('private-'));
});

test('Anthropic tool messages and tool results translate in both directions', async t => {
  const seen: ObjectValue[] = [];
  const f = await launch(t, async (req, res, request) => {
    seen.push(await request.json() as ObjectValue);
    assert.equal(req.url, '/v1/messages');
    const payload = { id: 'message_1', model: 'upstream', content: [
      { type: 'thinking', thinking: 'private-reason-marker' }, { type: 'tool_use', id: 'call_1', name: 'lookup', input: { area: 'north' } },
    ], stop_reason: 'tool_use', usage: { input_tokens: 12, output_tokens: 3 } };
    if (seen.at(-1)?.stream) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      for (const event of [
        { type: 'message_start', message: payload }, { type: 'content_block_start', index: 1, content_block: { ...payload.content[1], input: {} } },
        { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"area":"north"}' } },
        { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 3 } }, { type: 'message_stop' },
      ]) res.write(`data: ${JSON.stringify(event)}\n\n`);
      res.end();
    } else res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(payload));
  });
  const response = await f.request(chatPath, { model: 'anthropic', messages, tools });
  assert.equal(seen.length, 1);
  assert.equal(response.status, 200);
  const reply = await response.json() as { choices: Array<{ message: { tool_calls: unknown }; finish_reason: string }> };
  assert.deepEqual(reply.choices[0]?.message.tool_calls, calls);
  assert.equal(reply.choices[0]?.finish_reason, 'tool_calls');
  assert.match(JSON.stringify(seen[0]?.messages), /image.*tool_use.*tool_result/);
  assert.match(JSON.stringify(seen[0]?.tools), /input_schema/);
  const stream = await f.request(chatPath, { model: 'anthropic', messages, tools, stream: true, stream_options: { include_usage: true } });
  const text = await stream.text();
  assert.match(text, /partial_json|\\"area\\"/);
  assert.match(text, /"completion_tokens":3/);
  assert.match(text, /\[DONE\]/);
});

test('embeddings, speech, transcription, image generation, and image edits use their route modes', async t => {
  const seen: string[] = [];
  const f = await launch(t, async (req, res, request) => {
    const path = req.url!;
    seen.push(path);
    const multipart = path.endsWith('/transcriptions') || path.endsWith('/edits');
    if (multipart) {
      const form = await request.formData();
      assert.equal(form.get('model'), 'upstream');
      const file = form.get(path.endsWith('/edits') ? 'image' : 'file');
      assert.ok(file instanceof File);
      assert.equal(await file.text(), 'private-upload-marker');
    } else assert.equal((await request.json() as ObjectValue).model, 'upstream');
    if (path.endsWith('/speech')) { res.writeHead(200, { 'Content-Type': 'audio/mpeg' }).end(Buffer.from([0, 1, 255])); return; }
    const answer = path.endsWith('/embeddings') ? { data: [{ embedding: [0.5] }], usage: { prompt_tokens: 2 } } : path.endsWith('/transcriptions') ? { text: 'private-transcript-marker' } : { data: [{ b64_json: 'YQ==' }] };
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(answer));
  });
  const embed = await f.request('/v1/embeddings', { model: 'vectors', input: 'private-embedding-marker' });
  assert.equal(embed.status, 200);
  assert.deepEqual(await embed.json(), { model: 'vectors', data: [{ embedding: [0.5] }], usage: { prompt_tokens: 2 } });
  const speech = await f.request('/v1/audio/speech', { model: 'speak', input: 'Read aloud', voice: 'example' });
  assert.equal(speech.headers.get('content-type'), 'audio/mpeg');
  assert.deepEqual([...new Uint8Array(await speech.arrayBuffer())], [0, 1, 255]);
  const audio = new FormData(); audio.set('model', 'transcribe'); audio.set('file', new Blob(['private-upload-marker']), 'example.wav');
  const transcript = await f.request('/v1/audio/transcriptions', audio);
  assert.deepEqual(await transcript.json(), { text: 'private-transcript-marker' });
  assert.equal((await f.request('/v1/images/generations', { model: 'images', prompt: 'Draw a map' })).status, 200);
  const image = new FormData(); image.set('model', 'images'); image.set('image', new Blob(['private-upload-marker']), 'example.png');
  assert.deepEqual(await (await f.request('/v1/images/edits', image)).json(), { data: [{ b64_json: 'YQ==' }] });
  await jsonError(await f.request('/v1/embeddings', { model: 'chat', input: 'Example' }), 403, 'model_refused');
  assert.deepEqual(seen, ['/v1/embeddings', '/v1/audio/speech', '/v1/audio/transcriptions', '/v1/images/generations', '/v1/images/edits']);
  const rows = await f.settled(6);
  assert.equal(rows.length, 6);
  assert.ok(!JSON.stringify(rows).includes('private-'));
  assert.equal(rows.filter(row => row.images === 1).length, 2);
});

test('disconnect ends the upstream connection and errors keep provider bodies private', { timeout: 10_000 }, async t => {
  let disconnected!: () => void;
  const upstreamClosed = new Promise<void>(resolve => { disconnected = resolve; });
  const f = await launch(t, async (_req, res, request) => {
    if ((await request.json() as ObjectValue).stream !== true) { res.writeHead(400).end('private-provider-marker'); return; }
    res.once('close', disconnected);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: {"choices":[{"delta":{"content":"private-first-chunk"}}]}\n\n');
  });
  const error = await jsonError(await f.request(chatPath, { model: 'chat', messages }), 502, 'provider_error');
  assert.match(error, /^HTTP 400/);
  assert.ok(!error.includes('private-provider-marker'));
  const controller = new AbortController();
  const response = await f.request(chatPath, { model: 'chat', messages, stream: true }, {}, controller.signal);
  const reader = response.body!.getReader();
  assert.equal((await reader.read()).done, false);
  controller.abort();
  await upstreamClosed;
  assert.deepEqual((await f.settled(2)).map(row => row.outcome), ['failed', 'stopped']);
});
