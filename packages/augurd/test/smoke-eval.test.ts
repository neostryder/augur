import { existsSync, linkSync, mkdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Adapter } from '@augur/dispatch-protocol';
import { codexExec } from '../src/adapters/codex-exec.js';
import { SMOKE_EVAL_PROMPT, SMOKE_EVAL_VERSION, smokeFileProblem } from '../src/smoke-eval.js';
import { Store } from '../src/store.js';
import { JOBHOST, ROUTES, makeEnv, until } from './harness.js';

const cleanup: Array<() => void> = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });
const caller = { kind: 'cli', session: 'smoke-test' } as const;

describe('route smoke eval', () => {
  it('checks the file exactly and rejects any extra directory entry', () => {
    const env = makeEnv(); cleanup.push(env.dispose);
    const cwd = join(env.root, 'scratch'), file = join(cwd, 'HELLO.txt');
    mkdirSync(cwd);
    expect(smokeFileProblem(cwd)).toMatch(/missing/);
    for (const text of ['', 'hello', ' HELLO', 'HELLO ', 'HELLO\n\n', 'HELLO\r']) {
      writeFileSync(file, text);
      expect(smokeFileProblem(cwd)).toMatch(/exactly HELLO/);
    }
    for (const text of ['HELLO', 'HELLO\n', 'HELLO\r\n']) {
      writeFileSync(file, text);
      expect(smokeFileProblem(cwd)).toBeNull();
    }
    mkdirSync(join(cwd, '.extra'));
    expect(smokeFileProblem(cwd)).toMatch(/extra entries/);
    rmdirSync(join(cwd, '.extra'));
    rmSync(file);
    const outside = join(env.root, 'outside.txt');
    writeFileSync(outside, 'HELLO');
    linkSync(outside, file);
    expect(smokeFileProblem(cwd)).toMatch(/regular scratch file/);
  });

  it('keeps pick, confirmation, and pause checks and never falls back', async () => {
    const env = makeEnv({ requirePick: true }); cleanup.push(env.dispose);
    const route = { ...ROUTES.fake, fallback: ['pub'] };
    env.writeRoutes({ ...ROUTES, fake: route });
    const unpicked = await env.sup.smoke({ route: 'fake', caller });
    expect(unpicked).toMatchObject({ status: 'not-runnable', jobId: null, outputTokens: null, failureReason: expect.stringMatching(/pick/i) });
    env.writePolicy(false);
    expect(await env.sup.smoke({ route: 'fake', caller })).toMatchObject({ status: 'not-runnable', failureReason: expect.stringMatching(/confirm/i) });
    env.writePolicy();
    const path = join(env.home, 'policy.json'), policy = JSON.parse(readFileSync(path, 'utf8'));
    policy.providers.test.models['test/fake'].pause = { until: '2999-01-01T00:00:00Z' };
    writeFileSync(path, JSON.stringify(policy));
    env.sup.pick({ activity: 'write_code', dataTier: 'public', session: caller.session, named: 'test/public' });
    const paused = await env.sup.smoke({ route: 'fake', caller });
    expect(paused).toMatchObject({ status: 'not-runnable', model: 'test/fake', failureReason: expect.stringMatching(/paused/i), toolCalls: [], wallTimeMs: 0 });
    expect(env.store.list()).toEqual([]);
    expect(env.store.ledger.latestSmoke()).toEqual([paused]);
    expect(env.store.ledger.changes('0', 100, 'smoke').changes).toHaveLength(3);
  });

  it.skipIf(process.platform === 'win32' && !existsSync(JOBHOST)).each([false, true])('runs the scratch job and keeps the latest per route with workspace isolation set to %s', async isolated => {
    let workRoot: string;
    const adapter: Adapter = {
      id: 'smoke-fixture', transport: 'exec', envAllow: [],
      capabilities: { permissionRequests: false, sessions: false, reportsUsage: true, sandboxed: false, isolatesWorkspace: isolated, enforcesReadOnly: false },
      ...(isolated ? { isolation: { root: () => workRoot } } : {}),
      validate: () => null,
      plan(req, route, ctx) {
        expect(req).toMatchObject({ tools: 'write', activity: 'write_code', dataTier: 'public', persistPrompt: false, failover: false, output: isolated ? 'patch_only' : 'write_files' });
        expect(ctx.prompt).toBe(SMOKE_EVAL_PROMPT);
        expect(readFileSync(join(req.cwd, 'HELLO.txt'), 'utf8')).toBe('');
        const extra = route.options?.extra ? "writeFileSync('extra.txt', 'extra'); " : '';
        return { command: process.execPath, args: ['-e', `const { writeFileSync } = require('node:fs'); writeFileSync('HELLO.txt', 'HELLO'); ${extra}console.log('done');`], cwd: ctx.workspace ?? req.cwd, env: {}, stdin: null };
      },
      extract: () => ({ answer: 'done', usage: { inputTokens: 20, outputTokens: 6, source: 'reported' }, toolCalls: ['Read', 'Write', 'Read'] }),
    };
    const env = makeEnv({ adapters: [adapter.id], requirePick: true }, process.env, { extra: [adapter] }); cleanup.push(env.dispose);
    workRoot = join(env.root, 'isolation');
    const route = { model: isolated ? 'test/copy' : 'test/fake', adapter: adapter.id };
    env.writeRoutes({ pass: route, fail: { ...route, options: { extra: true } } });
    env.sup.pick({ activity: 'write_code', dataTier: 'public', session: caller.session, named: route.model });
    async function run(name: string) {
      const evaluation = env.sup.smoke({ route: name, caller });
      await until(env.sup, () => env.store.ledger.latestSmoke().some(result => result.route === name));
      return evaluation;
    }
    const pass = await run('pass'), fail = await run('fail');
    expect(pass).toEqual({
      route: 'pass', model: route.model, jobId: expect.any(String), version: SMOKE_EVAL_VERSION, status: 'pass',
      failureReason: null, toolCalls: ['Read', 'Write', 'Read'], outputTokens: 6, wallTimeMs: expect.any(Number), overhead: 'some',
    });
    expect(fail).toMatchObject({ status: 'fail', failureReason: expect.stringMatching(/extra entries/) });
    const job = env.store.get(pass.jobId!);
    expect(job).toMatchObject({ state: 'completed', caller: { session: caller.session } });
    expect(existsSync(job!.cwd)).toBe(false);
    if (isolated) expect(existsSync(job!.workspace!)).toBe(false);
    env.writePolicy(false);
    const refused = await env.sup.smoke({ route: 'pass', caller });
    const reopened = new Store(env.dir); cleanup.push(() => reopened.close());
    expect(reopened.ledger.latestSmoke()).toEqual([refused, fail]);
    expect(reopened.ledger.changes('0', 100, 'smoke').changes.map(change => change.smoke)).toEqual([pass, fail, refused]);
    expect(reopened.ledger.changes().changes.every(change => change.channel === 'jobs')).toBe(true);
  });

  it('extracts reported call names once and marks missing output counts', () => {
    const result = codexExec.extract({
      jobDir: '', stdoutPath: '', stderr: '', exitCode: 0, workspace: null,
      stdout: [
        { type: 'item.started', item: { id: 'one', type: 'mcp_tool_call', tool: 'read' } },
        { type: 'item.started', item: { id: 'two', type: 'command_execution', command: 'private argument' } },
        { type: 'item.completed', item: { id: 'one', type: 'mcp_tool_call', tool: 'read' } },
        { type: 'item.completed', item: { id: 'three', type: 'file_change' } },
        { type: 'turn.completed', usage: { input_tokens: 2 } },
      ].map(record => JSON.stringify(record)).join('\n'),
    });
    expect(result.toolCalls).toEqual(['read', 'command_execution', 'file_change']);
    expect(result.outputTokensReported).toBe(false);
  });
});
