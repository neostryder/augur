import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PolicyFile } from '@augur/core';
import { isTerminal } from '@augur/dispatch-protocol';
import type { Adapter, JobRequest } from '@augur/dispatch-protocol';
import { mcodeExec } from '../src/adapters/mcode-exec.js';
import { codingRouteProblem } from '../src/coding.js';
import { DEFAULT_CONFIG } from '../src/config.js';
import { MemoryAlertSink } from '../src/job-ledger.js';
import { FAKE, makeEnv, until } from './harness.js';
import type { Env } from './harness.js';

const PLAN = Array.from({ length: 60 }, (_, i) => `${i + 1}. Update file-${i}.ts and cover boundary ${i}.`).join('\n');
const FINDING = { file: 'file.ts', line: 1, failingCase: 'The empty input returns a value.' };
const ROUTES = {
  'claude-code-opus': { model: 'claude-api/opus', adapter: 'claude-exec' },
  'claude-api-opus': { model: 'claude-api/opus', adapter: 'anthropic-api' },
  terra: { model: 'codex/terra', adapter: 'codex-exec' },
  'terra-alias': { model: 'codex/terra', adapter: 'codex-exec' },
  'copilot-terra': { model: 'copilot/gpt-6.1-terra', adapter: 'copilot-exec' },
  minimax: { model: 'minimax/MiniMax-M3.1-Flash', adapter: 'mcode-exec' },
  stray: { model: 'test/fake', adapter: 'codex-exec' },
};

vi.setConfig({ testTimeout: 90000 });
const envs: Env[] = [];
afterEach(() => {
  for (const e of envs.splice(0)) { e.sup.stopCoding(); e.dispose(); }
});
const settled = (e: Env, id: string) => until(e.sup, () => {
  const job = e.store.get(id);
  return job && isTerminal(job.state) ? job : null;
}, 80000);

function setup(failures = 0, config: Parameters<typeof makeEnv>[0] = {}, coderDelay = 0, limitedRoute?: string) {
  let e: Env, reviews = 0, writes = 0;
  const planned: Array<{ req: JobRequest; prompt: string }> = [];
  const adapters = ['claude-exec', 'anthropic-api', 'codex-exec', 'copilot-exec', 'mcode-exec'];
  const fakeAdapters: Adapter[] = adapters.map(id => ({
    ...mcodeExec, id, validate: () => null, version: () => null,
    isolation: { root: () => join(e.root, 'copies') },
    plan(req, _route, ctx) {
      planned.push({ req, prompt: ctx.prompt });
      const role = req.stamp?.name;
      const directives = [];
      let answer: string;
      if (role === 'Coding implementation') {
        directives.push(`WRITE-JSON ${JSON.stringify(['file.ts', `edit ${++writes}\n`])}`, `SLEEP ${coderDelay}`);
        answer = 'Files updated.';
      } else if (role === 'Coding review') {
        directives.push('WRITE review-only.txt');
        answer = JSON.stringify(reviews++ < failures ? { verdict: 'fail', findings: [FINDING] } : { verdict: 'pass', findings: [] });
      } else {
        directives.push('WRITE plan-only.txt');
        answer = PLAN;
      }
      const result = req.route === limitedRoute ? { status: 'failed', error: 'rate limit' } : { status: 'succeeded', output: answer };
      directives.push(`STDOUT-JSON ${JSON.stringify({ schemaVersion: 1, ...result, usage: { inputTokens: 80, cacheReadTokens: 30, outputTokens: 12 } })}`);
      return { command: process.execPath, args: [FAKE], cwd: req.cwd, env: {}, stdin: directives.join('\n') };
    },
  }));
  e = makeEnv({ adapters, requirePick: true, ...config }, undefined, { extra: fakeAdapters });
  envs.push(e);
  const cwd = join(e.root, 'project');
  mkdirSync(cwd);
  writeFileSync(join(cwd, 'file.ts'), 'original\n');
  e.writeRoutes(ROUTES);
  const path = join(e.home, 'policy.json'), policy = JSON.parse(readFileSync(path, 'utf8')) as PolicyFile;
  const fixture = policy.providers.test!.models['test/fake']!;
  for (const { model } of Object.values(ROUTES)) {
    const provider = model.split('/')[0]!;
    policy.providers[provider] ??= { ...policy.providers.test!, models: {}, metered: false };
    policy.providers[provider]!.models[model] = { ...fixture, provider, dataTier: 'regulated',
      activities: { write_code: model === 'codex/terra' || model === 'test/fake' ? 'preferred' : 'normal', review_code: 'normal' } };
  }
  policy.balance = { profile: 'neutral', draw: { enabled: false }, gate: { premium: [], paceLift: [] } };
  const savePolicy = () => writeFileSync(path, JSON.stringify(policy));
  savePolicy();
  const sink = new MemoryAlertSink();
  e.store.ledger.setSink(sink);
  function start(dataTier: JobRequest['dataTier'] = 'internal') {
    const result = e.sup.code({ cwd, dataTier, caller: { kind: 'cli' }, prompt: 'Change file.ts.' });
    if ('rejected' in result) throw new Error(result.rejected.reason);
    return result.id;
  }
  return { e, cwd, planned, policy, savePolicy, start, sink };
}

