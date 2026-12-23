import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { startService } from '../src/main.js';
import { call } from '../src/client.js';
import { JOBHOST, makeEnv, request } from './harness.js';

it('streams an image into one Codex turn and steers it through the native acknowledgment', async () => {
  const env = makeEnv();
  const pipe = process.platform === 'win32' ? '\\\\.\\pipe\\augur-steer-' + randomUUID() : join(env.root, 'steer.sock');
  const opts = { dir: env.dir, pipe, role: 'agent' as const };
  let service: Awaited<ReturnType<typeof startService>> | undefined;
  try {
    const fakeServer = fileURLToPath(new URL('./fixtures/codex-app-server.mjs', import.meta.url));
    env.writeRoutes({ native: { model: 'test/fake', adapter: 'codex-exec', options: { command: process.execPath, prefixArgsJson: JSON.stringify([fakeServer]), transport: 'app-server' } } });
    writeFileSync(join(env.dir, 'config.json'), JSON.stringify({ requirePick: false, adapters: ['codex-exec'], ...(process.platform === 'win32' ? { jobhostPath: JOBHOST } : {}) }));
    const image = join(env.root, 'image.png');
    writeFileSync(image, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+cXioAAAAASUVORK5CYII=', 'base64'));
    service = await startService({ dir: env.dir, home: env.home, pipe, routesPath: env.routesPath, engine: false, scheduleAliasRefresh: false });
    expect(await call('routes', undefined, opts)).toMatchObject([{ name: 'native', capabilities: { vision: true, outputs: ['text'], liveSteering: true } }]);
    const submitted = await call('submit_durable', { requestId: randomUUID(), request: request({
      route: 'native', cwd: env.root, text: 'Caption the image.', dataTier: 'public', tools: 'read', output: 'text_only', attach: [image], persistPrompt: false,
    }) }, opts);
    if ('rejected' in submitted) throw new Error(submitted.rejected.reason);
    const { id } = submitted;
    await expect.poll(async () => (await call('steer_status', { id }, opts))?.activeTurnId, { timeout: 15000 }).toBe('fixture-turn');
    const requestId = randomUUID(), turnId = 'fixture-turn', text = 'Use the alternate caption.';
    const steering = { id, requestId, turnId, text, dataTier: 'public' as const };
    expect(await call('steer', { ...steering, dataTier: 'internal' }, opts)).toMatchObject({ rejected: { code: 'data_tier_too_high' } });
    expect(await call('steer', { ...steering, turnId: 'previous-turn' }, opts)).toHaveProperty('rejected');
    expect(await call('steer', steering, opts)).toMatchObject({ state: 'queued' });
    await expect.poll(async () => await call('steer_status', { id, requestId }, opts), { timeout: 15000 }).toMatchObject({ receipt: { state: 'applied', requestId, turnId } });
    await expect.poll(async () => await call('result', { id }, opts), { timeout: 15000 }).toMatchObject({ job: { state: 'completed' }, answer: 'Alternate caption.' });
    expect(await call('steer', steering, opts)).toMatchObject({ state: 'applied' });
    expect(await call('steer', { ...steering, requestId: randomUUID() }, opts)).toHaveProperty('rejected');
    expect(service.store.list()).toHaveLength(1);
    expect(readFileSync(join(env.dir, 'jobs', id, `steer-${requestId}.json`), 'utf8')).not.toContain(text);
  } finally {
    await service?.stop();
    env.dispose();
  }
}, 45000);
