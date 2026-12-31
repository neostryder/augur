import { spawn } from 'node:child_process';
import { createHmac } from 'node:crypto';
import http from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { RouteConfig } from '@augur/dispatch-protocol';
import { grokBotWebhook } from '../src/adapters/index.js';
import { isNetworkFailure } from '../src/failover.js';
import { request } from './harness.js';

const dirs: string[] = [];
const servers: http.Server[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); for (const s of servers.splice(0)) { s.closeAllConnections(); s.close(); } });
const temp = (): string => { const d = mkdtempSync(join(tmpdir(), 'augur-gb-')); dirs.push(d); return d; };

const SECRET = 'test-signing-secret';
const GOOD = { webhookUrl: 'https://example.com/hook', resultRoot: tmpdir() };
const route = (options: Record<string, string | number | boolean>): RouteConfig => ({ model: 'grokbot/agent', adapter: 'grokbot-webhook', options });

describe('grokbot-webhook adapter', () => {
  it('needs an https webhook and a full result folder', () => {
    expect(grokBotWebhook.validate(route({}))).toContain('webhookUrl');
    expect(grokBotWebhook.validate(route({ ...GOOD, webhookUrl: 'http://example.com/hook' }))).toContain('https');
    expect(grokBotWebhook.validate(route({ webhookUrl: GOOD.webhookUrl }))).toContain('resultRoot');
    expect(grokBotWebhook.validate(route({ ...GOOD, resultRoot: 'relative/folder' }))).toContain('resultRoot');
    expect(grokBotWebhook.validate(route({ ...GOOD, keySource: 'env' }))).toContain('apiKeyEnv');
    expect(grokBotWebhook.validate(route({ ...GOOD, timeoutS: 0 }))).toContain('timeoutS');
    expect(grokBotWebhook.validate(route({ ...GOOD, approvalWaitS: -1 }))).toContain('approvalWaitS');
    expect(grokBotWebhook.validate(route(GOOD))).toBeNull();
  });

  it('turns the tool level into the mode and refuses what the route cannot do', () => {
    const cwd = temp();
    const base = request({ activity: 'write_code', tools: 'write', output: 'write_files', route: 'grokbot' }, cwd);
    const ctx = { jobDir: join(cwd, 'j_123'), prompt: 'fix the bug', workspace: null };
    const plan = grokBotWebhook.plan(base, route(GOOD), ctx);
    expect(plan.args).toEqual(expect.arrayContaining(['--mode', 'edit', '--job-id', 'j_123', '--repo', basename(cwd), '--timeout-s', '3600', '--key-name']));
    expect(plan.stdin).toContain('fix the bug');
    expect(plan.stdin).toContain('needs_approval');
    expect(plan.args).toEqual(expect.arrayContaining(['--approval-wait-s', '86400']));
    const noted = grokBotWebhook.plan(base, route({ ...GOOD, approvalNote: 'send me a text', approvalWaitS: 60 }), ctx);
    expect(noted.stdin).toContain('send me a text');
    expect(noted.args).toEqual(expect.arrayContaining(['--approval-wait-s', '60']));
    expect(grokBotWebhook.plan({ ...base, tools: 'full' }, route(GOOD), ctx).args).toEqual(expect.arrayContaining(['--mode', 'pr']));
    expect(grokBotWebhook.plan(base, route({ ...GOOD, keySource: 'env', apiKeyEnv: 'BOT_KEY' }), ctx).args).toEqual(expect.arrayContaining(['--key-env', 'BOT_KEY']));
    expect(() => grokBotWebhook.plan({ ...base, output: 'patch_only' }, route(GOOD), ctx)).toThrow(/patch/);
    expect(() => grokBotWebhook.plan(base, route(GOOD), { ...ctx, attachments: [{} as never] })).toThrow(/attachments/);
  });

  it('reads the script result and a failure line', () => {
    const read = (stdout: string, stderr = '') => grokBotWebhook.extract({ stdout, stdoutPath: '', stderr, exitCode: 0, jobDir: tmpdir(), workspace: null });
    expect(read(JSON.stringify({ answer: ' done ' }))).toEqual({ answer: 'done', usage: null });
    expect(read(JSON.stringify({ answer: 'x', notice: 'held' })).notice).toBe('held');
    expect(read('', 'first\nlast line\n').failure).toBe('last line');
  });
});

const SCRIPT = fileURLToPath(new URL('../src/adapters/grokbot-call.ts', import.meta.url));
interface Seen { headers: http.IncomingHttpHeaders; body: string }
interface Posted { job_id: string; task: string; mode: string; result_dir: string; requested_by: string; repo?: string }
const listen = (handler: (seen: Seen, res: http.ServerResponse) => void): Promise<{ port: number; seen: Seen[] }> => new Promise(resolve => {
  const seen: Seen[] = [];
  const s = http.createServer((req, res) => {
    let body = '';
    req.on('data', d => { body += String(d); });
    req.on('end', () => { const one = { headers: req.headers, body }; seen.push(one); handler(one, res); });
  });
  servers.push(s);
  s.listen(0, '127.0.0.1', () => resolve({ port: (s.address() as { port: number }).port, seen }));
});
/** Writes the two files a routine writes, the report first. */
function finish(seen: Seen, result: Record<string, unknown>, report = 'the report'): void {
  const sent = JSON.parse(seen.body) as Posted;
  writeFileSync(join(sent.result_dir, 'result.md'), report);
  writeFileSync(join(sent.result_dir, 'result.json'), JSON.stringify({ job_id: sent.job_id, ...result }));
}
const answerWith = (result: Record<string, unknown>, report?: string) => (seen: Seen, res: http.ServerResponse): void => { res.writeHead(200).end('{}'); finish(seen, result, report); };

