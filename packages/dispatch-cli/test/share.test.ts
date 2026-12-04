import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { call, openaiApi, startService } from '@augur/augurd';
import type { KeyStore } from '@augur/augurd';
import { EXIT_CODES } from '@augur/dispatch-protocol';
import { fakeShareServer } from '../../augurd/test/fixtures/share-server.js';
import { JOBHOST, makeEnv } from '../../augurd/test/harness.js';
import { main } from '../src/cli.js';

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanup.length) await cleanup.pop()!();
});

async function boot() {
  const fake = await fakeShareServer(), env = makeEnv(), entries = new Map<string, string>();
  const locked = new Set<string>();
  cleanup.push(() => fake.close(), () => env.dispose());
  writeFileSync(join(env.dir, 'config.json'), JSON.stringify({ jobhostPath: existsSync(JOBHOST) ? JOBHOST : null }));
  const pipe = process.platform === 'win32' ? '\\\\.\\pipe\\augur-share-' + randomUUID() : join(env.root, 'share.sock');
  const keys: KeyStore = {
    kind: 'secret-service',
    async get(name) { return entries.get(name) ?? null; },
    async set(name, value) { entries.set(name, value); },
    async delete(name) { if (locked.has(name)) throw new Error('The test key store is locked.'); entries.delete(name); },
    async has(name) { return entries.has(name); },
  };
  const start = () => startService({ dir: env.dir, home: env.home, pipe, routesPath: env.routesPath, engine: false, shareKeys: keys, scheduleAliasRefresh: false });
  let service: Awaited<ReturnType<typeof startService>> | null = await start();
  cleanup.push(async () => { await service?.stop(); });
  const restart = async () => { await service?.stop(); service = null; service = await start(); };
  const run = async (argv: string[], stdoutTty = false) => {
    let out = '', err = '';
    const code = await main(argv, { out: chunk => { out += chunk; }, err: chunk => { err += chunk; }, stdin: () => '',
      env: { AUGURD_DATA: env.dir, AUGURD_PIPE: pipe, TERM: 'xterm' }, cwd: env.root, stdoutTty });
    return { code, out, err };
  };
  const share = (args: string[], tty = false) => run(['share', ...args], tty);
  const joinShare = (args: string[] = []) => share(['join', fake.invite(), '--device', 'Test device', ...args]);
  const routes = () => JSON.parse(readFileSync(env.routesPath, 'utf8')).routes as Record<string, unknown>;
  const useTestKeyReader = () => {
    const path = join(env.root, 'fake-credential-store.json');
    writeFileSync(path, JSON.stringify(Object.fromEntries(entries)));
    const plan = openaiApi.plan.bind(openaiApi);
    vi.spyOn(openaiApi, 'plan').mockImplementation((...args) => {
      const launch = plan(...args);
      launch.args.push('--key-file', path, '--key-file-only');
      return launch;
    });
  };
  return { fake, env, entries, locked, restart, run, share, joinShare, routes, useTestKeyReader, opts: { pipe, dir: env.dir } };
}

it('redeems one code once, saves only local key store entries, and requires replace', async () => {
  const t = await boot(), code = t.fake.invite(true);
  const bad = await t.share(['join', code + '-wrong']);
  expect(bad).toEqual({ code: EXIT_CODES.failed, out: '', err: 'That share code is invalid, expired, or already used.\n' });
  const joined = await t.share(['join', code, '--device', 'Test device']);
  expect(joined.code, joined.err).toBe(EXIT_CODES.completed);
  expect(joined.out).toContain('Share member on Test device');
  expect(joined.out).toContain('cogitator-share-chat');
  expect(t.entries.size).toBe(3);
  for (const value of Object.values(t.fake.credentials)) {
    expect([...t.entries.values()].includes(value)).toBe(true);
    expect([joined.out, joined.err, readFileSync(t.env.routesPath, 'utf8')].some(text => text.includes(value))).toBe(false);
  }
  expect((await t.joinShare()).err).toMatch(/--replace/);
  expect((await t.joinShare(['--replace=false'])).err).toMatch(/--replace/);
  expect(t.fake.state.redeemed).toBe(1);
  expect((await t.share(['leave'])).code).toBe(EXIT_CODES.completed);
  expect(await t.share(['join', code])).toEqual(bad);
  expect(t.entries.size).toBe(0);
  expect(t.routes()).not.toHaveProperty('cogitator-share-chat');
  expect(t.fake.state.deletes).toBe(1);
});

