import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AskDesk } from '../src/ask.js';
import { ASK_TEXT } from '@augur/dispatch-protocol';
import type { AskRequest, AskState } from '@augur/dispatch-protocol';
import { genericExec } from '../src/adapters/exec.js';
import { makeEnv, request, submitOk, terminal } from './harness.js';
import type { Env } from './harness.js';

const node = (script: string): string[] => [process.execPath, '-e', script];
/** Reads the question, then prints what `reply` makes of it. */
const echo = (reply: string): string[] => node(`let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const q=JSON.parse(s);process.stdout.write(${reply})})`);

const settle = async (desk: AskDesk, request: AskRequest): Promise<AskState> => {
  let state = desk.ask(request);
  await vi.waitFor(() => { state = desk.ask(request); expect(state.state).not.toBe('waiting'); }, { timeout: 15_000, interval: 50 });
  return state;
};

describe('AskDesk', () => {
  it('is off without a command and refuses an empty question', () => {
    const desk = new AskDesk({ command: () => [] });
    expect(desk.ask({ question: 'May I merge?', choices: [] })).toEqual({ state: 'off' });
    expect(desk.ask({ question: '  ', choices: [] }).state).toBe('failed');
  });

  it('hands the question to the command and gives the answer once', async () => {
    const note = vi.fn(), waiting = vi.fn();
    const desk = new AskDesk({ command: () => echo(`q.question+' | '+q.choices.join(',')+' | '+q.job+' | '+q.id`), note, waiting });
    const request = { question: 'May I merge?', choices: ['Yes', 'No'], job: 'abc123' };
    const state = await settle(desk, request);
    expect(state.state).toBe('answered');
    expect((state as { answer: string }).answer).toMatch(/^May I merge\? \| Yes,No \| abc123 \| [0-9a-f-]{36}$/);
    // The same words after an answer are a new question with a new id, so one yes never covers a second step.
    const again = await settle(desk, request);
    expect((again as { answer: string }).answer).not.toBe((state as { answer: string }).answer);
    expect(waiting).toHaveBeenCalledWith('abc123');
    expect(note).toHaveBeenCalledTimes(4);
  });

  it('starts one command for one question', () => {
    const command = vi.fn(() => node('setTimeout(()=>{},30000)'));
    const note = vi.fn();
    const desk = new AskDesk({ command, note });
    const request = { question: 'May I deploy?', choices: [], job: 'abc123' };
    expect(desk.ask(request).state).toBe('waiting');
    expect(desk.ask(request).state).toBe('waiting');
    expect(note).toHaveBeenCalledTimes(1);
    desk.stop();
  });

  it('reports a failed command once and runs it again on the next ask', async () => {
    let script = 'process.stderr.write("no route");process.exit(2)';
    const desk = new AskDesk({ command: () => node(script) });
    const request = { question: 'May I send it?', choices: [] };
    const failed = await settle(desk, request);
    expect(failed.state).toBe('failed');
    expect((failed as { reason: string }).reason).toContain('no route');
    script = 'process.stdout.write("yes")';
    expect(await settle(desk, request)).toEqual({ state: 'answered', answer: 'yes' });
  });

  it('treats silence and a missing program as failures', async () => {
    expect((await settle(new AskDesk({ command: () => node('') }), { question: 'a', choices: [] })).state).toBe('failed');
    expect((await settle(new AskDesk({ command: () => ['augur-no-such-program'] }), { question: 'b', choices: [] })).state).toBe('failed');
  });
});

describe('a job and the ask command', () => {
  const envs: Env[] = [];
  afterEach(() => { vi.restoreAllMocks(); while (envs.length) envs.pop()!.dispose(); });

  const submit = async (askCommand: string[], tools: 'read' | 'write') => {
    const e = makeEnv({ askCommand }); envs.push(e);
    const plan = vi.spyOn(genericExec, 'plan');
    const id = submitOk(e.sup, request({ route: 'raw', tools, ...(tools === 'read' ? { output: 'text_only' as const } : {}), cwd: e.root }));
    await terminal(e.sup, e.store, id);
    const file = JSON.parse(readFileSync(join(e.dir, 'jobs', id, 'job.json'), 'utf8')) as { env: Record<string, string> };
    return { e, id, prompt: plan.mock.calls[0]![2].prompt, env: file.env };
  };

  it('tells a job that can act how to ask, and which job it is', async () => {
    const { e, id, prompt, env } = await submit(['node', 'ask.mjs'], 'write');
    expect(prompt).toContain(ASK_TEXT.jobNote);
    expect(env.AUGUR_ASK_JOB).toBe(id);
    e.sup.noteAsk(id, 'May I merge?');
    expect(e.store.events(id).find(event => event.kind === 'permission_requested')?.detail).toBe('May I merge?');
  });

  it.each([[[], 'write'], [['node', 'ask.mjs'], 'read']] as const)('says nothing with command %j and %s tools', async (command, tools) => {
    const { prompt, env } = await submit([...command], tools);
    expect(prompt).not.toContain(ASK_TEXT.jobNote);
    expect(env.AUGUR_ASK_JOB).toBeUndefined();
  });
});