interface Run { code: number | null; out: { answer: string | null; notice?: string; failure?: string } | null; err: string }
function run(port: number, extra: string[] = [], env: Record<string, string> = { TEST_BOT_KEY: SECRET }): Promise<Run> {
  const root = temp();
  return new Promise(resolve => {
    const child = spawn(process.execPath, [SCRIPT, '--webhook-url', `http://127.0.0.1:${port}/hook`, '--result-root', root, '--job-id', 'j_test', '--mode', 'read', '--repo', 'demo',
      '--key-env', 'TEST_BOT_KEY', '--poll-ms', '20', '--retry-ms', '1', '--timeout-s', '20', ...extra], { env: { ...process.env, ...env }, windowsHide: true });
    let o = '', e = '';
    child.stdout.on('data', d => { o += String(d); });
    child.stderr.on('data', d => { e += String(d); });
    child.on('close', code => resolve({ code, out: o ? JSON.parse(o) as Run['out'] : null, err: e }));
    child.stdin.end('say hello');
  });
}

describe('grokbot-call', () => {
  it('signs the posted body and returns the report', async () => {
    const { port, seen } = await listen(answerWith({ status: 'done', pr_urls: ['https://example.com/pr/1'], branch: 'topic' }));
    const r = await run(port);
    expect(r.code).toBe(0);
    expect(r.out).toEqual({ answer: 'the report\n\nPull request: https://example.com/pr/1\n\nBranch: topic' });
    const sent = JSON.parse(seen[0]!.body) as Posted;
    expect(sent).toMatchObject({ job_id: 'j_test', task: 'say hello', mode: 'read', requested_by: 'augur', repo: 'demo' });
    const [, t, v1] = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(String(seen[0]!.headers['x-augur-signature']))!;
    expect(v1).toBe(createHmac('sha256', SECRET).update(`${t}.${seen[0]!.body}`).digest('hex'));
    expect(seen[0]!.body + JSON.stringify(seen[0]!.headers) + r.err).not.toContain(SECRET);
  });

  it('waits through an approval and returns the finished result', async () => {
    const { port } = await listen((seen, res) => {
      res.writeHead(200).end('{}');
      finish(seen, { status: 'needs_approval' }, 'asked');
      setTimeout(() => finish(seen, { status: 'done' }, 'merged after the yes'), 300);
    });
    const r = await run(port);
    expect(r.code).toBe(0);
    expect(r.out).toEqual({ answer: 'merged after the yes' });
    expect(r.err).toContain('waiting for your approval');
  });

  it('keeps an unanswered step and a failed run apart', async () => {
    const held = await listen(answerWith({ status: 'needs_approval' }));
    const a = await run(held.port, ['--approval-wait-s', '1']);
    expect(a.code).toBe(0);
    expect(a.out?.notice).toContain('asked for your approval');
    expect(a.out?.answer).toContain('the report');
    expect(a.out?.failure).toBeUndefined();
    const failed = await listen(answerWith({ status: 'failed' }, 'connection reset by peer'));
    const b = await run(failed.port);
    expect(b.out?.failure).toContain('reported that the job failed');
    expect(isNetworkFailure(b.out!.failure!)).toBe(false);
  });

  it('sends again only when no run started', async () => {
    let n = 0;
    const busy = await listen((s, res) => { if (++n < 3) { res.writeHead(503).end(); return; } answerWith({ status: 'done' })(s, res); });
    expect((await run(busy.port)).code).toBe(0);
    expect(busy.seen).toHaveLength(3);
    const cut = await listen((_s, res) => { res.destroy(); });
    const r = await run(cut.port);
    expect(r.code).toBe(66);
    expect(cut.seen).toHaveLength(1);
    expect(isNetworkFailure(r.err)).toBe(false);
  });

  it('stops at once on a refused signature, a missing key, and a missing result', async () => {
    const refused = await listen((_s, res) => { res.writeHead(401).end(); });
    const a = await run(refused.port);
    expect(a.code).toBe(2);
    expect(a.err).toContain('signing secret');
    expect(refused.seen).toHaveLength(1);
    const silent = await listen((_s, res) => { res.writeHead(200).end(); });
    expect((await run(silent.port, [], { TEST_BOT_KEY: '' })).code).toBe(65);
    expect(silent.seen).toHaveLength(0);
    const b = await run(silent.port, ['--timeout-s', '1']);
    expect(b.code).toBe(5);
    expect(b.err).toContain('may still be going');
  });

  it('refuses a result written for another job', async () => {
    const { port } = await listen(answerWith({ status: 'done', job_id: 'someone-else' }));
    const r = await run(port);
    expect(r.code).toBe(68);
    expect(r.out).toBeNull();
  });
});
