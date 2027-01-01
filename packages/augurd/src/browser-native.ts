import { call } from './client.js';
import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BrowserPackage } from './browser-package.js';

const MAX_FRAME = 256 * 1024;
type Message = { id?: unknown; method?: unknown; params?: unknown };
const siteActionMethod = (method: unknown) => method === 'browser_prepare_site_action' || method === 'browser_execute_site_action';
const bundle = new BrowserPackage(dirname(fileURLToPath(import.meta.url)));
const origin = process.argv[2] ?? '';
const connection = randomUUID();
let profile: string | undefined;
let lastCheck = 0;
let update = false;

function send(value: unknown): void {
  const message = Buffer.from(JSON.stringify(value));
  if (message.length > MAX_FRAME) return;
  const prefix = Buffer.alloc(4);
  prefix.writeUInt32LE(message.length);
  process.stdout.write(Buffer.concat([prefix, message]));
}

async function respond(message: Message): Promise<void> {
  let id: unknown;
  try {
    ({ id } = message);
    if (!Number.isSafeInteger(id)) throw new Error('The browser request ID is invalid.');
    const parameters: Record<string, unknown> = { ...(message.params as Record<string, unknown>), connection };
    if (message.method === 'browser_update') {
      const reserved = await call('browser_reserve_update', parameters, { timeoutMs: 4_000 });
      const installed = reserved === true && bundle.install(origin);
      update = false;
      lastCheck = Date.now();
      send({ id, result: { installed } });
      return;
    }
    if (message.method !== 'browser_poll' && message.method !== 'browser_reply' && message.method !== 'browser_claim' &&
        message.method !== 'browser_prepare_site_action' && message.method !== 'browser_execute_site_action') throw new Error('Unknown Augur browser request.');
    const result = await call(message.method, parameters, { timeoutMs: siteActionMethod(message.method) ? 25_000 : 4_000 });
    if (message.method === 'browser_poll') {
      if (typeof parameters.profile === 'string') profile = parameters.profile;
      if (Date.now() - lastCheck > 15_000) {
        lastCheck = Date.now();
        update = bundle.available(origin);
      }
      send({ id, result: { ...(result as object), update } });
    } else send({ id, result: result ?? null });
  } catch (error) {
    send({ id, error: (error as Error).message.slice(0, 500) });
  }
}
let buffer = Buffer.alloc(0);
for await (const chunk of process.stdin) {
  buffer = Buffer.concat([buffer, chunk]);
  while (buffer.length >= 4) {
    const size = buffer.readUInt32LE();
    if (size === 0 || size > MAX_FRAME) process.exit(1);
    if (buffer.length < 4 + size) break;
    const frame = buffer.subarray(4, size + 4);
    buffer = buffer.subarray(size + 4);
    let message: Message;
    try { message = JSON.parse(frame.toString('utf8')) as Message; }
    catch { send({ error: 'Unknown Augur browser request.' }); continue; }
    if (message && siteActionMethod(message.method)) void respond(message);
    else await respond(message);
  }
}
if (profile) await call('browser_disconnect', { profile, connection }, { timeoutMs: 2_000 }).catch(() => {});