describe('coding workflow', () => {
  it('keeps assigned stage routes through a review retry without requiring a pick', async () => {
    const { e, cwd, planned, policy, savePolicy } = setup(1);
    const model = policy.providers.test!.models['test/fake']!;
    model.askFirst = true;
    model.pause = { until: '2099-01-01T00:00:00Z', weights: null };
    policy.balance!.gate = { premium: ['test/fake'], paceLift: [] };
    savePolicy();
    const result = e.sup.code({ cwd, dataTier: 'internal', caller: { kind: 'mcp', intent: 'automated' }, prompt: 'Change file.ts.',
      routes: { plan: 'stray', code: 'stray', review: 'stray' } });
    if ('rejected' in result) throw new Error(result.rejected.reason);
    expect((await settled(e, result.id)).state).toBe('completed');
    expect(planned.map(entry => entry.req.route)).toEqual(Array(5).fill('stray'));
  });

  it.each([[0, 'completed'], [1, 'completed'], [3, 'failed']] as const)('settles with %i failed reviews as %s', async (failures, state) => {
    const { e, cwd, planned, start, sink } = setup(failures);
    const id = start(), job = await settled(e, id), rounds = Math.min(failures + 1, 3);
    const children = e.store.ledger.get(id)!.children;
    expect(job.state).toBe(state);
    expect(children).toHaveLength(1 + 2 * rounds);
    expect(planned.map(p => p.req.route)).toEqual(['claude-code-opus', ...Array.from({ length: rounds }, () => ['terra', 'minimax']).flat()]);
    expect(children.every(child => child.durationMs !== null && child.usage?.cachedReadTokens === 30)).toBe(true);
    expect(job.usage).toMatchObject({ inputTokens: children.length * 110, cachedReadTokens: children.length * 30, outputTokens: children.length * 12 });
    for (const [index, p] of planned.entries()) {
      if (index === 0) continue;
      expect(p.prompt).toContain('Change file.ts.');
      expect(p.prompt).toContain(PLAN);
      expect(p.prompt).not.toContain('plan-only.txt');
      if (p.req.tools === 'read') expect(p.prompt).toContain(`+edit ${Math.ceil(index / 2)}`);
      if (p.req.tools === 'write' && index > 1) expect(p.prompt).toContain(FINDING.failingCase);
    }
    expect(readFileSync(join(cwd, 'file.ts'), 'utf8')).toBe('original\n');
    expect(existsSync(join(job.workspace!, 'review-only.txt'))).toBe(false);
    expect(JSON.parse(e.sup.result(id)!.answer!)).toEqual(state === 'completed' ? { verdict: 'pass', findings: [] } : { verdict: 'fail', findings: [FINDING] });
    if (state === 'completed') {
      expect(e.sup.apply(id)?.ok).toBe(true);
      expect(readFileSync(join(cwd, 'file.ts'), 'utf8')).toBe(`edit ${rounds}\n`);
      expect(sink.events).toEqual([]);
    } else {
      expect(job.patch).toBeNull();
      expect(sink.events).toMatchObject([{ type: 'job.failed', jobId: e.store.ledger.get(id)!.job.id }]);
    }
  });

  it('applies a MiniMax coding patch and uses a Copilot reviewer when Terra is paused', async () => {
    const { e, start, policy, planned, savePolicy } = setup();
    policy.providers.codex!.models['codex/terra']!.pause = { until: '2099-01-01T00:00:00Z', weights: null };
    policy.roles = { 'coding-code': { activity: 'write_code', callerChooses: false, candidates: ['minimax/minimax'] } };
    savePolicy();
    const id = start();
    expect((await settled(e, id)).state).toBe('completed');
    expect(planned.map(p => p.req.route)).toEqual(['claude-code-opus', 'minimax', 'copilot-terra']);
    expect(planned[2]?.prompt).toContain('+edit 1');
  });

  it('follows an eligible review failover and skips the coder and routes outside the pool', async () => {
    const { e, start, planned } = setup(0, { runner: { ...DEFAULT_CONFIG.runner, failover: 'on' } }, 0, 'minimax');
    e.writeRoutes({ ...ROUTES, minimax: { ...ROUTES.minimax, fallback: ['terra', 'stray', 'copilot-terra'] } });
    const id = start();
    expect((await settled(e, id)).state).toBe('completed');
    expect(planned.map(p => p.req.route)).toEqual(['claude-code-opus', 'terra', 'minimax', 'copilot-terra']);
    const children = e.store.ledger.get(id)!.children;
    expect(children.find(child => child.route === 'copilot-terra')?.retryOf).toBe(children.find(child => child.route === 'minimax')?.id);
  });

  it('refuses the bare route when no planner uses Claude Code', async () => {
    const { e, start, planned } = setup();
    e.writeRoutes({ 'claude-api-opus': ROUTES['claude-api-opus'] });
    expect((await settled(e, start())).reason).toMatch(/claude-api-opus.*claude-exec/);
    expect(planned).toHaveLength(0);
  });

  it('omits MiniMax even with a sensitive or regulated policy rule', () => {
    const { policy } = setup();
    for (const role of ['code', 'review'] as const) {
      const step = { parentId: 'parent', role };
      expect(codingRouteProblem(policy, step, 'internal', 'minimax', ROUTES.minimax)).toBeNull();
      for (const tier of ['sensitive', 'regulated'] as const) expect(codingRouteProblem(policy, step, tier, 'minimax', ROUTES.minimax)).toContain('public or internal');
    }
  });

  it.each([
    [{ codingInputTokens: 100 }, 'input tokens'],
    [{ codingWallMinutes: 0.005 }, 'minutes'],
  ] as const)('alerts once while the coder is running for %o', async (config, message) => {
    const { e, start, sink } = setup(0, config, 1.5), id = start();
    const alert = await until(e.sup, () => sink.events[0]);
    const coder = e.store.ledger.get(alert.jobId)!.job;
    expect(alert).toMatchObject({ type: 'job.coding-tripwire', state: 'running', summary: expect.stringContaining(message) });
    expect(existsSync(join(e.dir, 'jobs', coder.localId, 'cancel.request'))).toBe(false);
    expect((await settled(e, id)).state).toBe('completed');
    expect(sink.events).toHaveLength(1);
  });
});
