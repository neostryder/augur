import { call } from './client.js';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BrowserPackage } from './browser-package.js';

const MAX_FRAME = 256 * 1024;
type Message = { id?: unknown; method?: unknown; params?: unknown };
const bundle = new BrowserPackage(dirname(fileURLToPath(import.meta.url)));
const origin = process.argv[2] ?? '';
let lastCheck = 0;
let update = false;

function send(value: unknown): void {
  const message = Buffer.from(JSON.stringify(value));
  if (message.length > MAX_FRAME) return;
  const prefix = Buffer.alloc(4);
  prefix.writeUInt32LE(message.length);
  process.stdout.write(Buffer.concat([prefix, message]));
}

async function respond(frame: Buffer): Promise<void> {
  let id: unknown;
  try {
    const message = JSON.parse(frame.toString('utf8')) as Message;
    ({ id } = message);
    if (!Number.isSafeInteger(id)) throw new Error('The browser request ID is invalid.');
    if (message.method === 'browser_update') {
      const installed = bundle.install(origin);
      update = false;
      send({ id, result: { installed } });
      return;
    }
    if (message.method !== 'browser_poll' && message.method !== 'browser_reply' && message.method !== 'browser_claim') throw new Error('Unknown Augur browser request.');
    const result = await call(message.method, message.params, { timeoutMs: 4_000 });
    if (message.method === 'browser_poll') {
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
    await respond(frame);
  }
}
