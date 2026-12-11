import { once } from 'node:events';
import { missingKeyMessage, redactKeys, resolveAccessHeaders, resolveApiKey } from './adapters/api-key.ts';
import { anthropicReply, anthropicRequest, anthropicStream, object } from './gateway-anthropic.ts';

const args = process.argv.slice(2);
const opt = (name: string): string | undefined => { const i = args.indexOf(name); return i < 0 ? undefined : args[i + 1]; };
const secrets: string[] = [];
async function send(event: Record<string, unknown>): Promise<void> {
  const line = JSON.stringify(event, (_, value: unknown) => typeof value === 'string' ? redactKeys(value, secrets) : value);
  if (!process.stdout.write(line + '\n')) await once(process.stdout, 'drain');
}

interface Input { body?: Record<string, unknown>; multipart?: { contentType: string; bytes: string } }

async function reply(): Promise<void> {
  const url = opt('--url'), model = opt('--model'), path = opt('--endpoint'), anthropic = opt('--shape') === 'anthropic';
  if (!url || !model || !path) throw new Error('The provider route is incomplete.');
  const keySource = { keyEnv: opt('--key-env'), keyName: opt('--key-name'), keyFile: opt('--key-file'), fileOnly: args.includes('--key-file-only') };
  const key = resolveApiKey(keySource);
  if (!key) throw new Error(missingKeyMessage(keySource));
  secrets.push(key);
  const access = resolveAccessHeaders(opt('--access-id-key'), opt('--access-secret-key'), keySource);
  if (!access) throw new Error('The Access client credentials are unavailable.');
  secrets.push(...Object.values(access));
  const headers = new Headers(JSON.parse(opt('--headers-json') ?? '{}') as Record<string, string>);
  for (const [name, value] of Object.entries(access)) headers.set(name, value);
  if (anthropic) { headers.set('x-api-key', key); headers.set('anthropic-version', '2023-06-01'); }
  else headers.set('authorization', `Bearer ${key}`);
  let raw = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) raw += chunk;
  const input = JSON.parse(raw) as Input;
  const streaming = path === '/chat/completions' && input.body?.stream === true;
  let body: BodyInit;
  if (input.multipart) {
    const form = await new Response(Buffer.from(input.multipart.bytes, 'base64'), { headers: { 'content-type': input.multipart.contentType } }).formData();
    form.set('model', model);
    headers.delete('content-type');
    body = form;
  } else {
    headers.set('content-type', 'application/json');
    const payload: Record<string, unknown> = { ...input.body, model };
    if (streaming && !anthropic) payload.stream_options = { ...object(payload.stream_options), include_usage: true };
    body = JSON.stringify(anthropic ? anthropicRequest(payload) : payload);
  }
  const signal = AbortSignal.timeout(Number(opt('--timeout-s') ?? '600') * 1000);
  let response: Response;
  try { response = await fetch(url.replace(/\/+$/, '') + (anthropic ? '/v1/messages' : path), { method: 'POST', headers, body, signal, redirect: 'manual' }); }
  catch { throw new Error('The provider could not be reached.'); }
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`HTTP ${response.status}: the provider refused the request.`);
  }
  const contentType = response.headers.get('content-type') ?? 'application/octet-stream';
  if (streaming) {
    if (!/^text\/event-stream\b/i.test(contentType) || !response.body) throw new Error('The provider did not return a completion stream.');
    const translate = anthropicStream();
    let buffer = '', ended = false;
    async function consume(frame: string): Promise<void> {
      const data = frame.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
      if (!data || ended) return;
      if (data.trim() === '[DONE]') { ended = true; return; }
      const event = object(JSON.parse(data));
      if (event.type === 'error' || event.error) throw new Error('HTTP 502: the provider reported a stream error.');
      for (const completion of anthropic ? translate(event) : [event]) await send({ t: 'chunk', body: completion });
      if (event.type === 'message_stop') ended = true;
    }
    for await (const part of response.body.pipeThrough(new TextDecoderStream())) {
      buffer += part;
      for (let end = /\r?\n\r?\n/.exec(buffer); end; end = /\r?\n\r?\n/.exec(buffer)) {
        await consume(buffer.slice(0, end.index));
        buffer = buffer.slice(end.index + end[0].length);
      }
      if (ended) break;
    }
    if (buffer.trim()) await consume(buffer);
    if (!ended) throw new Error('HTTP 502: the provider stream ended early.');
  } else if (/^application\/(?:[\w.+-]+\+)?json\b/i.test(contentType)) {
    const payload = object(await response.json());
    if (payload.error) throw new Error('HTTP 502: the provider reported an error.');
    await send({ t: 'json', body: anthropic ? anthropicReply(payload) : payload });
  } else {
    await send({ t: 'binary', contentType });
    if (response.body) for await (const part of response.body) await send({ t: 'bytes', data: Buffer.from(part).toString('base64') });
  }
  await send({ t: 'done' });
}

try { await reply(); }
catch (error) {
  await send({ t: 'error', message: error instanceof SyntaxError ? 'The provider returned invalid JSON.' : (error as Error).message });
  process.exitCode = 2;
}
