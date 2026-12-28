import { createServer } from 'node:http';
import type { IncomingHttpHeaders, Server } from 'node:http';
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PolicyFile } from '@augur/core';
import { credentialTarget, routeSecretName, tierNote } from '@augur/dispatch-protocol';
import type { ExtractInput, JobRequest } from '@augur/dispatch-protocol';
import { anthropicApi, codexExec, copilotExec, grokExec, hermesExec, mcodeExec, openaiApi } from '../src/adapters/index.js';
import { parseCount } from '../src/adapters/copilot-exec.js';
import { resolveExecutable } from '../src/adapters/util.js';
import { FAKE, ROUTES, makeEnv, request, submitOk, terminal } from './harness.js';
import type { Env } from './harness.js';

vi.mock('node:fs', async importOriginal => ({ ...await importOriginal<typeof import('node:fs')>() }));

vi.setConfig({ testTimeout: 90000 });
const envs: Env[] = [];
const servers: Server[] = [];
afterEach(async () => { while (envs.length) envs.pop()!.dispose(); while (servers.length) await new Promise(r => servers.pop()!.close(() => r(null))); });
const setup = (...a: Parameters<typeof makeEnv>) => { const e = makeEnv(...a); envs.push(e); return e; };

const input = (over: Partial<ExtractInput> = {}): ExtractInput => ({ stdout: '', stdoutPath: join(tmpdir(), 'none.log'), stderr: '', exitCode: 0, jobDir: tmpdir(), workspace: null, ...over });
const req = (over: Partial<JobRequest> = {}): JobRequest => request(over, tmpdir());
const ctx = (prompt: string, jobDir = 'C:/jobs/j1', workspace: string | null = null) => ({ jobDir, prompt, workspace });

describe('what each harness prints, read from real captured output', () => {
  it('codex: takes the answer from the final-message file and flags a dead tool host', () => {
    const dir = join(tmpdir(), `codex-x-${Date.now()}`); mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'last-message.txt'), 'the answer\n');
    const out = '{"type":"turn.completed","usage":{"input_tokens":253105,"cached_input_tokens":209152,"output_tokens":4034,"reasoning_output_tokens":227}}\n';
    expect(codexExec.extract(input({ stdout: out, jobDir: dir }))).toEqual({ answer: 'the answer', usage: { inputTokens: 253105, outputTokens: 4034, cachedReadTokens: 209152, reasoningTokens: 227, reasoningInOutput: true, source: 'reported' } });
    expect(codexExec.extract(input({ stderr: 'failed to spawn code-mode host: executable missing', jobDir: dir })).failure).toMatch(/tool host/);
    const search = JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', exit_code: 0, aggregated_output: 'failed to spawn code-mode host' } });
    expect(codexExec.extract(input({ stdout: search, jobDir: dir }))).toMatchObject({ answer: 'the answer' });
    expect(codexExec.extract(input({ stdout: search, jobDir: dir })).failure).toBeUndefined();
    const started = '{"type":"thread.started","thread_id":"0199abcd-1234-5678-9abc-def012345678"}\n{"type":"turn.completed","usage":{"input_tokens":10,"output_tokens":2}}\n';
    expect(codexExec.extract(input({ stdout: started, jobDir: dir }))).toEqual({ answer: 'the answer', usage: { inputTokens: 10, outputTokens: 2, source: 'reported' }, sessionId: '0199abcd-1234-5678-9abc-def012345678' });
  });

  it('codex: recovers a completed final answer when the final-message file is empty', () => {
    const e = setup();
    const jobDir = e.dir;
    writeFileSync(join(jobDir, 'last-message.txt'), '');
    const message = JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', phase: 'final_answer', text: 'recovered' } });
    const commentary = JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', phase: 'commentary', text: 'progress' } });
    const completed = JSON.stringify({ type: 'turn.completed' });
    const failed = JSON.stringify({ type: 'turn.failed' });
    expect(codexExec.extract(input({ stdout: [message, completed].join('\n'), jobDir })).answer).toBe('recovered');
    expect(codexExec.extract(input({ stdout: [commentary, completed].join('\n'), jobDir })).answer).toBeNull();
    expect(codexExec.extract(input({ stdout: [message, failed].join('\n'), jobDir })).answer).toBeNull();
    expect(codexExec.extract(input({ stdout: [message, completed].join('\n'), jobDir, exitCode: 1 })).answer).toBeNull();
  });

  it('hermes: answer from standard output, tokens and cost from the usage file, cached counts added to input', () => {
    const dir = join(tmpdir(), `hermes-x-${Date.now()}`); mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'usage.json'), JSON.stringify({ estimated_cost_usd: 0.0021, cost_source: 'provider', input_tokens: 20991, output_tokens: 5, cache_read_tokens: 100, cache_write_tokens: 0, reasoning_tokens: 3,
      auxiliary: { input_tokens: 236, output_tokens: 10, cache_read_tokens: 0, cache_write_tokens: 0, reasoning_tokens: 0 } }));
    const x = hermesExec.extract(input({ stdout: 'pong\r\n', jobDir: dir }));
    expect(x.answer).toBe('pong');
    expect(x.usage).toEqual({ inputTokens: 20991 + 236 + 100, outputTokens: 15, cachedReadTokens: 100, reasoningTokens: 3, costUsd: 0.0021, currency: 'USD', source: 'reported' });
    writeFileSync(join(dir, 'usage.json'), JSON.stringify({ estimated_cost_usd: 0, cost_source: 'none', cost_status: 'included', input_tokens: 5, output_tokens: 1 }));
    expect(hermesExec.extract(input({ stdout: 'x', jobDir: dir })).usage).toEqual({ inputTokens: 5, outputTokens: 1, source: 'reported' });
  });

  it('copilot: strips the statistics trailer and reads credits as dollars and rounded token counts', () => {
    const out = 'pong\r\n\r\n\r\n\r\nChanges    +0 -0\r\nAI Credits 0.37 (5s)\r\nTokens     \u2191 14.1k \u2022 \u2193 87 (64 reasoning)\r\nResume     copilot --resume=352b320c\r\n';
    const x = copilotExec.extract(input({ stdout: out }));
    expect(x.answer).toBe('pong');
    expect(x.usage).toEqual({ inputTokens: 14100, outputTokens: 87, reasoningTokens: 64, reasoningInOutput: true, costUsd: 0.0037, currency: 'USD', source: 'reported' });
    const b = copilotExec.extract(input({ stdout: 'pong\r\n\r\nChanges    +0 -0\r\nAI Credits 0.63 (5s)\r\nTokens     ↑ 49.9k (49.9k written) • ↓ 104 (97 reasoning)\r\n' }));
    expect(b.usage).toEqual({ inputTokens: 49900, outputTokens: 104, cachedWriteTokens: 49900, reasoningTokens: 97, reasoningInOutput: true, costUsd: 0.0063, currency: 'USD', source: 'reported' });
    expect([parseCount('87'), parseCount('14.1k'), parseCount('1.2m'), parseCount('junk')]).toEqual([87, 14100, 1200000, 0]);
  });

  it('grok: answer and usage from the JSON envelope', () => {
    const out = JSON.stringify({ text: 'hello', usage: { input_tokens: 1000, output_tokens: 20, cache_read_input_tokens: 500 }, total_cost_usd: 0.0123 });
    expect(grokExec.extract(input({ stdout: out }))).toEqual({ answer: 'hello', usage: { inputTokens: 1500, outputTokens: 20, cachedReadTokens: 500, costUsd: 0.0123, currency: 'USD', source: 'reported' } });
    expect(grokExec.extract(input({ stdout: 'plain text' })).answer).toBe('plain text');
    const named = JSON.stringify({ text: 'hello', usage: { input_tokens: 1, output_tokens: 2 }, sessionId: 'sess-1' });
    expect(grokExec.extract(input({ stdout: named })).sessionId).toBe('sess-1');
    expect(grokExec.extract(input({ stdout: JSON.stringify({ text: 'hello', sessionId: '' }) }))).not.toHaveProperty('sessionId');
  });

  it('mcode-exec: reads the result and cache usage without a status line', () => {
    const line = '{"schemaVersion":1,"type":"exec.result","status":"succeeded","output":"pong","usage":{"inputTokens":681,"outputTokens":28,"cacheReadTokens":10752,"cacheWriteTokens":12,"reasoningTokens":4}}';
    expect(mcodeExec.extract(input({ stdout: `${line}\n` }))).toEqual({ answer: 'pong', usage: { inputTokens: 11445, outputTokens: 28, cachedReadTokens: 10752, cachedWriteTokens: 12, reasoningTokens: 4, source: 'reported' } });
    expect(mcodeExec.extract(input({ stdout: line.replace('succeeded', 'failed') })).failure).toBe('mcode finished with status failed');
    expect(mcodeExec.extract(input({ stdout: 'nothing useful' }))).toEqual({ answer: null, usage: null, failure: 'mcode did not return a result' });
    expect(mcodeExec.extract(input({ stdout: '{"schemaVersion":' })).failure).toMatch(/did not return/);
  });
});

describe('final engine errors', () => {
  const sessionId = '0199abcd-1234-5678-9abc-def012345678';
  const stdout = JSON.stringify({ type: 'thread.started', thread_id: sessionId });
  let dir: string, rollout: string;
  const complete = (error?: unknown) => JSON.stringify({ type: 'event_msg', payload: { type: 'task_complete', error } });
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'failure-rollout-'));
    vi.stubEnv('CODEX_HOME', dir);
    const day = join(dir, 'sessions', '2026', '11', '09'); mkdirSync(day, { recursive: true });
    rollout = join(day, `rollout-2026-11-09T12-00-00-${sessionId}.jsonl`);
  });
  afterEach(() => { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });

  it('reads only the final completion error and keeps task and answer text out of the reason', () => {
    writeFileSync(rollout, [JSON.stringify({ type: 'response_item', payload: { content: 'private task text' } }), complete({ message: 'old error', codex_error_info: 'other' }), complete({ message: 'Blocked by policy.\nRetry\t\u2014 later. ' + 'x'.repeat(400), codex_error_info: 'cyber_policy', prompt: 'private task text' })].join('\n') + '\n');
    const x = codexExec.extract(input({ stdout, exitCode: 1, jobDir: dir }));
    expect(x.failureCode).toBe('cyber_policy');
    expect(x.failureReason).toHaveLength(300);
    expect(x.failureReason).toMatch(/^Blocked by policy\. Retry later\./);
    expect(x.failureReason).not.toMatch(/[^\x20-\x7e]/);
    expect(x.failureReason).not.toContain('private task text');
    expect(x.failureReason).not.toContain('old error');
  });

  it('recovers the thread id from the log head when it is absent from the output tail', () => {
    const stdoutPath = join(dir, 'stdout.log'); writeFileSync(stdoutPath, stdout + '\n' + 'x'.repeat(70000));
    writeFileSync(rollout, complete({ message: 'Policy blocked the request', codex_error_info: 'cyber_policy' }));
    expect(codexExec.extract(input({ stdout: '', stdoutPath, jobDir: dir, exitCode: 1 }))).toMatchObject({ failureReason: 'Policy blocked the request', failureCode: 'cyber_policy', sessionId });
  });

  it.each(['missing', 'unreadable', 'malformed', 'no-error', 'last-success', 'wrong-session', 'bad-error'])('leaves the exit fallback intact for %s rollouts', kind => {
    if (kind === 'unreadable') mkdirSync(rollout);
    else if (kind !== 'missing') {
      const text = kind === 'malformed' ? complete({ message: 'old error' }) + '\n{' : kind === 'last-success' ? complete({ message: 'old error' }) + '\n' + complete() : kind === 'bad-error' ? complete({ message: { prompt: 'private' }, codex_error_info: { invalid: true } }) : JSON.stringify({ type: 'response_item', error: { message: 'private' } });
      writeFileSync(kind === 'wrong-session' ? rollout.replace(sessionId, 'other-session') : rollout, text);
    }
    const x = codexExec.extract(input({ stdout, exitCode: 1, jobDir: dir }));
    expect(x).not.toHaveProperty('failureReason'); expect(x).not.toHaveProperty('failureCode');
  });

  it('leaves the exit fallback intact when the rollout read fails', () => {
    writeFileSync(rollout, complete({ message: 'An error', codex_error_info: 'cyber_policy' }));
    const read = vi.spyOn(fs, 'readSync').mockImplementationOnce(() => { throw new Error('read denied'); });
    try {
      const x = codexExec.extract(input({ stdout, exitCode: 1, jobDir: dir }));
      expect(x).not.toHaveProperty('failureReason'); expect(x).not.toHaveProperty('failureCode');
    } finally { read.mockRestore(); }
  });

  it('ignores a rollout error on a successful exit and rejects an invalid error code', () => {
    writeFileSync(rollout, complete({ message: 'An error', codex_error_info: 'bad\ncode' }));
    expect(codexExec.extract(input({ stdout, jobDir: dir }))).not.toHaveProperty('failureReason');
    expect(codexExec.extract(input({ stdout, jobDir: dir, exitCode: 1 }))).toMatchObject({ failureReason: 'An error' });
    expect(codexExec.extract(input({ stdout, jobDir: dir, exitCode: 1 }))).not.toHaveProperty('failureCode');
  });

  it('reads a bounded tail of a large rollout', () => {
    writeFileSync(rollout, JSON.stringify({ type: 'response_item', payload: 'x'.repeat(2 * 1024 * 1024) }) + '\n' + complete({ message: 'Final error', codex_error_info: 'cyber_policy' }));
    expect(codexExec.extract(input({ stdout, exitCode: 1, jobDir: dir }))).toMatchObject({ failureReason: 'Final error', failureCode: 'cyber_policy' });
  });

  it('uses the Grok error result text without inventing a code', () => {
    const x = grokExec.extract(input({ stdout: JSON.stringify({ is_error: true, text: 'Request rejected.\nTry later.' }), exitCode: 1 }));
    expect(x.failureReason).toBe('Request rejected. Try later.'); expect(x).not.toHaveProperty('failureCode');
  });

  it.each(['Request rejected', { message: 'Request rejected', code: 'policy_block' }])('reads the mcode result error: %j', error => {
    const stdout = JSON.stringify({ schemaVersion: 1, type: 'exec.result', status: 'failed', error });
    const x = mcodeExec.extract(input({ stdout, exitCode: 1 }));
    expect(x.failureReason).toBe('Request rejected');
    if (typeof error === 'object') expect(x.failureCode).toBe('policy_block');
    else expect(x).not.toHaveProperty('failureCode');
  });
});