it('replaces a share and deletes its previous credentials', async () => {
  const t = await boot();
  expect((await t.joinShare()).code).toBe(EXIT_CODES.completed);
  const oldNames = [...t.entries.keys()];
  const replacement = await fakeShareServer();
  cleanup.push(() => replacement.close());
  replacement.state.access = false;
  for (const name of oldNames) t.locked.add(name);
  const joined = await t.share(['join', replacement.invite(), '--replace']);
  expect(joined.code).toBe(EXIT_CODES.completed);
  expect(joined.out).toContain('Previous share credentials still need removal.');
  t.locked.clear();
  expect((await t.share(['sync'])).code).toBe(EXIT_CODES.completed);
  expect(oldNames.some(name => t.entries.has(name))).toBe(false);
  expect(t.entries.size).toBe(1);
  expect(t.fake.state.deletes).toBe(1);
  expect(t.routes()).toHaveProperty('cogitator-share-chat');
});

it('syncs grants and precise model names, preserves hand-made routes, and syncs on startup', async () => {
  const t = await boot(), manual = t.routes().text, exact = 'vendor/exact.v2@peer';
  expect((await t.joinShare()).code).toBe(EXIT_CODES.completed);
  t.fake.state.grants.push({ id: 'embeddings', kind: 'role', class: 'normal' }, { id: exact, kind: 'model', class: 'low' });
  t.fake.state.models.push({ id: exact, endpoint: '/v1/chat/completions' });
  const added = await t.share(['sync']);
  expect(added.out).toContain('Added routes: cogitator-share-embeddings, ' + exact + '.');
  expect((await call('routes', undefined, t.opts)).map(route => route.name)).toContain(exact);
  t.fake.state.grants = [{ id: 'embeddings', kind: 'role', class: 'normal' }];
  const removed = await t.share(['sync']);
  expect(removed.out).toContain('Removed routes whose grants ended: cogitator-share-chat, ' + exact + '.');
  expect(t.routes().text).toEqual(manual);
  t.fake.state.grants.push({ id: 'chat', kind: 'role', class: 'low' });
  await t.restart();
  expect(t.routes()).toHaveProperty('cogitator-share-chat');
  expect((await t.share(['leave'])).code).toBe(EXIT_CODES.completed);
  expect(t.routes().text).toEqual(manual);
});

it('prints status for a terminal, a pipe, and JSON, and shows grant requests', async () => {
  const t = await boot();
  expect((await t.joinShare()).code).toBe(EXIT_CODES.completed);
  t.fake.state.grants = [{ id: 'chat', kind: 'role', class: 'low', state: 'busy', serving: 'backup', detail: 'Primary is busy.' }];
  expect((await t.share(['status'], true)).out).toContain('\x1b[33mbusy\x1b[0m');
  const plain = await t.share(['status']);
  expect(plain.out).toContain('chat (role) | busy | backup | Primary is busy.');
  expect(plain.out).not.toContain('\x1b');
  const json = await t.share(['status', '--json'], true);
  expect(JSON.parse(json.out).grants).toMatchObject([{ id: 'chat', state: 'busy', serving: 'backup', detail: 'Primary is busy.' }]);
  expect((await t.share(['request', 'transcribe', '--note', 'For recordings'])).out).toContain('transcribe | pending | For recordings');
  t.fake.state.requests[0]!.state = 'approved';
  t.fake.state.requests[0]!.ownerNote = 'Granted';
  expect((await t.share(['requests'])).out).toContain('transcribe | approved | Granted');
});

