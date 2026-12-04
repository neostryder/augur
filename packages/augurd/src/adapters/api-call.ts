// One request to an OpenAI-style or Anthropic-style HTTP API, run as a job by the API adapters. Plain node, erasable TypeScript only.
// The prompt arrives on standard input. The key is read from the environment variable named by --key-env, or from the key store when --key-name
// names a secret (the Windows credential store, the macOS keychain, the Secret Service, or the user-only file named by --key-file), and is never printed.
// --mode chat (the default) sends a chat request: text attachments are added to the prompt and images travel with it. --mode embeddings sends the prompt (a JSON array of strings is
// a batch) and the text attachments as inputs, answers with the vectors as one JSON object, and also writes it to --result-file. --mode transcribe sends the audio attachment to the transcription endpoint. --mode moderation sends the prompt, the text attachments and the images to the moderations endpoint and answers with { model, flagged, categories, scores, appliedTo }.
// Standard output is one JSON object: { answer, usage, served }. A failure exits non-zero with a short message on standard error.

import { readFileSync, writeFileSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import { missingKeyMessage, redactKeys, resolveAccessHeaders, resolveApiKey } from './api-key.ts';

const args = process.argv.slice(2);
const opt = (name: string): string | undefined => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const shape = opt('--shape'), url = opt('--url'), model = opt('--model'), keyEnv = opt('--key-env');
// --key-target is the Windows credential name that jobs queued before --key-name carried; it is read the same way.
const keyName = opt('--key-name') ?? opt('--key-target')?.replace(/\.augur$/, ''), keyFile = opt('--key-file'), fileOnly = args.includes('--key-file-only');
const extraHeaders = opt('--headers-json'), mode = opt('--mode') ?? 'chat', resultFile = opt('--result-file');
const resultDir = opt('--result-dir'), imageSize = opt('--image-size') ?? '1024x1024', imageQuality = opt('--image-quality') ?? 'auto';
const imageCount = Number(opt('--image-count') ?? '1'), imageFormat = opt('--image-format') ?? 'png';
interface Attached { path: string; kind: 'text' | 'image' | 'audio' }
const attachments = JSON.parse(opt('--attachments-json') ?? '[]') as Attached[];
const maxTokens = Number(opt('--max-tokens') ?? '4096'), timeoutS = Number(opt('--timeout-s') ?? (mode === 'images' ? '300' : '900')), cacheTtl = opt('--cache-ttl');
if (!shape || !url || !model || (!keyEnv && !keyName)) { console.error('missing --shape, --url, --model or --key-env'); process.exit(64); }
if (mode === 'images' && (!resultDir || !['png', 'jpeg', 'webp'].includes(imageFormat))) { console.error('images needs --result-dir and an image format of png, jpeg or webp'); process.exit(64); }

const fallbackKeyName = opt('--fallback-key-name'), share = args.includes('--share');
const grantKind = share ? opt('--share-grant-kind') : undefined;
const keySource = { ...(keyEnv ? { keyEnv } : {}), ...(keyName ? { keyName } : {}), ...(keyFile ? { keyFile } : {}), ...(fallbackKeyName ? { fallbackKeyName } : {}), fileOnly };
const key = resolveApiKey(keySource);
if (!key) { console.error(share ? 'The share device key is missing. Join the share again with --replace.' : missingKeyMessage(keySource)); process.exit(65); }
const access = resolveAccessHeaders(opt('--access-id-key'), opt('--access-secret-key'), keySource);
if (!access) { console.error('The Access client ID or secret is missing or invalid in the key store.'); process.exit(65); }
const secrets = share || Object.keys(access).length ? [key, ...Object.values(access)] : [];
const redact = (value: string): string => redactKeys(value, secrets);

let promptText = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) promptText += chunk;

const anthropic = shape === 'anthropic';
const base = url.replace(/\/+$/, '');
const endpoint = mode === 'images' ? `${base}/images/${attachments.some(a => a.kind === 'image') ? 'edits' : 'generations'}` : mode === 'embeddings' ? `${base}/embeddings` : mode === 'transcribe' ? `${base}/audio/transcriptions` : mode === 'speak' ? `${base}/audio/speech` : mode === 'moderation' ? `${base}/moderations` : anthropic ? `${base.replace(/\/v1$/, '')}/v1/messages` : `${base}/chat/completions`;
const headers: Record<string, string> = anthropic
  ? { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' }
  : { authorization: `Bearer ${key}`, 'content-type': 'application/json' };
if (extraHeaders) { try { for (const [k, v] of Object.entries(JSON.parse(extraHeaders) as Record<string, unknown>)) if (typeof v === 'string') headers[k] = v; } catch { console.error('the headers option is not JSON'); process.exit(64); } }

Object.assign(headers, access);

const MEDIA: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp',
  '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.ogg': 'audio/ogg', '.oga': 'audio/ogg', '.opus': 'audio/ogg', '.flac': 'audio/flac', '.webm': 'audio/webm', '.aac': 'audio/aac' };