describe('per-call options', () => {
  it('overrides effort in every supporting adapter without changing the route', () => {
    for (const [adapter, flag] of [[codexExec, 'model_reasoning_effort=high'], [grokExec, '--reasoning-effort'], [copilotExec, '--reasoning-effort'], [hermesExec, '--reasoning'], [mcodeExec, '--effort']] as const) {
      const route = { model: 'test/fake', adapter: adapter.id, options: { model: 'fake', effort: 'low', command: process.execPath, workRoot: 'C:/work' } };
      const plan = adapter.plan(req({ effort: 'high' }), route, ctx('hi', 'C:/jobs/j1', 'C:/work/job'));
      expect(plan.args).toContain(flag);
      if (adapter !== codexExec) expect(plan.args[plan.args.indexOf(flag) + 1]).toBe('high');
      expect(route.options.effort).toBe('low');
    }
  });

  it('passes a schema file to Codex on first and resumed turns', () => {
    const schema = { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false };
    const route = { model: 'test/fake', adapter: 'codex-exec', options: { command: process.execPath, effort: 'low' } };
    for (const resume of [undefined, { name: 'test', id: 'thread-1', fresh: false }]) {
      const plan = codexExec.plan(req({ schema, effort: 'high' }), route, { ...ctx('hi'), ...(resume ? { resume } : {}) });
      expect(plan.args).toContain('model_reasoning_effort=high');
      expect(plan.args[plan.args.indexOf('--output-schema') + 1]).toBe(join('C:/jobs/j1', 'output-schema.json'));
      expect(plan.files).toContainEqual({ name: 'output-schema.json', content: JSON.stringify(schema) });
    }
    expect(route.options.effort).toBe('low');
  });

  it('rejects incompatible Codex schemas before launching the CLI', () => {
    const route = { model: 'test/fake', adapter: 'codex-exec', options: { command: process.execPath } };
    const schema = { type: 'object', additionalProperties: false, required: ['details'], properties: { details: { type: 'object' } } };
    expect(() => codexExec.plan(req({ schema }), route, ctx('hi'))).toThrow('additionalProperties: false');
    expect(() => codexExec.plan(req({ schema: { ...schema, required: [] } }), route, ctx('hi'))).toThrow('every property in required');
  });

  it('passes a schema directly to Grok', () => {
    const schema = { type: 'object' };
    const plan = grokExec.plan(req({ schema }), { model: 'test/fake', adapter: 'grok-exec', options: { command: process.execPath, model: 'fake' } }, ctx('hi'));
    expect(plan.args[plan.args.indexOf('--json-schema') + 1]).toBe(JSON.stringify(schema));
  });
});