it('reports paused, revoked, and unreachable shares in plain words', async () => {
  const t = await boot();
  expect((await t.joinShare()).code).toBe(EXIT_CODES.completed);
  t.fake.state.paused = true;
  expect((await t.share(['sync'])).err).toBe('The share is paused.\n');
  t.fake.state.revoked = true;
  expect((await t.share(['status'])).err).toMatch(/device was revoked/);
  await t.fake.close();
  expect((await t.share(['status'])).err).toBe('The share endpoint is unreachable.\n');
});

it('runs all granted request types, keeps secrets out of jobs and logs, and syncs after a grant refusal', async () => {
  const t = await boot();
  t.fake.state.grants.push(...['embeddings', 'transcribe', 'speak', 'images'].map(id => ({ id, kind: 'role' as const, class: 'low' as const })));
  expect((await t.joinShare()).code).toBe(EXIT_CODES.completed);
  t.useTestKeyReader();
  const audio = join(t.env.root, 'sample.wav');
  writeFileSync(audio, 'sample audio');
  const runJob = (role: string, activity: string, flags: string[] = []) => t.run(['run', 'cogitator-share-' + role, '--activity', activity, '--data', 'internal', '--prompt', 'Fixture prompt', '--named', '--wait', '--json', ...flags]);
  const blocked = await runJob('chat', 'research', ['--data', 'sensitive']);
  expect(blocked.err).toContain('data_tier_too_high');
  expect(t.fake.state.calls).toHaveLength(0);
  t.fake.state.backup = true;
  for (const [role, activity, output, attach] of [
    ['chat', 'research', 'shared reply', []], ['embeddings', 'embed', 'vectors', []], ['transcribe', 'transcribe', 'shared transcript', ['--attach', audio]],
    ['speak', 'speech', 'speech.wav', []], ['images', 'generate_images', 'image-1.png', []],
  ] as const) {
    const result = await runJob(role, activity, [...attach, '--urgent']);
    expect(result.code, result.err || result.out).toBe(EXIT_CODES.completed);
    const { job, answer } = JSON.parse(result.out);
    expect(answer).toContain(output);
    expect(job.warnings).toContain("The owner's machines are busy. A backup served the job.");
    const jobDir = join(t.env.dir, 'jobs', job.id);
    const disk = ['job.json', 'stdout.log', 'stderr.log'].map(file => readFileSync(join(jobDir, file), 'utf8')).join('');
    for (const value of Object.values(t.fake.credentials)) expect((disk + result.out + result.err).includes(value)).toBe(false);
  }
  expect(t.fake.state.calls).toHaveLength(5);
  expect(t.fake.state.calls.every(call => call.access && call.priority === 'low')).toBe(true);
  t.fake.state.grants = t.fake.state.grants.filter(grant => grant.id !== 'chat');
  const refused = await runJob('chat', 'research');
  expect(refused.code).toBe(EXIT_CODES.failed);
  expect(refused.out).toContain('augur share request chat');
  expect(JSON.parse(refused.out).job.failureCode).toBe('model_not_shared');
  await vi.waitFor(() => expect(t.routes()).not.toHaveProperty('cogitator-share-chat'));
  expect(readFileSync(join(t.env.dir, 'service.log'), 'utf8')).toContain('removed routes: cogitator-share-chat');
  for (const value of Object.values(t.fake.credentials)) {
    expect([refused.out, refused.err, readFileSync(t.env.routesPath, 'utf8'), readFileSync(join(t.env.dir, 'service.log'), 'utf8')].some(text => text.includes(value))).toBe(false);
  }
});

it('refuses a route that puts Access credentials in extra headers', () => {
  const route = { model: 'example/chat', adapter: 'openai-api', options: {
    baseUrl: 'https://gateway.example', model: 'chat', keySource: 'store',
    headersJson: JSON.stringify({ 'cf-access-client-secret': randomUUID() }),
  } };
  expect(openaiApi.validate(route)).toMatch(/cannot set cf-access-client-secret/);
});