const mediaOf = (path: string, fallback: string): string => MEDIA[extname(path).toLowerCase()] ?? fallback;
const texts = attachments.filter(a => a.kind === 'text').map(a => ({ name: basename(a.path), text: readFileSync(a.path, 'utf8') }));
const images = mode === 'images' ? [] : attachments.filter(a => a.kind === 'image').map(a => ({ media: mediaOf(a.path, 'image/png'), data: readFileSync(a.path).toString('base64') }));
// An Anthropic-style prompt may carry one marker line. Everything above it is the part that repeats from job to job (a standing brief, a style guide), and is sent as
// a cached system block so a later job that opens with the same text reads it at the cache-read price. Everything below it, and the attachments, is the job itself.
const CACHE_BREAK = '<!-- augur:cache-break -->';
const breakAt = anthropic && mode === 'chat' ? promptText.indexOf(CACHE_BREAK) : -1;
const stablePrefix = breakAt >= 0 ? promptText.slice(0, breakAt).trim() : '';
const jobText = breakAt >= 0 ? promptText.slice(breakAt + CACHE_BREAK.length).trim() : promptText;
const withTexts = jobText + texts.map(t => `\n\n--- ${t.name} ---\n${t.text}`).join('');

let body: string | FormData;
if (mode === 'images') {
  const fields = { model, prompt: promptText, n: imageCount, size: imageSize, quality: imageQuality, output_format: imageFormat };
  const files = attachments.filter(a => a.kind === 'image');
  if (files.length) {
    const form = new FormData();
    for (const [k, v] of Object.entries(fields)) form.append(k, String(v));
    for (const file of files) form.append('image[]', new Blob([readFileSync(file.path)], { type: mediaOf(file.path, 'image/png') }), basename(file.path));
    for (const k of Object.keys(headers)) if (k.toLowerCase() === 'content-type') delete headers[k];
    body = form;
  } else body = JSON.stringify(fields);
} else if (mode === 'embeddings') {
  // A prompt that is a JSON array of strings is a batch, one input per string; any other prompt is one input.
  const batch = (() => { try { const v: unknown = JSON.parse(promptText); return Array.isArray(v) && v.length && v.every(x => typeof x === 'string') ? v as string[] : null; } catch { return null; } })();
  const inputs = [...(batch ?? (promptText.trim() ? [promptText.trim()] : [])), ...texts.map(t => t.text)];
  if (!inputs.length) { console.error('there is nothing to embed'); process.exit(64); }
  if (inputs.length > 256) { console.error(`an embed job takes at most 256 inputs, and this one has ${inputs.length}`); process.exit(64); }
  body = JSON.stringify({ model, input: inputs });
} else if (mode === 'moderation') {
  // One request: the prompt and each text file as text items, each image as an image_url data URI.
  const input = [...[promptText.trim(), ...texts.map(t => t.text.trim())].filter(Boolean).map(text => ({ type: 'text', text })),
    ...images.map(i => ({ type: 'image_url', image_url: { url: `data:${i.media};base64,${i.data}` } }))];
  if (!input.length) { console.error('there is nothing to moderate'); process.exit(64); }
  body = JSON.stringify({ model, input });
} else if (mode === 'speak') {
  body = JSON.stringify({ model, input: promptText, response_format: 'wav' });
} else if (mode === 'transcribe') {
  const audio = attachments.find(a => a.kind === 'audio');
  if (!audio) { console.error('there is no audio to transcribe'); process.exit(64); }
  const form = new FormData();
  form.append('file', new Blob([readFileSync(audio.path)], { type: mediaOf(audio.path, 'application/octet-stream') }), basename(audio.path));
  form.append('model', model);
  if (promptText.trim()) form.append('prompt', promptText.trim());
  delete headers['content-type'];
  body = form;
} else if (anthropic) {
  const content = [...images.map(i => ({ type: 'image', source: { type: 'base64', media_type: i.media, data: i.data } })), { type: 'text', text: withTexts }];
  const system = stablePrefix && withTexts.trim() ? [{ type: 'text', text: stablePrefix, cache_control: { type: 'ephemeral', ...(cacheTtl === '1h' ? { ttl: '1h' } : {}) } }] : null;
  // A marker with nothing after it leaves no job to send apart from the prefix, so the prefix goes as the prompt.
  const only = stablePrefix && !withTexts.trim() ? stablePrefix : withTexts;
  const userContent = images.length ? content.map(b => b.type === 'text' ? { ...b, text: only } : b) : only;
  body = JSON.stringify({ model, max_tokens: maxTokens, ...(system ? { system } : {}), messages: [{ role: 'user', content: userContent }] });
} else {
  const content = images.length ? [{ type: 'text', text: withTexts }, ...images.map(i => ({ type: 'image_url', image_url: { url: `data:${i.media};base64,${i.data}` } }))] : withTexts;
  const limitField = URL.parse(base)?.hostname === 'api.openai.com' ? 'max_completion_tokens' : 'max_tokens';
  body = JSON.stringify({ model, messages: [{ role: 'user', content }], ...(maxTokens > 0 ? { [limitField]: maxTokens } : {}) });
}