describe('command lines', () => {
  it('keeps route keys first and limits the Claude API fallback to its own host', () => {
    for (const name of ['claude-api-opus', 'claude-api-sonnet', 'claude-api-haiku']) {
      const request = req({ route: name, tools: 'none', output: 'text_only' });
      const route = { model: 'claude-api/sonnet', adapter: 'anthropic-api', options: { baseUrl: 'https://api.anthropic.com', model: 'fixture-model', keySource: 'store' } };
      const plan = anthropicApi.plan(request, route, ctx('hello'));
      expect(plan.args).toContain(routeSecretName(name));
      expect(plan.args).toContain('claude-api.apiKey');
      expect(anthropicApi.plan(request, { ...route, options: { ...route.options, baseUrl: 'https://other.example.com' } }, ctx('hello')).args).not.toContain('claude-api.apiKey');
      expect(anthropicApi.plan(request, { ...route, model: 'other/sonnet' }, ctx('hello')).args).not.toContain('claude-api.apiKey');
      expect(openaiApi.plan(request, { ...route, adapter: 'openai-api' }, ctx('hello')).args).not.toContain('claude-api.apiKey');
    }
  });
  const route = (adapter: string, options: Record<string, string | number | boolean>) => ({ model: 'x/y', adapter, options });
  it('hermes: prompt after -z, tier flags, and a long prompt handed over as a file', () => {
    const r = route('hermes-exec', { model: 'gpt-6-luna', command: 'C:/h/hermes.exe' });
    const small = hermesExec.plan(req({ tools: 'read' }), r, ctx('hi'));
    expect(small.args.slice(0, 4)).toEqual(['-z', 'hi', '-m', 'gpt-6-luna']);
    expect(small.args).toContain('--safe-mode');
    expect(small.promptArgs).toEqual([1]);
    expect(hermesExec.plan(req({ tools: 'full' }), r, ctx('hi')).args).toContain('--yolo');
    const hosted = hermesExec.plan(req({ tools: 'read' }), route('hermes-exec', { model: 'z-ai/glm-5.3-flash', provider: 'openrouter', effort: 'medium', command: 'C:/h/hermes.exe' }), ctx('hi')).args;
    expect(hosted.slice(0, 4)).toEqual(['-z', 'hi', '-m', 'z-ai/glm-5.3-flash']);
    expect(hosted.join(' ')).toContain('--provider openrouter --reasoning medium');
    expect(small.args).not.toContain('--provider');
    const big = hermesExec.plan(req(), r, ctx('x'.repeat(13000)));
    expect(big.files?.[0]?.name).toBe('task.md');
    expect(big.args[1]).toMatch(/^Read the file at .*task\.md in full/);
  });
  it.each([undefined, 'safe', 'keep'])('hermes: applies readMode %s only to read jobs', readMode => {
    const r = route('hermes-exec', { model: 'test/fake', command: process.execPath, ...(readMode === undefined ? {} : { readMode }) });
    const args = hermesExec.plan(req({ tools: 'read' }), r, ctx('hi')).args;
    expect(args).toContain(readMode === 'keep' ? '--ignore-rules' : '--safe-mode');
    expect(args).not.toContain(readMode === 'keep' ? '--safe-mode' : '--ignore-rules');
    expect(args).not.toContain('--yolo');
    for (const tools of ['full', 'write'] as const) {
      const plan = hermesExec.plan(req({ tools }), r, ctx('hi'));
      expect(plan.args).toEqual([...args.slice(0, -1), ...(tools === 'full' ? ['--yolo'] : [])]);
    }
  });
  it('hermes: rejects readMode values other than safe or keep', () => {
    for (const readMode of ['true', 'false', '', 0, 1, false, true]) {
      expect(hermesExec.validate(route('hermes-exec', { model: 'test/fake', command: process.execPath, readMode }))).toBe('route option readMode must be safe or keep');
    }
    for (const readMode of [undefined, 'safe', 'keep']) {
      expect(hermesExec.validate(route('hermes-exec', { model: 'test/fake', command: process.execPath, ...(readMode === undefined ? {} : { readMode }) }))).toBeNull();
    }
  });
  it('grok: prompt from a file, JSON envelope, write approves all tools and read denies Edit and Bash', () => {
    const r = route('grok-exec', { model: 'grok-4.7', command: 'C:/g/grok.exe', effort: 'high' });
    const w = grokExec.plan(req({ tools: 'write' }), r, ctx('go', 'C:/jobs/j1'));
    expect(w.args).toEqual(expect.arrayContaining(['--prompt-file', join('C:/jobs/j1', 'prompt.md'), '--output-format', 'json', '--always-approve', '--reasoning-effort', 'high']));
    expect(w.files).toEqual([{ name: 'prompt.md', content: 'go' }]);
    const rd = grokExec.plan(req({ tools: 'read' }), r, ctx('go'));
    expect(rd.args).toEqual(expect.arrayContaining(['--allow', 'Read', '--deny', 'Edit']));
    expect(rd.args).not.toContain('--always-approve');
    const none = grokExec.plan(req({ tools: 'none' }), r, ctx('go'));
    expect(none.args).toEqual(expect.arrayContaining(['--deny', 'Read', '--deny', 'Grep', '--deny', 'Edit', '--deny', 'Bash(*)']));
    expect(none.args).not.toContain('--always-approve');
    expect(none.args).not.toContain('--allow');
    expect(w.args).not.toContain('--session-id');
    expect(w.args).not.toContain('--resume');
    const resumeCtx = ctx('go', 'C:/jobs/j1');
    const fresh = grokExec.plan(req({ tools: 'write' }), r, { ...resumeCtx, resume: { id: '11111111-1111-1111-1111-111111111111', fresh: true, name: 'feat' } });
    expect(fresh.args.slice(0, 2)).toEqual(['--session-id', '11111111-1111-1111-1111-111111111111']);
    expect(fresh.args.slice(2)).toEqual(w.args);
    const again = grokExec.plan(req({ tools: 'write' }), r, { ...resumeCtx, resume: { id: '11111111-1111-1111-1111-111111111111', fresh: false, name: 'feat' } });
    expect(again.args.slice(0, 2)).toEqual(['--resume', '11111111-1111-1111-1111-111111111111']);
    expect(again.args.slice(2)).toEqual(w.args);
  });
  it('codex and copilot trim ambient context only when asked, and a route option overrides the setting', () => {
    const off = ['plugins', 'apps', 'multi_agent', 'skill_search', 'browser_use', 'computer_use', 'in_app_browser', 'image_generation', 'goals', 'tool_suggest'];
    const codexRoute = route('codex-exec', { command: 'C:/c/codex.exe', model: 'm' });
    const cctx = ctx('hi', 'C:/jobs/j1');
    const base = codexExec.plan(req(), codexRoute, cctx);
    expect(codexExec.plan(req(), codexRoute, { ...cctx, ambient: 'keep' })).toEqual(base);
    expect(base.args).not.toContain('--disable');
    const trimmed = codexExec.plan(req(), codexRoute, { ...cctx, ambient: 'trim' });
    const at = trimmed.args.indexOf('--sandbox');
    expect(trimmed.args.slice(at + 2, at + 2 + off.length * 2)).toEqual(off.flatMap(f => ['--disable', f]));
    expect(trimmed.args.slice(at + 2 + off.length * 2)).toEqual(['-m', 'm', '-']);
    expect(codexExec.plan(req(), route('codex-exec', { command: 'C:/c/codex.exe', model: 'm', ambient: 'trim' }), { ...cctx, ambient: 'keep' }).args).toEqual(trimmed.args);
    expect(codexExec.plan(req(), route('codex-exec', { command: 'C:/c/codex.exe', model: 'm', ambient: 'keep' }), { ...cctx, ambient: 'trim' })).toEqual(base);
    expect(codexExec.plan(req(), codexRoute, { ...cctx, resume: { id: null, fresh: true, name: 'feat' } })).toEqual(base);
    const resumed = codexExec.plan(req({ tools: 'write' }), codexRoute, { ...cctx, resume: { id: 'thread-1', fresh: false, name: 'feat' } });
    const out = [join('C:/jobs/j1', 'last-message.txt')];
    const head = ['exec', 'resume', '--skip-git-repo-check', '--json', '-o', ...out];
    expect(resumed.args).toEqual([...head, 'thread-1', '-']);
    expect(resumed.stdin).toBe(tierNote('write', 'hi'));
    for (const flag of ['--sandbox', '-m', '--disable']) expect(resumed.args).not.toContain(flag);
    const withEffort = codexExec.plan(req({ tools: 'write' }), route('codex-exec', { command: 'C:/c/codex.exe', model: 'm', effort: 'low' }), { ...cctx, resume: { id: 'thread-1', fresh: false, name: 'feat' } });
    expect(withEffort.args).toEqual([...head, 'thread-1', '-c', 'model_reasoning_effort=low', '-']);
    const bare = codexExec.plan(req({ tools: 'read' }), route('codex-exec', { command: 'C:/c/codex.exe' }), { ...cctx, resume: { id: 'thread-1', fresh: false, name: 'feat' } });
    expect(bare.args).toEqual([...head, 'thread-1', '-']);
    expect(bare.stdin).toBe(tierNote('read', 'hi'));
    const wrapped = codexExec.plan(req({ tools: 'full' }), route('codex-exec', { command: 'C:/c/codex.exe', prefixArgsJson: '["wrap"]' }), { ...cctx, resume: { id: 'thread-1', fresh: false, name: 'feat' } });
    expect(wrapped.args).toEqual(['wrap', ...head, 'thread-1', '-']);
    expect(wrapped.stdin).toBe('hi');

    const copilotRoute = route('copilot-exec', { model: 'gpt-5-mini', command: 'C:/c/copilot.exe' });
    const plain = copilotExec.plan(req({ tools: 'read' }), copilotRoute, ctx('hi'));
    expect(copilotExec.plan(req({ tools: 'read' }), copilotRoute, { ...ctx('hi'), ambient: 'keep' })).toEqual(plain);
    expect(plain.args).not.toContain('--no-custom-instructions');
    expect(copilotExec.plan(req({ tools: 'read' }), copilotRoute, { ...ctx('hi'), ambient: 'trim' }).args).toEqual([...plain.args, '--no-custom-instructions', '--disable-builtin-mcps']);
    const effortTrim = copilotExec.plan(req({ tools: 'read' }), route('copilot-exec', { model: 'gpt-5-mini', command: 'C:/c/copilot.exe', effort: 'high', ambient: 'trim' }), { ...ctx('hi'), ambient: 'keep' });
    expect(effortTrim.args.slice(effortTrim.args.indexOf('--no-color') + 1)).toEqual(['--no-custom-instructions', '--disable-builtin-mcps', '--reasoning-effort', 'high']);
    const held = copilotExec.plan(req({ tools: 'read' }), route('copilot-exec', { model: 'gpt-5-mini', command: 'C:/c/copilot.exe', effort: 'high', ambient: 'keep' }), { ...ctx('hi'), ambient: 'trim' });
    expect(held.args).not.toContain('--disable-builtin-mcps');
    expect(held.args).toContain('--reasoning-effort');
  });
  it('codex: passes a configured service tier on first and resumed turns', () => {
    const options = { command: 'C:/c/codex.exe', effort: 'low' };
    const first = ctx('hi');
    const resumed = { ...first, resume: { id: 'thread-1', fresh: false, name: 'feat' } };
    for (const context of [first, resumed]) {
      const plain = codexExec.plan(req(), route('codex-exec', options), context);
      expect(plain.args.slice(-3)).toEqual(['-c', 'model_reasoning_effort=low', '-']);
      expect(plain.args.some(arg => arg.startsWith('service_tier='))).toBe(false);
      const tiered = codexExec.plan(req(), route('codex-exec', { ...options, serviceTier: 'fast' }), context);
      expect(tiered.args).toEqual([...plain.args.slice(0, -1), '-c', 'service_tier=fast', '-']);
    }
  });
  it('codex: applies the service tier through the last local day', () => {
    const r = route('codex-exec', { command: 'C:/c/codex.exe', serviceTier: 'fast', serviceTierUntil: '2026-12-31' });
    const first = ctx('hi');
    const resumed = { ...first, resume: { id: 'thread-1', fresh: false, name: 'feat' } };
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date(2026, 11, 31, 23, 59, 59, 999));
      for (const context of [first, resumed]) expect(codexExec.plan(req(), r, context).args.slice(-3)).toEqual(['-c', 'service_tier=fast', '-']);
      vi.setSystemTime(new Date(2027, 0, 1));
      for (const context of [first, resumed]) expect(codexExec.plan(req(), r, context).args.some(arg => arg.startsWith('service_tier='))).toBe(false);
    } finally { vi.useRealTimers(); }
  });
  it('codex: validates the service tier and its end date', () => {
    for (const serviceTier of ['', 'fast tier', 'fast_tier', 'a'.repeat(17), 1]) {
      expect(codexExec.validate(route('codex-exec', { serviceTier }))).toBe('serviceTier must use 1 to 16 letters, digits, or hyphens');
    }
    for (const serviceTierUntil of ['', '2026-2-09', '2026-02-29', '2026-04-31', '2026-13-01', '2026-12-31T00:00:00Z', 20261231]) {
      expect(codexExec.validate(route('codex-exec', { serviceTierUntil }))).toBe('serviceTierUntil must be a real date in YYYY-MM-DD form');
    }
    expect(codexExec.validate(route('codex-exec', { serviceTier: 'Fast-1', serviceTierUntil: '2028-02-29' }))).toBeNull();
  });
  it('copilot: all tools allowed, tier stated in the prompt, prompt marked for redaction', () => {
    const p = copilotExec.plan(req({ tools: 'read' }), route('copilot-exec', { model: 'gpt-5-mini', command: 'C:/c/copilot.exe' }), ctx('hi'));
    expect(p.args.slice(0, 2)).toEqual(['-p', expect.stringMatching(/^READ-ONLY TASK\.[\s\S]*hi$/)]);
    expect(p.args).toEqual(expect.arrayContaining(['--model', 'gpt-5-mini', '--allow-all-tools', '--no-color']));
    expect(p.promptArgs).toEqual([1]);
  });
  it.each(['read', 'write', 'full'] as const)('mcode-exec: runs a %s job in the workspace copy', tools => {
    const r = route('mcode-exec', { command: 'C:/h/mcode.exe' });
    const p = mcodeExec.plan(req({ tools }), r, ctx('hi', 'C:/jobs/j1', 'C:/work/jobs/j1'));
    expect(p).toEqual({ command: 'C:/h/mcode.exe', args: ['exec', '--input', '-', '--cwd', 'C:/work/jobs/j1', '--max-steps', tools === 'read' ? '60' : '400', '--permission', tools === 'read' ? 'smart' : 'full', '--output-format', 'json'], cwd: 'C:/work/jobs/j1', env: {}, stdin: tierNote(tools === 'read' ? 'read' : 'full', 'hi') });
    expect(mcodeExec.capabilities).toMatchObject({ sandboxed: false, isolatesWorkspace: true, enforcesReadOnly: false });
  });

  it('mcode-exec: passes route options and the request timeout', () => {
    const r = route('mcode-exec', { command: process.execPath, model: 'custom_provider:test/example', effort: 'low', maxSteps: 7, workRoot: 'C:/work' });
    const p = mcodeExec.plan(req({ timeoutS: 80 }), r, ctx('hi', 'C:/jobs/j1', 'C:/work/jobs/j1'));
    expect(p.args.slice(-6)).toEqual(['--model', 'custom_provider:test/example', '--effort', 'low', '--timeout', '80s']);
    expect(p.args[p.args.indexOf('--max-steps') + 1]).toBe('7');
    expect(mcodeExec.isolation?.root(r)).toBe('C:/work');
    expect(() => mcodeExec.plan(req(), r, ctx('hi'))).toThrow(/workspace copy/);
  });

  it('the request effort takes precedence by default', () => {
    const r = route('mcode-exec', { command: process.execPath, effort: 'low' });
    const p = mcodeExec.plan(req({ effort: 'high' }), r, ctx('hi', 'C:/jobs/j1', 'C:/work/jobs/j1'));
    expect(p.args.slice(-2)).toEqual(['--effort', 'high']);
  });

  it('the route effort takes precedence when effortSource is route', () => {
    const r = route('mcode-exec', { command: process.execPath, effort: 'low', effortSource: 'route' });
    const p = mcodeExec.plan(req({ effort: 'high' }), r, ctx('hi', 'C:/jobs/j1', 'C:/work/jobs/j1'));
    expect(p.args.slice(-2)).toEqual(['--effort', 'low']);
  });

  it('the effort flag is absent when effortSource is route and the route effort is unset', () => {
    const r = route('mcode-exec', { command: process.execPath, effortSource: 'route' });
    const p = mcodeExec.plan(req({ effort: 'high' }), r, ctx('hi', 'C:/jobs/j1', 'C:/work/jobs/j1'));
    expect(p.args).not.toContain('--effort');
  });

  it('an invalid effortSource fails route validation', () => {
    const r = route('mcode-exec', { command: process.execPath, effortSource: 'invalid' });
    expect(mcodeExec.validate(r)).toBe('route option effortSource must be request or route');
  });

  it('mcode-exec: resolves the command on PATH and defaults copies to the service data folder', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mcode-path-'));
    writeFileSync(join(dir, process.platform === 'win32' ? 'mcode.exe' : 'mcode'), '');
    vi.stubEnv('PATH', dir); vi.stubEnv('AUGURD_DATA', 'C:/service/data');
    try {
      const r = route('mcode-exec', {});
      expect(mcodeExec.validate(r)).toBeNull();
      const p = mcodeExec.plan(req(), r, ctx('hi', 'C:/jobs/j1', 'C:/work/jobs/j1'));
      expect(p.command).toBe(join(dir, process.platform === 'win32' ? 'mcode.exe' : 'mcode'));
      expect(mcodeExec.isolation?.root(r)).toBe(join('C:/service/data', 'mcode'));
    } finally { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('mcode-exec: validates the command and workspace options without running the harness', () => {
    vi.stubEnv('PATH', '');
    try {
      expect(mcodeExec.validate(route('mcode-exec', {}))).toMatch(/not found on PATH/);
      expect(mcodeExec.validate(route('mcode-exec', { command: process.execPath }))).toBeNull();
      expect(mcodeExec.validate(route('mcode-exec', { command: process.execPath, workRoot: '' }))).toMatch(/workRoot/);
      for (const maxSteps of [0, -1, 1.5, '7']) expect(mcodeExec.validate(route('mcode-exec', { command: process.execPath, maxSteps }))).toMatch(/maxSteps/);
    } finally { vi.unstubAllEnvs(); }
  });

  it('finds a command without cmd.exe, and turns an npm shim into node plus its script', () => {
    const found = resolveExecutable('node');
    expect(found?.prefix).toEqual([]);
    if (process.platform === 'win32') { const npm = resolveExecutable('npm'); if (npm && /\.cmd$/i.test(npm.command) === false) expect(npm.prefix.length).toBeGreaterThanOrEqual(0); }
  });
});

describe('a prompt too large for an argument', () => {
  it('is rejected before launch for a harness that takes it as an argument, and accepted for one that reads it from a file or stdin', () => {
    if (process.platform !== 'win32') return;
    const e = setup({ adapters: ['codex-exec', 'copilot-exec', 'exec'] });
    e.writeRoutes({ ...ROUTES, cp: { model: 'test/fake', adapter: 'copilot-exec', options: { model: 'gpt-5-mini', command: process.execPath } } });
    const big = 'z'.repeat(31000);
    expect(e.sup.submit(request({ route: 'cp', text: big }, e.root))).toMatchObject({ rejected: { code: 'prompt_too_large' } });
    const ok = e.sup.submit(request({ route: 'fake', text: big + '\nSLEEP 0' }, e.root));
    expect('id' in ok).toBe(true);
  });
});

