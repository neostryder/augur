import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import worker from '../src/index.ts';

const origin = 'https://app.example.net';
const env = { ALLOWED_ORIGINS: origin };
const url = 'https://openrouter.ai/api/v1/credits';
const request = (input) => new Request('https://relay.example.net/fetch', {
  method: 'POST', headers: { origin }, body: JSON.stringify(input),
});

test('validates relay requests and forwards only approved usage URLs', async (t) => {
  const upstream = t.mock.method(globalThis, 'fetch', async () => new Response('{"ok":true}'));
  const response = await worker.fetch(request({ url, method: 'get', headers: { accept: 'application/json' } }), env);
  assert.equal(response.status, 200);
  assert.equal((await response.json()).body, '{"ok":true}');
  const [target, options] = upstream.mock.calls[0].arguments;
  assert.equal(target, url);
  assert.equal(options.redirect, 'manual');
  assert.equal(options.headers.get('accept'), 'application/json');
  for (const [input, status] of [
    [null, 400], [{ url, method: 12 }, 400], [{ url, headers: { accept: 42 } }, 400],
    [{ url: 'https://openrouter.ai:8443/api/v1/credits' }, 403],
  ]) assert.equal((await worker.fetch(request(input), env)).status, status);
  assert.equal(upstream.mock.callCount(), 1);
});

test('limits relay messages by bytes', async (t) => {
  const upstream = t.mock.method(globalThis, 'fetch', async () => new Response('a'.repeat(2 * 1024 * 1024 + 1)));
  const oversized = await worker.fetch(request({ url, body: '\u00e9'.repeat(40_000) }), env);
  assert.equal(oversized.status, 413);
  assert.equal(upstream.mock.callCount(), 0);
  assert.equal((await worker.fetch(request({ url }), env)).status, 502);
});

test('keeps the sync upload limit and stores a valid upload', async (t) => {
  const secret = 'fixture-write-secret';
  const channel = createHash('sha256').update(secret).digest('hex');
  const upload = (body) => new Request(`https://relay.example.net/sync/${channel}`, {
    method: 'PUT', headers: { 'x-sync-secret': secret }, body,
  });
  const put = t.mock.fn(async () => undefined);
  const options = { SYNC: { put, getWithMetadata: async () => ({ value: null, metadata: null }) } };
  assert.equal((await worker.fetch(upload('a'.repeat(512 * 1024 + 1)), options)).status, 413);
  assert.equal(put.mock.callCount(), 0);
  assert.equal((await worker.fetch(upload('{"v":3}'), options)).status, 200);
  assert.equal(put.mock.calls[0].arguments[1], '{"v":3}');
});