// A chat answer is text and an embedding batch is a few thousand numbers per input; 64 MiB covers the largest real batch and stops a runaway reply.
const MAX_RESPONSE_BYTES = (mode === 'images' ? 128 : 64) * 1024 * 1024;
/** The body of a response as text, refused once it passes `max` bytes (by its declared length or by what has streamed in), so one oversized answer cannot fill memory. */
async function readCapped(res: Response, max: number): Promise<Buffer> {
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > max) { await res.body?.cancel().catch(() => {}); throw new Error('response too large'); }
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader(), chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) { await reader.cancel().catch(() => {}); throw new Error('response too large'); }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

const abort = new AbortController();
const timer = setTimeout(() => abort.abort(), timeoutS * 1000);
const deadline = Date.now() + timeoutS * 1000;
const obj = (v: unknown): Record<string, unknown> => (typeof v === 'object' && v !== null ? v as Record<string, unknown> : {});
if (grantKind) {
  const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(8000)]);
  const me: Record<string, unknown> = await fetch(`${base}/cogitator/share/me`, { headers, signal, redirect: 'manual' }).then(async response => {
    if (response.ok) return obj(JSON.parse((await readCapped(response, MAX_RESPONSE_BYTES)).toString('utf8')));
    await response.body?.cancel();
    return {};
  }).catch(() => ({}));
  const grant = Array.isArray(me.grants) ? me.grants.map(obj).find(row => row.id === model && row.kind === grantKind) : undefined;
  const status = Array.isArray(me.status) ? me.status.map(obj).find(row => row.id === model && (row.kind === undefined || row.kind === grantKind)) : obj(obj(me.status)[model]);
  if (grant && (grant.state ?? obj(grant.status).state ?? status?.state) === 'unavailable') {
    console.error('The share grant is unavailable.'); process.exit(76);
  }
}
// Cogitator answers 503 `preempted` when a person's request needed the room, and the model it was using is not reloaded until the next request.
// That is not a failure of the route: wait the Retry-After seconds (20 when it names none) and ask again, a few times, within the job's time limit.
const PREEMPT_TRIES = 3, PREEMPT_WAIT_S = 20, PREEMPT_WAIT_MAX_S = 120;
const preempted = (r: Response, t: string): boolean => r.status === 503 && (r.headers.get('x-cogitator-retry') === 'elsewhere' || /"preempted"/.test(t));
const waitS = (r: Response): number => { const v = Number(r.headers.get('retry-after')); return Number.isFinite(v) && v > 0 ? Math.min(v, PREEMPT_WAIT_MAX_S) : PREEMPT_WAIT_S; };
// A connection that drops (the internet goes down, a router restarts) is not a failure of the route either: ask again, up to NET_TRIES requests in all,
// waiting 2, 4, 8, 16, 32 and then 60 seconds between them, within the job's time limit. The last failure says how many requests were made, so the service
// does not run the whole job again on top of these.
const NET_TRIES = 10, NET_WAIT_MAX_S = 60;
const lostConnection = (e: unknown): boolean => {
  if (abort.signal.aborted) return false;
  const err = e as { message?: string; cause?: { code?: string; message?: string } };
  return /fetch failed|econn|enotfound|eai_again|etimedout|enetunreach|ehostunreach|enetdown|und_err_(?:socket|connect)|socket hang up|terminated|other side closed/i.test(`${err.message ?? ''} ${err.cause?.code ?? ''} ${err.cause?.message ?? ''}`);
};
let res!: Response, bytes: Buffer, text = '', preemptTries = 0, netTries = 0;
for (;;) {
  let status: number | undefined;
  // A redirect is never followed: the key rides in a header that a cross-origin redirect would carry to the new host.
  try { res = await fetch(endpoint, { method: 'POST', headers, body, signal: abort.signal, redirect: 'manual' }); status = res.status; bytes = await readCapped(res, MAX_RESPONSE_BYTES); text = mode === 'speak' && res.ok ? '' : bytes.toString('utf8'); }
  catch (e) {
    const err = e as Error & { cause?: { code?: string } }, message = redact(`${err.message}${err.cause?.code ? ` (${err.cause.code})` : ''}`);
    if (share) {
      if (status !== undefined && status >= 300) { text = ''; bytes = Buffer.alloc(0); break; }
      if (err.message === 'response too large') { console.error('The share response was too large.'); process.exit(71); }
      console.error('The share endpoint is unreachable.'); process.exit(73);
    }
    if (!lostConnection(e)) { console.error(`request failed: ${message}`); process.exit(66); }
    netTries++;
    const pause = Math.min(NET_WAIT_MAX_S, 2 ** netTries);
    if (netTries >= NET_TRIES || Date.now() + pause * 1000 >= deadline) { console.error(`request failed after ${netTries} attempts: ${message}`); process.exit(66); }
    await new Promise(done => setTimeout(done, pause * 1000));
    continue;
  }
  if (grantKind || !preempted(res, text)) break;
  const wait = waitS(res);
  preemptTries++;
  if (preemptTries >= PREEMPT_TRIES || Date.now() + wait * 1000 >= deadline) {
    if (share) { console.error("The owner's machines are busy."); process.exit(74); }
    console.error(`preempted: the gateway gave the model to another request and asked for a retry elsewhere. ${mode === 'images' ? '' : redact(text).slice(0, 200)}`);
    process.exit(69);
  }
  await new Promise(done => setTimeout(done, wait * 1000));
}
clearTimeout(timer);
if (share && res.status >= 300 && res.status < 400) { console.error('This share device was revoked or its credentials were refused.'); process.exit(71); }
if (res.status >= 300 && res.status < 400) { console.error(`HTTP ${res.status}: the endpoint redirected the request, and Augur does not follow a redirect with a key attached. Set the route's base URL to the address the redirect points to.`); process.exit(2); }
if (share && !res.ok) {
  let code: unknown;
  try { const body = JSON.parse(text); code = body.error?.code ?? body.code; } catch { /* Access can return HTML. */ }
  if (code === 'model_not_shared') {
    const want = redact(model);
    const argument = /^[A-Za-z0-9_@.:/-]+$/.test(want) ? want : "'" + want.replaceAll("'", "'\\''") + "'";
    console.error(`The model is not granted. Run augur share request ${argument} to ask for it.`);
    process.exit(72);
  }
  if (code === 'gate_closed') { console.error('The share gate is closed.'); process.exit(75); }
  const message = code === 'share_paused' ? 'The share is paused.'
    : res.status === 401 || res.status === 403 ? 'This share device was revoked or its credentials were refused.'
    : res.status === 429 || res.status === 503 ? "The owner's machines are busy."
    : 'The share endpoint could not serve this request.';
  console.error(message);
  process.exit(code !== 'device_revoked' && code !== 'bad_request' && res.status >= 500 ? 74 : 71);
}
if (!res.ok) { console.error(`HTTP ${res.status}: ${mode === 'images' ? 'the image request failed' : redact(text).slice(0, 300)}`); process.exit(2); }