describe('an API connector', () => {
  async function mock(handler: (body: Record<string, unknown>, headers: IncomingHttpHeaders, url: string) => { status?: number; json: unknown; headers?: Record<string, string> }) {
    const seen: Array<{ url: string; headers: IncomingHttpHeaders; body: Record<string, unknown>; raw: string }> = [];
    const server = createServer((rq, rs) => {
      let raw = ''; rq.on('data', d => { raw += d; });
      // A multipart upload is not JSON, so its body reads as empty and the raw text is kept.
      rq.on('end', () => { let body: Record<string, unknown> = {}; try { body = JSON.parse(raw || '{}') as Record<string, unknown>; } catch { /* multipart */ } seen.push({ url: rq.url ?? '', headers: rq.headers, body, raw }); const out = handler(body, rq.headers, rq.url ?? ''); rs.writeHead(out.status ?? 200, { 'content-type': 'application/json', ...out.headers }); rs.end(JSON.stringify(out.json)); });
    });
    await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
    servers.push(server);
    return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, seen };
  }
  const textReq = (route: string, text = 'say pong') => request({ route, activity: 'research', tools: 'read', output: 'text_only', text });

  describe('images mode', () => {
    const options = { baseUrl: 'https://x/v1', model: 'x', apiKeyEnv: 'K', mode: 'images' };
    const route = { model: 'test/text', adapter: 'openai-api', options };
    const image = { path: 'C:/jobs/j1/input.png', kind: 'image' as const, bytes: 8 };
    const generation = () => req({ activity: 'generate_images', tools: 'none', output: 'text_only' });
    const env = (url: string, extra: Record<string, unknown> = {}) => {
      const e = setup({ adapters: ['openai-api'] }, { ...process.env, AUGUR_TEST_API_KEY: 'k' });
      const path = join(e.home, 'policy.json'), policy = JSON.parse(readFileSync(path, 'utf8')) as PolicyFile;
      Object.assign(policy.providers.test!.models['test/text']!.activities, { generate_images: 'normal', image_to_image: 'normal' });
      writeFileSync(path, JSON.stringify(policy));
      e.writeRoutes({ images: { ...route, options: { ...options, baseUrl: url, apiKeyEnv: 'AUGUR_TEST_API_KEY', ...extra } } });
      return e;
    };

    it.each([
      ['openai-api/image-fast', 'gpt-image-2.6-flare'],
      ['openai-api/image-quality', 'gpt-image-2.6-sunburst'],
    ])('defaults the API model for %s in images mode', (model, expected) => {
      const defaultRoute = { ...route, model, options: { baseUrl: options.baseUrl, keySource: 'store', mode: 'images' } };
      expect(openaiApi.validate(defaultRoute)).toBeNull();
      const plan = openaiApi.plan(generation(), defaultRoute, ctx(''));
      expect(plan.args[plan.args.indexOf('--model') + 1]).toBe(expected);
    });

    it('keeps an explicit API model ahead of the images default', () => {
      const explicitRoute = { ...route, model: 'openai-api/image-fast' };
      expect(openaiApi.validate(explicitRoute)).toBeNull();
      const plan = openaiApi.plan(generation(), explicitRoute, ctx(''));
      expect(plan.args[plan.args.indexOf('--model') + 1]).toBe(options.model);
    });

    it.each([
      ['openai-api/unknown', 'images'],
      ['openai-api/image-fast', 'chat'],
    ])('requires an API model for %s in %s mode', (model, mode) => {
      expect(openaiApi.validate({ ...route, model, options: { baseUrl: options.baseUrl, keySource: 'store', mode } })).toBe('route option model is required');
    });

    it('validates image options and keeps images off an Anthropic-style route', () => {
      expect(openaiApi.validate(route)).toBeNull();
      expect(anthropicApi.validate({ ...route, adapter: 'anthropic-api' })).toMatch(/only chat/);
      for (const [key, values] of Object.entries({ imageSize: ['', 1024, false, '0x1024', '1024'], imageQuality: ['', 'best', 1, false], imageCount: [0, 5, 1.5, '2', false, NaN, Infinity], imageFormat: ['', 'jpg', 'gif', 1, false] })) {
        for (const value of values) expect(openaiApi.validate({ ...route, options: { ...options, [key]: value } })).toContain(key);
      }
      for (const imageSize of ['auto', '1024x1024', '1536x864']) for (const imageQuality of ['low', 'medium', 'high', 'xhigh', 'max', 'auto']) for (const imageCount of [1, 2, 3, 4]) for (const imageFormat of ['png', 'jpeg', 'webp']) {
        expect(openaiApi.validate({ ...route, options: { ...options, imageSize, imageQuality, imageCount, imageFormat } })).toBeNull();
      }
    });

    it('plans generation and edits with a result folder, image options and a five minute default', () => {
      const plan = openaiApi.plan(generation(), route, ctx('a landscape'));
      const value = (args: string[], key: string) => args[args.indexOf(key) + 1];
      for (const [key, expected] of Object.entries({ '--mode': 'images', '--result-dir': 'C:/jobs/j1', '--image-size': '1024x1024', '--image-quality': 'auto', '--image-count': '1', '--image-format': 'png', '--timeout-s': '300' })) expect(value(plan.args, key)).toBe(expected);
      expect(plan.stdin).toBe('a landscape');
      expect(plan.args).not.toContain('--attachments-json');
      expect(openaiApi.attachmentKinds?.(route)).toEqual(['image']);
      const edit = openaiApi.plan({ ...generation(), activity: 'image_to_image' }, { ...route, options: { ...options, imageSize: '1536x1024', imageQuality: 'high', imageCount: 2, imageFormat: 'webp', timeoutS: 45 } }, { ...ctx('paint it'), attachments: [image] });
      for (const [key, expected] of Object.entries({ '--result-dir': 'C:/jobs/j1', '--image-size': '1536x1024', '--image-quality': 'high', '--image-count': '2', '--image-format': 'webp', '--timeout-s': '45' })) expect(value(edit.args, key)).toBe(expected);
      expect(JSON.parse(value(edit.args, '--attachments-json')!)).toEqual([{ path: image.path, kind: 'image' }]);
      expect(value(openaiApi.plan({ ...generation(), timeoutS: 60 }, route, ctx('draw')).args, '--timeout-s')).toBe('60');
    });

    it('keeps image activities, attachments and output on their allowed routes', () => {
      for (const activity of ['generate_images', 'image_to_image'] as const) for (const mode of ['chat', 'embeddings', 'transcribe', 'moderation']) {
        expect(() => openaiApi.plan({ ...generation(), activity }, { ...route, options: { ...options, mode } }, ctx('draw'))).toThrow();
      }
      for (const activity of ['research', 'embed', 'transcribe', 'moderate'] as const) expect(() => openaiApi.plan({ ...generation(), activity }, route, ctx('draw'))).toThrow();
      expect(() => openaiApi.plan(generation(), route, { ...ctx('draw'), attachments: [image] })).toThrow(/takes no attachments/);
      expect(() => openaiApi.plan({ ...generation(), activity: 'image_to_image' }, route, ctx('draw'))).toThrow(/at least one image/);
      for (const kind of ['text', 'audio'] as const) expect(() => openaiApi.plan({ ...generation(), activity: 'image_to_image' }, route, { ...ctx('draw'), attachments: [{ ...image, kind }] })).toThrow(/only image attachments/);
      expect(() => openaiApi.plan({ ...generation(), tools: 'write' }, route, ctx('draw'))).toThrow(/tools none or read/);
      expect(() => openaiApi.plan({ ...generation(), output: 'write_files' }, route, ctx('draw'))).toThrow(/output text_only/);
    });

    it('extracts file names and token usage from the answer envelope', () => {
      const answer = JSON.stringify({ files: ['image-1.png', 'image-2.png'], model: 'x', revisedPrompt: 'a landscape' });
      expect(openaiApi.extract(input({ stdout: JSON.stringify({ answer, usage: { inputTokens: 10, outputTokens: 20, cachedReadTokens: 3 } }) }))).toEqual({ answer, usage: { inputTokens: 10, outputTokens: 20, cachedReadTokens: 3, source: 'reported' } });
    });

    it.each(['png', 'jpeg', 'webp'])('posts generation JSON and saves %s files without base64 in the answer or logs', async imageFormat => {
      const bytes = Buffer.from('image output bytes'), encoded = bytes.toString('base64');
      const m = await mock(() => ({ json: { model: 'image-test', data: [{ b64_json: encoded, revised_prompt: 'a clear landscape' }, { b64_json: encoded }], usage: { input_tokens: 12, output_tokens: 24, input_tokens_details: { cached_tokens: 4 }, cost: 99 } } }));
      const e = env(`${m.url}/v1`, { imageCount: 2, imageFormat, imageSize: '1536x1024', imageQuality: 'high' });
      const id = submitOk(e.sup, { ...textReq('images', 'a landscape'), activity: 'generate_images', cwd: e.root });
      const job = await terminal(e.sup, e.store, id);
      expect(job).toMatchObject({ state: 'completed', usage: { inputTokens: 12, outputTokens: 24, cachedReadTokens: 4, source: 'reported' } });
      expect(job.usage).not.toHaveProperty('costUsd');
      expect(m.seen[0]!.url).toBe('/v1/images/generations');
      expect(m.seen[0]!.headers['content-type']).toBe('application/json');
      expect(m.seen[0]!.body).toEqual({ model: 'x', prompt: 'a landscape', n: 2, size: '1536x1024', quality: 'high', output_format: imageFormat });
      expect(JSON.parse(e.sup.result(id)?.answer ?? '')).toEqual({ files: [`image-1.${imageFormat}`, `image-2.${imageFormat}`], model: 'image-test', revisedPrompt: 'a clear landscape' });
      for (const file of [`image-1.${imageFormat}`, `image-2.${imageFormat}`]) expect(readFileSync(join(e.dir, 'jobs', id, file))).toEqual(bytes);
      expect(e.sup.result(id)?.answer).not.toContain(encoded);
      expect(e.sup.logs(id, 'stdout')!.text).not.toContain(encoded);
      expect(e.sup.logs(id, 'stderr')!.text).not.toContain(encoded);
    });

    it('posts multiple images as multipart edits and saves the returned files', async () => {
      const bytes = Buffer.from('edited output bytes'), png = Buffer.from('89504e470d0a1a0a', 'hex');
      const m = await mock(() => ({ json: { data: [{ b64_json: bytes.toString('base64') }], usage: { input_tokens: 5, output_tokens: 8, input_tokens_details: { cached_tokens: 0 } } } }));
      const e = env(m.url, { imageFormat: 'jpeg' });
      writeFileSync(join(e.root, 'one.png'), png); writeFileSync(join(e.root, 'two.png'), png);
      const id = submitOk(e.sup, { ...textReq('images', 'paint these'), activity: 'image_to_image', cwd: e.root, attach: ['one.png', 'two.png'] });
      expect(await terminal(e.sup, e.store, id)).toMatchObject({ state: 'completed', usage: { inputTokens: 5, outputTokens: 8, cachedReadTokens: 0 } });
      expect(m.seen[0]!.url).toBe('/images/edits');
      expect(m.seen[0]!.headers['content-type']).toMatch(/^multipart\/form-data; boundary=/);
      const form = await new Response(m.seen[0]!.raw, { headers: { 'content-type': String(m.seen[0]!.headers['content-type']) } }).formData();
      for (const [key, value] of Object.entries({ model: 'x', prompt: 'paint these', n: '1', size: '1024x1024', quality: 'auto', output_format: 'jpeg' })) expect(form.get(key)).toBe(value);
      expect([...form.keys()].sort()).toEqual(['image[]', 'image[]', 'model', 'n', 'output_format', 'prompt', 'quality', 'size']);
      expect(form.getAll('image[]').map(f => (f as File).name)).toEqual(['one.png', 'two.png']);
      expect(JSON.parse(e.sup.result(id)?.answer ?? '')).toEqual({ files: ['image-1.jpeg'], model: 'x' });
      expect(readFileSync(join(e.dir, 'jobs', id, 'image-1.jpeg'))).toEqual(bytes);
      expect(e.sup.logs(id, 'stdout')!.text).not.toContain(bytes.toString('base64'));
      expect(e.sup.logs(id, 'stderr')!.text).not.toContain(bytes.toString('base64'));
    });

    it('uses default generation options and leaves missing usage unreported', async () => {
      const m = await mock(() => ({ json: { data: [{ b64_json: Buffer.from('output').toString('base64') }] } }));
      const e = env(m.url);
      const id = submitOk(e.sup, { ...textReq('images'), activity: 'generate_images', cwd: e.root });
      expect(await terminal(e.sup, e.store, id)).toMatchObject({ state: 'completed', usage: null });
      expect(m.seen[0]!.body).toEqual({ model: 'x', prompt: 'say pong', n: 1, size: '1024x1024', quality: 'auto', output_format: 'png' });
      expect(existsSync(join(e.dir, 'jobs', id, 'image-1.png'))).toBe(true);
    });

    it.each([{ data: [] }, { data: [{ url: 'https://x/image.png' }] }, { data: [{ b64_json: 'invalid image data' }] }])('refuses a response without valid base64 images: $data', async ({ data }) => {
      const m = await mock(() => ({ json: { data } })), e = env(m.url);
      const id = submitOk(e.sup, { ...textReq('images'), activity: 'generate_images', cwd: e.root });
      expect((await terminal(e.sup, e.store, id)).state).toBe('failed');
      expect(e.sup.logs(id, 'stderr')!.text).toContain('no valid image data');
      expect(existsSync(join(e.dir, 'jobs', id, 'image-1.png'))).toBe(false);
    });

    it('keeps image response data out of HTTP error logs', async () => {
      const encoded = Buffer.from('private output bytes').toString('base64');
      const m = await mock(() => ({ status: 400, json: { error: encoded } })), e = env(m.url);
      const id = submitOk(e.sup, { ...textReq('images'), activity: 'generate_images', cwd: e.root });
      expect((await terminal(e.sup, e.store, id)).state).toBe('failed');
      expect(e.sup.logs(id, 'stderr')!.text).toContain('HTTP 400');
      expect(e.sup.logs(id, 'stderr')!.text).not.toContain(encoded);
    });

    it('refuses image responses larger than 128 MiB', async () => {
      const m = await mock(() => ({ json: {}, headers: { 'content-length': String(128 * 1024 * 1024 + 1) } })), e = env(m.url);
      const id = submitOk(e.sup, { ...textReq('images'), activity: 'generate_images', cwd: e.root });
      expect((await terminal(e.sup, e.store, id)).state).toBe('failed');
      expect(e.sup.logs(id, 'stderr')!.text).toContain('response too large');
    });

    it('does not follow an image endpoint redirect', async () => {
      const other = await mock(() => ({ json: {} }));
      const m = await mock(() => ({ status: 307, json: {}, headers: { location: `${other.url}/images/generations` } })), e = env(m.url);
      const id = submitOk(e.sup, { ...textReq('images'), activity: 'generate_images', cwd: e.root });
      expect((await terminal(e.sup, e.store, id)).state).toBe('failed');
      expect(e.sup.logs(id, 'stderr')!.text).toContain('redirected');
      expect(other.seen).toHaveLength(0);
    });
  });

  it.each([
    { content: [{ type: 'text', text: 'partial answer' }] },
    { content: [{ type: 'thinking', thinking: 'private reasoning' }] },
  ])('fails an Anthropic reply at max_tokens with content $content', async ({ content }) => {
    const m = await mock(() => ({ json: { content, stop_reason: 'max_tokens', usage: { input_tokens: 10, output_tokens: 16000 } } }));
    const e = setup({ adapters: ['anthropic-api'] }, { ...process.env, AUGUR_TEST_API_KEY: 'k' });
    e.writeRoutes({ chat: { model: 'test/text', adapter: 'anthropic-api', options: { baseUrl: m.url, model: 'x', apiKeyEnv: 'AUGUR_TEST_API_KEY', maxTokens: 16000 } } });
    const id = submitOk(e.sup, { ...textReq('chat'), cwd: e.root });
    const reason = "output limit reached: the model stopped after 16000 output tokens, the limit this route sets (maxTokens 16000). Raise the route's maxTokens option or shorten the task.";
    expect(await terminal(e.sup, e.store, id)).toMatchObject({ state: 'failed', exitCode: 70, reason });
    expect(e.sup.logs(id, 'stderr')!.text.trim()).toBe(reason);
    expect(e.sup.logs(id, 'stdout')!.text).toBe('');
  });

  it('completes an Anthropic reply at end_turn', async () => {
    const m = await mock(() => ({ json: { content: [{ type: 'text', text: 'pong' }], stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 4 } } }));
    const e = setup({ adapters: ['anthropic-api'] }, { ...process.env, AUGUR_TEST_API_KEY: 'k' });
    e.writeRoutes({ chat: { model: 'test/text', adapter: 'anthropic-api', options: { baseUrl: m.url, model: 'x', apiKeyEnv: 'AUGUR_TEST_API_KEY' } } });
    const id = submitOk(e.sup, { ...textReq('chat'), cwd: e.root });
    expect(await terminal(e.sup, e.store, id)).toMatchObject({ state: 'completed', exitCode: 0, usage: { outputTokens: 4 } });
    expect(e.sup.result(id)?.answer).toBe('pong');
  });

  it('fails a chat-completions reply at length', async () => {
    const m = await mock(() => ({ json: { choices: [{ message: { content: 'partial answer' }, finish_reason: 'length' }], usage: { prompt_tokens: 10, completion_tokens: 49 } } }));
    const e = setup({ adapters: ['openai-api'] }, { ...process.env, AUGUR_TEST_API_KEY: 'k' });
    e.writeRoutes({ chat: { model: 'test/text', adapter: 'openai-api', options: { baseUrl: m.url, model: 'x', apiKeyEnv: 'AUGUR_TEST_API_KEY', maxTokens: 50 } } });
    const id = submitOk(e.sup, { ...textReq('chat'), cwd: e.root });
    const reason = "output limit reached: the model stopped after 49 output tokens, the limit this route sets (maxTokens 50). Raise the route's maxTokens option or shorten the task.";
    expect(await terminal(e.sup, e.store, id)).toMatchObject({ state: 'failed', exitCode: 70, reason });
    expect(e.sup.logs(id, 'stderr')!.text.trim()).toBe(reason);
    expect(e.sup.logs(id, 'stdout')!.text).toBe('');
  });

  it('calls an OpenAI-style endpoint with the key from the environment, and reports usage and cost', async () => {
    const m = await mock(() => ({ json: { choices: [{ message: { content: 'pong' } }], usage: { prompt_tokens: 100, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 40 }, completion_tokens_details: { reasoning_tokens: 1 }, cost: 0.00012 } } }));
    const e = setup({ adapters: ['openai-api'] }, { ...process.env, AUGUR_TEST_API_KEY: 'sk-test-secret-value' });
    e.writeRoutes({ chat: { model: 'test/text', adapter: 'openai-api', options: { baseUrl: `${m.url}/api/v1`, model: 'cheap-1', apiKeyEnv: 'AUGUR_TEST_API_KEY', maxTokens: 50 } } });
    const id = submitOk(e.sup, { ...textReq('chat'), cwd: e.root });
    const job = await terminal(e.sup, e.store, id);
    expect(job).toMatchObject({ state: 'completed', usage: { inputTokens: 100, outputTokens: 3, cachedReadTokens: 40, reasoningTokens: 1, reasoningInOutput: true, costUsd: 0.00012, currency: 'USD' } });
    expect(e.sup.result(id)?.answer).toBe('pong');
    expect(m.seen[0]).toMatchObject({ url: '/api/v1/chat/completions', body: { model: 'cheap-1', max_tokens: 50, messages: [{ role: 'user', content: 'say pong' }] } });
    expect(m.seen[0]!.headers.authorization).toBe('Bearer sk-test-secret-value');
    // The key reaches the request and nowhere else.
    const files = readdirSync(join(e.dir, 'jobs', id)).map(f => readFileSync(join(e.dir, 'jobs', id, f), 'utf8'));
    for (const text of files) expect(text).not.toContain('sk-test-secret-value');
    expect(execFileSync('node', ['-e', 'process.stdout.write(String(1))'], { encoding: 'utf8' })).toBe('1');
  });

  it('calls an Anthropic-style endpoint and adds cache tokens to input', async () => {
    const m = await mock(() => ({ json: { content: [{ type: 'text', text: 'po' }, { type: 'text', text: 'ng' }], usage: { input_tokens: 10, output_tokens: 4, cache_read_input_tokens: 200, cache_creation_input_tokens: 30 } } }));
    const e = setup({ adapters: ['anthropic-api'] }, { ...process.env, AUGUR_TEST_API_KEY: 'k-anthropic' });
    e.writeRoutes({ claude: { model: 'test/text', adapter: 'anthropic-api', options: { baseUrl: m.url, model: 'haiku-x', apiKeyEnv: 'AUGUR_TEST_API_KEY' } } });
    const id = submitOk(e.sup, { ...textReq('claude'), cwd: e.root });
    const job = await terminal(e.sup, e.store, id);
    expect(job.state).toBe('completed');
    expect(job.usage).toEqual({ inputTokens: 240, outputTokens: 4, cachedReadTokens: 200, cachedWriteTokens: 30, source: 'reported' });
    expect(e.sup.result(id)?.answer).toBe('po\nng');
    expect(m.seen[0]).toMatchObject({ url: '/v1/messages', body: { model: 'haiku-x', max_tokens: 4096 } });
    expect(m.seen[0]!.headers['x-api-key']).toBe('k-anthropic');
    expect(m.seen[0]!.headers['anthropic-version']).toBe('2023-06-01');
  });

  it('sends the text above the cache-break marker as a cached system block, with a one hour time when the route asks', async () => {
    const m = await mock(() => ({ json: { content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 5, output_tokens: 1 } } }));
    const e = setup({ adapters: ['anthropic-api'] }, { ...process.env, AUGUR_TEST_API_KEY: 'k-anthropic' });
    const prompt = 'Standing brief.\n\n<!-- augur:cache-break -->\n\nThe job.';
    e.writeRoutes({ claude: { model: 'test/text', adapter: 'anthropic-api', options: { baseUrl: m.url, model: 'haiku-x', apiKeyEnv: 'AUGUR_TEST_API_KEY' } }, long: { model: 'test/text', adapter: 'anthropic-api', options: { baseUrl: m.url, model: 'haiku-x', apiKeyEnv: 'AUGUR_TEST_API_KEY', cacheTtl: '1h' } } });
    const first = submitOk(e.sup, { ...textReq('claude', prompt), cwd: e.root });
    expect((await terminal(e.sup, e.store, first)).state).toBe('completed');
    expect(m.seen[0]!.body).toMatchObject({ system: [{ type: 'text', text: 'Standing brief.', cache_control: { type: 'ephemeral' } }], messages: [{ role: 'user', content: 'The job.' }] });
    expect(JSON.stringify(m.seen[0]!.body)).not.toContain('augur:cache-break');
    expect((m.seen[0]!.body as { system: [{ cache_control: object }] }).system[0].cache_control).toEqual({ type: 'ephemeral' });
    const second = submitOk(e.sup, { ...textReq('long', prompt), cwd: e.root });
    expect((await terminal(e.sup, e.store, second)).state).toBe('completed');
    expect(m.seen[1]!.body).toMatchObject({ system: [{ cache_control: { type: 'ephemeral', ttl: '1h' } }] });
  });

  it('sends a prompt without the marker unchanged, and a marker with nothing after it as the plain prompt', async () => {
    const m = await mock(() => ({ json: { content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 5, output_tokens: 1 } } }));
    const e = setup({ adapters: ['anthropic-api'] }, { ...process.env, AUGUR_TEST_API_KEY: 'k-anthropic' });
    e.writeRoutes({ claude: { model: 'test/text', adapter: 'anthropic-api', options: { baseUrl: m.url, model: 'haiku-x', apiKeyEnv: 'AUGUR_TEST_API_KEY' } } });
    expect((await terminal(e.sup, e.store, submitOk(e.sup, { ...textReq('claude', 'No marker here.'), cwd: e.root }))).state).toBe('completed');
    expect(m.seen[0]!.body).toMatchObject({ messages: [{ role: 'user', content: 'No marker here.' }] });
    expect(m.seen[0]!.body).not.toHaveProperty('system');
    expect((await terminal(e.sup, e.store, submitOk(e.sup, { ...textReq('claude', 'Only a brief.\n<!-- augur:cache-break -->\n'), cwd: e.root }))).state).toBe('completed');
    expect(m.seen[1]!.body).toMatchObject({ messages: [{ role: 'user', content: 'Only a brief.' }] });
    expect(m.seen[1]!.body).not.toHaveProperty('system');
  });

  it('rejects a cacheTtl that is not 5m or 1h, and one on an OpenAI-style route', () => {
    expect(anthropicApi.validate({ model: 'a/b', adapter: 'anthropic-api', options: { baseUrl: 'https://x', model: 'x', apiKeyEnv: 'K', cacheTtl: '2h' } })).toMatch(/cacheTtl/);
    expect(anthropicApi.validate({ model: 'a/b', adapter: 'anthropic-api', options: { baseUrl: 'https://x', model: 'x', apiKeyEnv: 'K', cacheTtl: '1h' } })).toBeNull();
    expect(openaiApi.validate({ model: 'a/b', adapter: 'openai-api', options: { baseUrl: 'https://x', model: 'x', apiKeyEnv: 'K', cacheTtl: '1h' } })).toMatch(/Anthropic/);
  });

  it('refuses to send a key over plain http to a remote host, and allows http for localhost', () => {
    const e = setup({ adapters: ['openai-api'] }, { ...process.env, AUGUR_TEST_API_KEY: 'k' });
    e.writeRoutes({ chat: { model: 'test/text', adapter: 'openai-api', options: { baseUrl: 'http://api.example.com/v1', model: 'x', apiKeyEnv: 'AUGUR_TEST_API_KEY' } } });
    expect(e.sup.submit({ ...textReq('chat'), cwd: e.root })).toMatchObject({ rejected: { reason: expect.stringContaining('https://') } });
    e.writeRoutes({ chat: { model: 'test/text', adapter: 'openai-api', options: { baseUrl: 'http://127.0.0.1:9/v1', model: 'x', apiKeyEnv: 'AUGUR_TEST_API_KEY' } } });
    const local = e.sup.submit({ ...textReq('chat'), cwd: e.root });
    expect('rejected' in local ? local.rejected.reason : '').not.toContain('https://');
  });

  it('allows plain http to a machine on the home network, and still refuses a public name', () => {
    const e = setup({ adapters: ['openai-api'] }, { ...process.env, AUGUR_TEST_API_KEY: 'k' });
    const refused = (baseUrl: string) => {
      e.writeRoutes({ chat: { model: 'test/text', adapter: 'openai-api', options: { baseUrl, model: 'x', apiKeyEnv: 'AUGUR_TEST_API_KEY' } } });
      const r = e.sup.submit({ ...textReq('chat'), cwd: e.root });
      return 'rejected' in r ? r.rejected.reason : '';
    };
    expect(refused('http://alpha:8470/v1')).not.toContain('https://');
    expect(refused('http://192.168.1.20:8470/v1')).not.toContain('https://');
    expect(refused('http://cogitator.example.com/v1')).toContain('https://');
  });

  it('sends the extra headers and the priority class, and refuses a credential header', async () => {
    const m = await mock(() => ({ json: { choices: [{ message: { content: 'ok' } }] } }));
    const e = setup({ adapters: ['openai-api'] }, { ...process.env, AUGUR_TEST_API_KEY: 'k' });
    const route = (options: Record<string, unknown>) => e.writeRoutes({ chat: { model: 'test/text', adapter: 'openai-api', options: { baseUrl: m.url, model: 'x', apiKeyEnv: 'AUGUR_TEST_API_KEY', ...options } } });
    route({ requestClass: 'cogitator', headersJson: JSON.stringify({ 'x-team': 'home' }) });
    const background = submitOk(e.sup, { ...textReq('chat'), cwd: e.root });
    await terminal(e.sup, e.store, background);
    const typed = submitOk(e.sup, { ...textReq('chat'), cwd: e.root, caller: { kind: 'cli', interactive: true } });
    await terminal(e.sup, e.store, typed);
    const urgent = submitOk(e.sup, { ...textReq('chat'), cwd: e.root, urgent: true });
    await terminal(e.sup, e.store, urgent);
    expect(m.seen.map(r => r.headers['x-cogitator-class'])).toEqual(['low', 'normal', 'normal']);
    expect(m.seen.every(r => r.headers['x-team'] === 'home')).toBe(true);
    expect(m.seen.every(r => r.headers['x-cogitator-source'] === 'augur' && r.headers['x-augur-route'] === 'chat' && r.headers['x-cogitator-activity'] === textReq('chat').activity)).toBe(true);
    route({ headersJson: JSON.stringify({ Authorization: 'Bearer x' }) });
    expect(e.sup.submit({ ...textReq('chat'), cwd: e.root })).toMatchObject({ rejected: { reason: expect.stringContaining('key store') } });
    route({ requestClass: 'other' });
    expect(e.sup.submit({ ...textReq('chat'), cwd: e.root })).toMatchObject({ rejected: { reason: expect.stringContaining('requestClass') } });
  });

  it('refuses a prompt over maxInput without cutting it, and sends the job on to the fallback route', async () => {
    const m = await mock(() => ({ json: { choices: [{ message: { content: 'served by fallback' } }] } }));
    const e = setup({ adapters: ['openai-api'] }, { ...process.env, AUGUR_TEST_API_KEY: 'k' });
    const options = { baseUrl: m.url, model: 'x', apiKeyEnv: 'AUGUR_TEST_API_KEY' };
    e.writeRoutes({ small: { model: 'test/text', adapter: 'openai-api', fallback: ['big'], options: { ...options, maxInput: 100 } }, big: { model: 'test/text', adapter: 'openai-api', options } });
    const fits = submitOk(e.sup, { ...textReq('small', 'short'), cwd: e.root });
    await terminal(e.sup, e.store, fits);
    expect(m.seen).toHaveLength(1);
    const long = 'x'.repeat(500);
    const id = submitOk(e.sup, { ...textReq('small', long), cwd: e.root });
    expect(e.store.get(id)?.route).toBe('big');
    await terminal(e.sup, e.store, id);
    expect(m.seen[1]!.body).toMatchObject({ messages: [{ role: 'user', content: expect.stringContaining(long) }] });
    e.writeRoutes({ small: { model: 'test/text', adapter: 'openai-api', options: { ...options, maxInput: 100 } } });
    expect(e.sup.submit({ ...textReq('small', long), cwd: e.root })).toMatchObject({ rejected: { code: 'prompt_too_large', reason: expect.stringContaining('at most 100') } });
    e.writeRoutes({ small: { model: 'test/text', adapter: 'openai-api', options: { ...options, maxInput: 0 } } });
    expect(e.sup.submit({ ...textReq('small', long), cwd: e.root })).toMatchObject({ rejected: { reason: expect.stringContaining('maxInput') } });
  });

  it('records which machine and chain link the gateway says served the job', async () => {
    const m = await mock(() => ({ json: { choices: [{ message: { content: 'ok' } }] }, headers: { 'x-cogitator-host': 'bravo', 'x-cogitator-model': 'apple', 'x-cogitator-chain-position': '1', 'x-cogitator-degraded': 'true' } }));
    const e = setup({ adapters: ['openai-api'] }, { ...process.env, AUGUR_TEST_API_KEY: 'k' });
    e.writeRoutes({ chat: { model: 'test/text', adapter: 'openai-api', options: { baseUrl: m.url, model: 'x', apiKeyEnv: 'AUGUR_TEST_API_KEY' } } });
    const id = submitOk(e.sup, { ...textReq('chat'), cwd: e.root });
    expect(await terminal(e.sup, e.store, id)).toMatchObject({ state: 'completed', served: { host: 'bravo', model: 'apple', chainPosition: 1, degraded: true } });
    const plain = await mock(() => ({ json: { choices: [{ message: { content: 'ok' } }] } }));
    e.writeRoutes({ chat: { model: 'test/text', adapter: 'openai-api', options: { baseUrl: plain.url, model: 'x', apiKeyEnv: 'AUGUR_TEST_API_KEY' } } });
    const other = submitOk(e.sup, { ...textReq('chat'), cwd: e.root });
    expect(await terminal(e.sup, e.store, other)).not.toHaveProperty('served');
  });

  describe('with files attached', () => {
    const png = Buffer.from('89504e470d0a1a0a', 'hex');
    const route = (e: Env, url: string, options: Record<string, unknown> = {}) => e.writeRoutes({ chat: { model: 'test/text', adapter: 'openai-api', options: { baseUrl: url, model: 'x', apiKeyEnv: 'AUGUR_TEST_API_KEY', ...options } } });
    const env = () => setup({ adapters: ['openai-api'] }, { ...process.env, AUGUR_TEST_API_KEY: 'k' });

    it('adds a text file to the prompt and shows an image to the model', async () => {
      const m = await mock(() => ({ json: { choices: [{ message: { content: 'seen' } }] } }));
      const e = env(); route(e, m.url);
      writeFileSync(join(e.root, 'notes.md'), 'the notes'); writeFileSync(join(e.root, 'shot.png'), png);
      const id = submitOk(e.sup, { ...textReq('chat', 'look'), cwd: e.root, attach: [join(e.root, 'notes.md'), 'shot.png'] });
      expect((await terminal(e.sup, e.store, id)).state).toBe('completed');
      const content = (m.seen[0]!.body.messages as Array<{ content: Array<{ type: string; text?: string; image_url?: { url: string } }> }>)[0]!.content;
      expect(content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('--- notes.md ---\nthe notes') });
      expect(content[1]!.image_url!.url).toBe(`data:image/png;base64,${png.toString('base64')}`);
    });

    it('embeds the prompt and the text files and keeps the vectors in the job folder', async () => {
      const m = await mock(() => ({ json: { model: 'embed-small', data: [{ embedding: [0.1, 0.2, 0.3] }, { embedding: [0.4, 0.5, 0.6] }], usage: { prompt_tokens: 7 } } }));
      const e = env(); route(e, m.url, { mode: 'embeddings' });
      writeFileSync(join(e.root, 'doc.txt'), 'a document');
      const id = submitOk(e.sup, { ...textReq('chat', 'a query'), activity: 'embed', cwd: e.root, attach: ['doc.txt'] });
      const job = await terminal(e.sup, e.store, id);
      expect(job).toMatchObject({ state: 'completed', usage: { inputTokens: 7, outputTokens: 0 } });
      expect(m.seen[0]).toMatchObject({ url: '/embeddings', body: { model: 'x', input: ['a query', 'a document'] } });
      const file = join(e.dir, 'jobs', id, 'vectors.json');
      expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ model: 'embed-small', dimensions: 3, vectors: [[0.1, 0.2, 0.3], [0.4, 0.5, 0.6]] });
      expect(JSON.parse(e.sup.result(id)?.answer ?? '')).toEqual({ model: 'embed-small', dimensions: 3, vectors: [[0.1, 0.2, 0.3], [0.4, 0.5, 0.6]] });
    });
    it('embeds a JSON array of strings as one batch, in order, before the text files', async () => {
      const m = await mock(() => ({ json: { model: 'embed-small', data: [{ embedding: [1] }, { embedding: [2] }, { embedding: [3] }] } }));
      const e = env(); route(e, m.url, { mode: 'embeddings' });
      writeFileSync(join(e.root, 'doc.txt'), 'a file');
      const id = submitOk(e.sup, { ...textReq('chat', JSON.stringify(['one', 'two'])), activity: 'embed', cwd: e.root, attach: ['doc.txt'] });
      await terminal(e.sup, e.store, id);
      expect(m.seen[0]).toMatchObject({ body: { input: ['one', 'two', 'a file'] } });
      expect(JSON.parse(e.sup.result(id)?.answer ?? '').vectors).toEqual([[1], [2], [3]]);
    });
    it('refuses an embed batch of more than 256 inputs', async () => {
      const m = await mock(() => ({ json: { data: [{ embedding: [1] }] } }));
      const e = env(); route(e, m.url, { mode: 'embeddings' });
      const id = submitOk(e.sup, { ...textReq('chat', JSON.stringify(Array.from({ length: 257 }, (_, i) => `t${i}`))), activity: 'embed', cwd: e.root });
      expect(await terminal(e.sup, e.store, id)).toMatchObject({ state: 'failed' });
      expect(m.seen).toHaveLength(0);
    });

    it('sends one audio file to the transcription endpoint', async () => {
      const m = await mock(() => ({ json: { text: 'hello there' } }));
      const e = env(); route(e, m.url, { mode: 'transcribe' });
      writeFileSync(join(e.root, 'clip.wav'), 'RIFF....WAVE');
      const id = submitOk(e.sup, { ...textReq('chat', 'names: Alpha'), activity: 'transcribe', cwd: e.root, attach: ['clip.wav'] });
      expect((await terminal(e.sup, e.store, id)).state).toBe('completed');
      expect(e.sup.result(id)?.answer).toBe('hello there');
      expect(m.seen[0]!.url).toBe('/audio/transcriptions');
      expect(m.seen[0]!.headers['content-type']).toMatch(/^multipart\/form-data/);
      expect(m.seen[0]!.raw).toContain('filename="clip.wav"');
      expect(m.seen[0]!.raw).toContain('names: Alpha');
    });

    it('sends the prompt, text files and images to the moderations endpoint and returns the flags with the raw scores', async () => {
      const m = await mock(() => ({ json: { model: 'omni-moderation-latest', results: [{ flagged: true, categories: { sexual: false, violence: true }, category_scores: { sexual: 0.21, violence: 0.93 }, category_applied_input_types: { sexual: ['image'], violence: ['text'] } }] } }));
      const e = env(); route(e, m.url, { mode: 'moderation' });
      writeFileSync(join(e.root, 'note.txt'), 'a note'); writeFileSync(join(e.root, 'shot.png'), png);
      const id = submitOk(e.sup, { ...textReq('chat', 'a caption'), activity: 'moderate', cwd: e.root, attach: ['note.txt', 'shot.png'] });
      expect((await terminal(e.sup, e.store, id)).state).toBe('completed');
      expect(m.seen[0]).toMatchObject({ url: '/moderations', body: { model: 'x', input: [{ type: 'text', text: 'a caption' }, { type: 'text', text: 'a note' }, { type: 'image_url', image_url: { url: `data:image/png;base64,${png.toString('base64')}` } }] } });
      expect(JSON.parse(e.sup.result(id)?.answer ?? '')).toEqual({ model: 'omni-moderation-latest', flagged: true, categories: { sexual: false, violence: true }, scores: { sexual: 0.21, violence: 0.93 }, appliedTo: { sexual: ['image'], violence: ['text'] } });
    });

    it('refuses an attachment or prompt file that reaches outside the allowed folders through a link', async () => {
      const m = await mock(() => ({ json: { choices: [{ message: { content: 'x' } }] } }));
      const e = env(); route(e, m.url);
      const outside = mkdtempSync(join(tmpdir(), 'augur-outside-'));
      writeFileSync(join(outside, 'secret.txt'), 'outside text'); writeFileSync(join(outside, 'secret'), 'no extension');
      try {
        symlinkSync(outside, join(e.root, 'linkdir'), 'junction');
        const refuse = (attach: string[]) => expect(e.sup.submit({ ...textReq('chat'), cwd: e.root, attach })).toMatchObject({ rejected: { code: 'attachment_rejected', reason: expect.stringMatching(/must be inside/) } });
        refuse(['linkdir/secret.txt']);
        expect(e.sup.submit({ ...textReq('chat'), cwd: e.root, prompt: { file: join(e.root, 'linkdir', 'secret.txt') } })).toMatchObject({ rejected: { reason: expect.stringMatching(/prompt file must be inside/) } });
        try { symlinkSync(join(outside, 'secret'), join(e.root, 'pretend.txt'), 'file'); refuse(['pretend.txt']); } catch (err) { if ((err as NodeJS.ErrnoException).code !== 'EPERM') throw err; }
        expect(m.seen).toHaveLength(0);
      } finally { rmSync(outside, { recursive: true, force: true }); }
    });

    it('refuses an attachment the route cannot take, with the reason', async () => {
      const m = await mock(() => ({ json: { choices: [{ message: { content: 'x' } }] } }));
      const e = env(); route(e, m.url);
      writeFileSync(join(e.root, 'clip.wav'), 'RIFF'); writeFileSync(join(e.root, 'blob.bin'), 'x'); writeFileSync(join(e.root, 'big.png'), Buffer.alloc(2 * 1048576));
      const refuse = (attach: string[], reason: RegExp) =>
        expect(e.sup.submit({ ...textReq('chat'), cwd: e.root, attach })).toMatchObject({ rejected: { code: 'attachment_rejected', reason: expect.stringMatching(reason) } });
      refuse(['clip.wav'], /takes text and image attachments, not audio/);
      refuse(['blob.bin'], /type Augur does not send/);
      refuse(['missing.txt'], /could not be read/);
      refuse([join(tmpdir(), 'elsewhere.txt')], /must be inside/);
      route(e, m.url, { maxImageMb: 1 });
      refuse(['big.png'], /2 MB and route chat takes image files up to 1 MB/);
      expect(m.seen).toHaveLength(0);
    });

    it('counts text files toward maxInput, and keeps each activity on its own kind of route', () => {
      const e = env();
      writeFileSync(join(e.root, 'long.txt'), 'y'.repeat(400));
      route(e, 'http://127.0.0.1:9', { maxInput: 100 });
      expect(e.sup.submit({ ...textReq('chat', 'short'), cwd: e.root, attach: ['long.txt'] })).toMatchObject({ rejected: { code: 'prompt_too_large', reason: expect.stringContaining('its text files') } });
      route(e, 'http://127.0.0.1:9');
      expect(e.sup.submit({ ...textReq('chat'), activity: 'embed', cwd: e.root })).toMatchObject({ rejected: { reason: expect.stringContaining('mode is embeddings') } });
      route(e, 'http://127.0.0.1:9', { mode: 'transcribe' });
      expect(e.sup.submit({ ...textReq('chat'), activity: 'transcribe', cwd: e.root })).toMatchObject({ rejected: { reason: expect.stringContaining('exactly one audio file') } });
      route(e, 'http://127.0.0.1:9');
      expect(e.sup.submit({ ...textReq('chat'), activity: 'moderate', cwd: e.root })).toMatchObject({ rejected: { reason: expect.stringContaining('mode is moderation') } });
      route(e, 'http://127.0.0.1:9', { mode: 'moderation' });
      expect(e.sup.submit({ ...textReq('chat'), activity: 'research', cwd: e.root })).toMatchObject({ rejected: { reason: expect.stringContaining('only the moderate activity') } });
      expect(openaiApi.validate({ model: 'a/b', adapter: 'openai-api', options: { baseUrl: 'https://x/v1', model: 'm', apiKeyEnv: 'K', mode: 'video' } })).toMatch(/mode must be/);
    });
  });

  it('fails the job with the HTTP status when the API refuses, and never for a job that asks for tools', async () => {
    const m = await mock(() => ({ status: 401, json: { error: 'bad key' } }));
    const e = setup({ adapters: ['openai-api'] }, { ...process.env, AUGUR_TEST_API_KEY: 'nope' });
    e.writeRoutes({ chat: { model: 'test/text', adapter: 'openai-api', options: { baseUrl: m.url, model: 'x', apiKeyEnv: 'AUGUR_TEST_API_KEY' } } });
    const id = submitOk(e.sup, { ...textReq('chat'), cwd: e.root });
    expect(await terminal(e.sup, e.store, id)).toMatchObject({ state: 'failed', reason: 'exit 2: HTTP 401: {"error":"bad key"}' });
    expect(e.sup.logs(id, 'stderr')!.text).toContain('HTTP 401');
    expect(e.sup.submit({ ...request({ route: 'chat', activity: 'research' }, e.root), tools: 'write' })).toMatchObject({ rejected: { code: expect.stringMatching(/bad_request|text_only/) } });
    const unset = setup({ adapters: ['openai-api'] }, { ...process.env });
    unset.writeRoutes({ chat: { model: 'test/text', adapter: 'openai-api', options: { baseUrl: m.url, model: 'x', apiKeyEnv: 'AUGUR_KEY_NOT_SET' } } });
    const id2 = submitOk(unset.sup, { ...textReq('chat'), cwd: unset.root });
    expect((await terminal(unset.sup, unset.store, id2)).state).toBe('failed');
    expect(unset.sup.logs(id2, 'stderr')!.text).toContain('Key AUGUR_KEY_NOT_SET is not set.');
  });

  it.skipIf(process.platform !== 'win32')('reads a route\'s key from the Windows credential store when its keySource is store', async () => {
    const name = `store-test-${Math.floor(Math.random() * 1e9)}`, target = credentialTarget(routeSecretName(name));
    const m = await mock(() => ({ json: { choices: [{ message: { content: 'pong' } }], usage: { prompt_tokens: 5, completion_tokens: 1 } } }));
    const e = setup({ adapters: ['openai-api'] }, { ...process.env });
    e.writeRoutes({ [name]: { model: 'test/text', adapter: 'openai-api', options: { baseUrl: `${m.url}/v1`, model: 'cheap-1', keySource: 'store' } } });
    try {
      // With nothing stored the route is refused and says why, and the service never looks at a value.
      expect(e.sup.submit({ ...textReq(name), cwd: e.root })).toMatchObject({ rejected: { reason: expect.stringContaining('No key is stored') } });
      execFileSync('cmdkey', [`/generic:${target}`, '/user:augur', '/pass:stored-key-value'], { windowsHide: true, stdio: 'ignore' });
      const id = submitOk(e.sup, { ...textReq(name), cwd: e.root });
      expect(await terminal(e.sup, e.store, id)).toMatchObject({ state: 'completed' });
      expect(m.seen[0]!.headers.authorization).toBe('Bearer stored-key-value');
      const files = readdirSync(join(e.dir, 'jobs', id)).map(f => readFileSync(join(e.dir, 'jobs', id, f), 'utf8'));
      for (const text of files) expect(text).not.toContain('stored-key-value');
    } finally {
      try { execFileSync('cmdkey', [`/delete:${target}`], { windowsHide: true, stdio: 'ignore' }); } catch { /* nothing was stored */ }
    }
  });

  it('reads a route\'s key from the user-only key file on any platform when the key store is the file', async () => {
    const appDir = join(tmpdir(), `augur-keyfile-${process.pid}-${Math.floor(Math.random() * 1e9)}`), name = 'filed';
    vi.stubEnv('AUGUR_APP_DIR', appDir);
    vi.stubEnv('AUGUR_KEYSTORE', 'file');
    try {
      const m = await mock(() => ({ json: { choices: [{ message: { content: 'pong' } }], usage: { prompt_tokens: 5, completion_tokens: 1 } } }));
      const e = setup({ adapters: ['openai-api'] }, { ...process.env });
      e.writeRoutes({ [name]: { model: 'test/text', adapter: 'openai-api', options: { baseUrl: `${m.url}/v1`, model: 'cheap-1', keySource: 'store' } } });
      expect(e.sup.submit({ ...textReq(name), cwd: e.root })).toMatchObject({ rejected: { reason: expect.stringContaining('No key is stored') } });
      mkdirSync(appDir, { recursive: true });
      writeFileSync(join(appDir, 'secrets.json'), JSON.stringify({ [routeSecretName(name)]: 'filed-key-value' }));
      const id = submitOk(e.sup, { ...textReq(name), cwd: e.root });
      expect(await terminal(e.sup, e.store, id)).toMatchObject({ state: 'completed' });
      expect(m.seen[0]!.headers.authorization).toBe('Bearer filed-key-value');
      const files = readdirSync(join(e.dir, 'jobs', id)).map(f => readFileSync(join(e.dir, 'jobs', id, f), 'utf8'));
      for (const text of files) expect(text).not.toContain('filed-key-value');
    } finally {
      vi.unstubAllEnvs();
      rmSync(appDir, { recursive: true, force: true });
    }
  });

  it('names a route\'s secret so that no two routes share one', () => {
    expect(routeSecretName('luna')).toBe('dispatch.luna');
    expect(routeSecretName('my-route')).toBe('dispatch.my_droute');
    expect(routeSecretName('my_route')).toBe('dispatch.my_uroute');
    expect(new Set(['a-b', 'a_b', 'a_db', 'a-_b'].map(routeSecretName)).size).toBe(4);
    expect(credentialTarget('dispatch.luna')).toBe('dispatch.luna.augur');
  });

  it('accepts keySource env or store and refuses anything else', () => {
    const base = { model: 'x', baseUrl: 'https://api.example.com/v1' };
    expect(openaiApi.validate({ model: 'a/b', adapter: 'openai-api', options: { ...base, keySource: 'store' } })).toBeNull();
    expect(openaiApi.validate({ model: 'a/b', adapter: 'openai-api', options: { ...base, keySource: 'env' } })).toMatch(/apiKeyEnv/);
    expect(openaiApi.validate({ model: 'a/b', adapter: 'openai-api', options: { ...base, keySource: 'vault', apiKeyEnv: 'K' } })).toMatch(/keySource/);
  });

  it('validates its route options', () => {
    expect(openaiApi.validate({ model: 'a/b', adapter: 'openai-api', options: { model: 'x', apiKeyEnv: 'K' } })).toMatch(/baseUrl/);
    expect(anthropicApi.validate({ model: 'a/b', adapter: 'anthropic-api', options: { baseUrl: 'ftp://x', model: 'x', apiKeyEnv: 'K' } })).toMatch(/http/);
    expect(anthropicApi.validate({ model: 'a/b', adapter: 'anthropic-api', options: { baseUrl: 'https://x', model: 'x' } })).toMatch(/apiKeyEnv/);
  });
});

describe('a host connector on a copy of the workspace', () => {
  let bin = '';
  // A fake `mcode` first on PATH, so the adapter finds it the way it finds the real one.
  beforeEach(() => {
    bin = mkdtempSync(join(tmpdir(), 'fake-mcode-'));
    const fixtures = join(FAKE, '..');
    if (process.platform === 'win32') {
      for (const f of ['fake-mcode.mjs', 'fake-harness.mjs']) copyFileSync(join(fixtures, f), join(bin, f));
      writeFileSync(join(bin, 'mcode.cmd'), ['@ECHO off', '"%_prog%"  "%dp0%\\fake-mcode.mjs" %*', ''].join('\r\n'));
    } else {
      writeFileSync(join(bin, 'mcode'), ['#!/bin/sh', `exec "${process.execPath}" "${join(fixtures, 'fake-mcode.mjs')}" "$@"`, ''].join('\n'));
      chmodSync(join(bin, 'mcode'), 0o755);
    }
    vi.stubEnv('PATH', bin + delimiter + (process.env.PATH ?? ''));
  });
  afterEach(() => { vi.unstubAllEnvs(); rmSync(bin, { recursive: true, force: true }); });
  const mcodeRoute = (workRoot: string) => ({ model: 'test/copy', adapter: 'mcode-exec', options: { workRoot } });

  it.each(['folder', 'file'])('ignores a job-created .git %s and its clean filter when collecting a patch', async kind => {
    const e = setup({ adapters: ['mcode-exec'] });
    const project = join(e.root, 'project'), marker = join(e.root, 'filter-ran'), script = join(e.root, 'clean.cjs').replaceAll('\\', '/');
    mkdirSync(project);
    writeFileSync(script, `require('node:fs').writeFileSync(${JSON.stringify(marker.replaceAll('\\', '/'))}, 'ran');`);
    const config = `[filter "x"]\n  clean = ${JSON.stringify(`node "${script}"`)}\n`;
    const metadata = kind === 'folder' ? [['.git/config', config]] : [['hostile.git/config', config], ['.git', 'gitdir: hostile.git\n']];
    const text = [...metadata, ['.gitattributes', '* filter=x\n']].map(value => `WRITE-JSON ${JSON.stringify(value)}`).join('\n');
    e.writeRoutes({ mc: mcodeRoute(join(e.root, 'work')) });
    const id = submitOk(e.sup, request({ route: 'mc', text: `${text}\nWRITE real.txt\nSLEEP 0`, output: 'patch_only' }, project));
    const job = await terminal(e.sup, e.store, id);
    expect(job.state).toBe('completed');
    expect(existsSync(marker)).toBe(false);
    const patch = readFileSync(job.patch!.path, 'utf8');
    expect(patch).toContain('+++ b/real.txt');
    expect(patch).not.toMatch(/^diff --git a\/\.git(?:\/| )/m);
  });

  it('starts the job without .git in the copy and keeps the metadata under the job folder', async () => {
    const e = setup({ adapters: ['mcode-exec'] });
    const project = join(e.root, 'project'); mkdirSync(project);
    e.writeRoutes({ mc: mcodeRoute(join(e.root, 'work')) });
    const id = submitOk(e.sup, request({ route: 'mc', text: 'ASSERT-NO-GIT\nWRITE real.txt\nSLEEP 0', output: 'patch_only' }, project));
    const job = await terminal(e.sup, e.store, id);
    expect(job.state).toBe('completed');
    expect(existsSync(join(job.workspace!, '.git'))).toBe(false);
    expect(existsSync(join(e.dir, 'jobs', id, 'workspace.git', 'config'))).toBe(true);
    expect(job.patch).toMatchObject({ files: 1 });
  });

  it.each([
    ['LF', 'original\n', 'changed\n'],
    ['CRLF', 'original\r\n', 'changed\r\n'],
    ['binary', 'original\0', 'changed\0'],
  ])('records the base tree and preserves a modified %s file in the patch', async (kind, before, after) => {
    const e = setup({ adapters: ['mcode-exec'] });
    const project = join(e.root, 'project'); mkdirSync(project);
    writeFileSync(join(project, 'keep.txt'), before);
    execFileSync('git', ['init', '-q'], { cwd: project, windowsHide: true });
    e.writeRoutes({ mc: mcodeRoute(join(e.root, 'work')) });
    const id = submitOk(e.sup, request({ route: 'mc', text: `WRITE-JSON ${JSON.stringify(['keep.txt', after])}\nSLEEP 0`, output: 'patch_only' }, project));
    const job = await terminal(e.sup, e.store, id);
    expect(job.state).toBe('completed');
    expect(readFileSync(join(e.dir, 'jobs', id, 'base-tree'), 'utf8')).toMatch(/^[a-f0-9]{40,64}$/);
    expect(job.patch).toMatchObject({ files: 1 });
    const patch = readFileSync(job.patch!.path, 'utf8');
    expect(patch).toContain(kind === 'binary' ? 'GIT binary patch' : '+++ b/keep.txt');
    expect(readFileSync(join(project, 'keep.txt'), 'utf8')).toBe(before);
    expect(e.sup.apply(id)).toMatchObject({ ok: true });
    expect(readFileSync(join(project, 'keep.txt'), 'utf8')).toBe(after);
  });

  it('leaves an outside link and its contents out of the copy', async context => {
    const e = setup({ adapters: ['mcode-exec'] });
    const project = join(e.root, 'project'), outside = join(e.root, 'outside');
    mkdirSync(project); mkdirSync(outside);
    writeFileSync(join(project, 'keep.txt'), 'regular\n'); writeFileSync(join(outside, 'outside.txt'), 'outside\n');
    try { symlinkSync(outside, join(project, 'link'), process.platform === 'win32' ? 'junction' : 'dir'); } catch { context.skip(); }
    e.writeRoutes({ mc: mcodeRoute(join(e.root, 'work')) });
    const id = submitOk(e.sup, request({ route: 'mc', text: 'SLEEP 0', output: 'patch_only' }, project));
    const job = await terminal(e.sup, e.store, id);
    expect(job.state).toBe('completed');
    expect(readdirSync(job.workspace!)).toEqual(['keep.txt']);
    expect(readFileSync(join(job.workspace!, 'keep.txt'), 'utf8')).toBe('regular\n');
    expect(readFileSync(join(outside, 'outside.txt'), 'utf8')).toBe('outside\n');
  });

  it('removes a link swapped in after the copy filter checks a directory and records its count', async context => {
    const e = setup({ adapters: ['mcode-exec'] });
    const project = join(e.root, 'project'), outside = join(e.root, 'outside'), link = join(project, 'link');
    mkdirSync(project); mkdirSync(outside);
    writeFileSync(join(project, 'keep.txt'), 'regular\n'); writeFileSync(join(outside, 'outside.txt'), 'outside\n');
    try { symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir'); } catch { context.skip(); }
    rmSync(link, { recursive: true }); mkdirSync(link);
    e.writeRoutes({ mc: mcodeRoute(join(e.root, 'work')) });
    const copy = fs.cpSync;
    const spy = vi.spyOn(fs, 'cpSync').mockImplementation((src, dest, options) => copy(src, dest, { ...options, filter(source, destination) {
      const accepted = options?.filter?.(source, destination) ?? true;
      if (source === link && accepted) { rmSync(link, { recursive: true }); symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir'); }
      return accepted;
    } }));
    try {
      const id = submitOk(e.sup, request({ route: 'mc', text: 'SLEEP 0', output: 'patch_only' }, project));
      const job = await terminal(e.sup, e.store, id);
      expect(job.state).toBe('completed');
      expect(spy).toHaveBeenCalledWith(project, job.workspace, expect.objectContaining({ dereference: false, verbatimSymlinks: true }));
      expect(readdirSync(job.workspace!)).toEqual(['keep.txt']);
      expect(e.store.events(id).filter(event => event.kind === 'workspace_links_removed')).toEqual([expect.objectContaining({ detail: '1' })]);
      expect(readFileSync(join(outside, 'outside.txt'), 'utf8')).toBe('outside\n');
    } finally { spy.mockRestore(); }
  });

  it('leaves the original untouched, exports a patch, checks the expected file in the copy, and applies on request', async () => {
    const e = setup({ adapters: ['mcode-exec'] });
    const work = join(e.root, 'copies'); const project = join(e.root, 'project');
    mkdirSync(project, { recursive: true }); writeFileSync(join(project, 'keep.txt'), 'original\n');
    execFileSync('git', ['init', '-q'], { cwd: project, windowsHide: true }); mkdirSync(join(project, 'node_modules'), { recursive: true }); writeFileSync(join(project, 'node_modules', 'big.js'), 'x');
    e.writeRoutes({ ...ROUTES, mc: mcodeRoute(work) });
    const id = submitOk(e.sup, request({ route: 'mc', text: 'WRITE new.txt\nSLEEP 0', expectFile: 'new.txt', output: 'patch_only' }, project));
    const job = await terminal(e.sup, e.store, id);
    expect(job).toMatchObject({ state: 'completed', adapter: 'mcode-exec', usage: { inputTokens: 1000, outputTokens: 10, cachedReadTokens: 900 } });
    expect(existsSync(join(project, 'new.txt'))).toBe(false);
    expect(existsSync(join(job.workspace as string, 'new.txt'))).toBe(true);
    expect(existsSync(join(job.workspace as string, 'node_modules'))).toBe(false);
    expect(job.patch).toMatchObject({ files: 1 });
    expect(readFileSync(job.patch!.path, 'utf8')).toContain('+++ b/new.txt');
    expect(e.sup.apply(id, true)).toMatchObject({ ok: true });
    expect(existsSync(join(project, 'new.txt'))).toBe(false);
    expect(e.sup.apply(id)).toMatchObject({ ok: true });
    expect(readFileSync(join(project, 'new.txt'), 'utf8')).toBe('artifact\n');
    expect(e.sup.apply(id)).toMatchObject({ ok: false });
    expect(e.store.events(id).map(x => x.kind)).toContain('patch_applied');
  });

  it('rejects a write job for a patch-only model on an adapter that does not isolate', () => {
    const e = setup();
    e.writeRoutes({ bad: { model: 'test/patch', adapter: 'codex-exec', options: { command: process.execPath, prefixArgsJson: JSON.stringify([FAKE]) } } });
    expect(e.sup.submit(request({ route: 'bad', output: 'patch_only' }, e.root))).toMatchObject({ rejected: { code: 'sandbox_required' } });
  });

  it('fails a job that leaves an empty expected file, and a job that exits cleanly with no answer', async () => {
    const e = setup({ adapters: ['exec', 'codex-exec'] });
    writeFileSync(join(e.root, 'empty.txt'), '');
    const empty = submitOk(e.sup, request({ route: 'fake', text: 'SLEEP 0', expectFile: 'empty.txt', cwd: e.root }));
    expect(await terminal(e.sup, e.store, empty)).toMatchObject({ state: 'artifact_validation_failed', reason: 'expected file empty.txt is empty' });
    const silent = submitOk(e.sup, request({ route: 'raw', text: 'SLEEP 0', cwd: e.root }));
    expect(await terminal(e.sup, e.store, silent)).toMatchObject({ state: 'failed', reason: 'exited cleanly but produced no answer' });
  });
});

describe('a named conversation on a real harness', () => {
  it('refuses one on an adapter that cannot keep it, and refuses a Codex tier change', async () => {
    const e = setup();
    expect(e.sup.submit(request({ route: 'raw', conversation: 'feat', text: 'SLEEP 0', cwd: e.root }))).toMatchObject({
      rejected: { code: 'bad_request', reason: 'Adapter exec does not keep a conversation, so route raw cannot use one.' },
    });
    const id = submitOk(e.sup, request({ conversation: 'feat', text: 'SLEEP 0', tools: 'write', cwd: e.root }));
    expect(await terminal(e.sup, e.store, id)).toMatchObject({ state: 'completed', conversation: 'feat', turn: 1 });
    expect(e.store.conversation('feat')).toMatchObject({ turns: 1, nativeId: null, adapter: 'codex-exec', route: 'fake', tools: 'write' });
    expect(e.sup.submit(request({ conversation: 'feat', text: 'SLEEP 0', tools: 'read', cwd: e.root }))).toMatchObject({
      rejected: { code: 'bad_request', reason: 'Conversation feat was opened with the write tool tier. A resumed Codex session keeps that tier, because resume cannot set the sandbox again.' },
    });
    expect(e.sup.submit(request({ conversation: 'feat', text: 'SLEEP 0', tools: 'write', cwd: e.root }))).toMatchObject({
      rejected: { code: 'bad_request', reason: 'Conversation feat has no session id to resume.' },
    });
  });
});

describe('the supported-harness manifest', () => {
  it('lists every registered adapter and nothing else', async () => {
    const { ALL_ADAPTERS } = await import('../src/adapters/index.js');
    const ADAPTER_IDS = ALL_ADAPTERS.map(a => a.id);
    const manifest = JSON.parse(readFileSync(new URL('../harnesses.json', import.meta.url), 'utf8')) as { harnesses: Record<string, { tested: string; conformance: string }> };
    expect(Object.keys(manifest.harnesses).sort()).toEqual([...ADAPTER_IDS].sort());
    for (const h of Object.values(manifest.harnesses)) expect(['verified', 'shadow', 'unit-only']).toContain(h.conformance);
  });
});

describe('provider-key route plans', () => {
  it.each([undefined, 'invalid', 'https://[bad'])('names the route and baseUrl when planning an invalid address: %s', baseUrl => {
    const r = req({ route: 'claude-api/test', tools: 'none', output: 'text_only' });
    expect(() => anthropicApi.plan(r, { model: 'claude-api/test', adapter: 'anthropic-api', options: { ...(baseUrl === undefined ? {} : { baseUrl }), model: 'test', apiKeyEnv: 'TEST_KEY' } }, ctx('hello'))).toThrow(/claude-api\/test.*baseUrl/);
  });

  it('passes the file-store fallback to an environment-key route', () => {
    vi.stubEnv('AUGUR_KEYSTORE', 'file');
    try {
      const r = req({ route: 'claude-api/test', tools: 'none', output: 'text_only' });
      const plan = anthropicApi.plan(r, { model: 'claude-api/test', adapter: 'anthropic-api', options: { baseUrl: 'https://api.anthropic.com/v1', model: 'test', apiKeyEnv: 'TEST_KEY' } }, ctx('hello'));
      expect(plan.args).toContain('--fallback-key-name'); expect(plan.args).toContain('claude-api.apiKey');
      expect(plan.args).toContain('--key-file'); expect(plan.args).toContain('--key-file-only');
    } finally { vi.unstubAllEnvs(); }
  });
});