interface Json { [k: string]: unknown }
let data: Json;
try { data = mode === 'speak' ? {} : JSON.parse(text) as Json; } catch { console.error('the response was not JSON'); process.exit(67); }
const num = (v: unknown): number => typeof v === 'number' && Number.isFinite(v) ? v : 0;

let answer = '';
let usage: Json | null = null;
let outputLimitReached = false;
if (mode === 'images') {
  const rows = (Array.isArray(data.data) ? data.data : []).map(obj);
  if (!rows.length || rows.some(r => typeof r.b64_json !== 'string' || r.b64_json.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(r.b64_json))) { console.error('the response held no valid image data'); process.exit(68); }
  const files = rows.map((_, i) => `image-${i + 1}.${imageFormat}`);
  try { for (let i = 0; i < rows.length; i++) writeFileSync(join(resultDir as string, files[i]!), Buffer.from(rows[i]!.b64_json as string, 'base64')); }
  catch { console.error('the image files could not be saved'); process.exit(68); }
  const revisedPrompt = rows.find(r => typeof r.revised_prompt === 'string')?.revised_prompt;
  answer = JSON.stringify({ files, model: String(data.model ?? model), ...(revisedPrompt !== undefined ? { revisedPrompt } : {}) });
  const u = obj(data.usage), read = obj(u.input_tokens_details).cached_tokens;
  if (Object.keys(u).length) usage = { inputTokens: num(u.input_tokens), outputTokens: num(u.output_tokens), ...(typeof read === 'number' ? { cachedReadTokens: num(read) } : {}) };
} else if (mode === 'embeddings') {
  const rows = (Array.isArray(data.data) ? data.data as Json[] : []).map(r => Array.isArray(r.embedding) ? r.embedding as number[] : []);
  if (!rows.length || !rows[0]!.length) { console.error('the response held no embeddings'); process.exit(68); }
  const vectors = JSON.stringify({ model: redact(String(data.model ?? model)), dimensions: rows[0]!.length, vectors: rows });
  if (resultFile) writeFileSync(resultFile, vectors);
  answer = vectors;
  const u = obj(data.usage);
  usage = { inputTokens: num(u.prompt_tokens) || num(u.total_tokens), outputTokens: 0 };
} else if (mode === 'moderation') {
  const results = Array.isArray(data.results) ? data.results as Json[] : [];
  if (!results.length) { console.error('the response held no moderation result'); process.exit(68); }
  // The multimodal request answers with one result; flags and scores are kept as the endpoint names them, with the raw scores beside the flags.
  const r = obj(results[0]);
  answer = JSON.stringify({ model: String(data.model ?? model), flagged: results.some(x => obj(x).flagged === true), categories: obj(r.categories), scores: obj(r.category_scores), appliedTo: obj(r.category_applied_input_types) });
} else if (mode === 'speak') {
  if (!resultFile || bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WAVE') {
    console.error('The response held no WAV audio.');
    process.exit(68);
  }
  try { writeFileSync(resultFile, bytes); }
  catch { console.error('The speech file could not be saved.'); process.exit(68); }
  answer = basename(resultFile);
} else if (mode === 'transcribe') {
  answer = String(data.text ?? '');
  const u = obj(data.usage);
  if (Object.keys(u).length) usage = { inputTokens: num(u.input_tokens) || num(u.prompt_tokens), outputTokens: num(u.output_tokens) || num(u.completion_tokens) };
} else if (anthropic) {
  const blocks = Array.isArray(data.content) ? data.content as Json[] : [];
  answer = blocks.filter(b => b.type === 'text').map(b => String(b.text ?? '')).join('\n');
  const u = obj(data.usage);
  const read = num(u.cache_read_input_tokens), write = num(u.cache_creation_input_tokens);
  usage = { inputTokens: num(u.input_tokens) + read + write, outputTokens: num(u.output_tokens), ...(read ? { cachedReadTokens: read } : {}), ...(write ? { cachedWriteTokens: write } : {}) };
  outputLimitReached = data.stop_reason === 'max_tokens';
} else {
  const choice = obj((Array.isArray(data.choices) ? data.choices : [])[0]);
  answer = String(obj(choice.message).content ?? '');
  const u = obj(data.usage);
  if (Object.keys(u).length) {
    const read = num(obj(u.prompt_tokens_details).cached_tokens), reasoning = num(obj(u.completion_tokens_details).reasoning_tokens);
    usage = { inputTokens: num(u.prompt_tokens), outputTokens: num(u.completion_tokens), ...(read ? { cachedReadTokens: read } : {}), ...(reasoning ? { reasoningTokens: reasoning, reasoningInOutput: true } : {}),
      ...(typeof u.cost === 'number' ? { costUsd: u.cost, currency: 'USD' } : {}) };
  }
  outputLimitReached = choice.finish_reason === 'length';
}
if (outputLimitReached) {
  console.error(`output limit reached: the model stopped after ${usage?.outputTokens ?? 0} output tokens, the limit this route sets (maxTokens ${maxTokens}). Raise the route's maxTokens option or shorten the task.`);
  process.exit(70);
}
// What the gateway says about where the answer came from, such as the machine and the link of the chain that served it.
const served: Record<string, string> = {};
res.headers.forEach((v, k) => {
  if (k.startsWith('x-cogitator-') && (!share || k !== 'x-cogitator-host')) served[k.slice('x-cogitator-'.length)] = redact(v);
});
process.stdout.write(JSON.stringify({ answer: redact(answer), usage, ...(share ? { share: true } : {}), ...(Object.keys(served).length ? { served } : {}) }));
