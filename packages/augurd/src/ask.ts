// A running job asks the owner a question and waits for the answer. The service runs the command named by `askCommand` in the owner's config, so whatever
// that command needs to reach the owner stays out of the job. The command gets the question as JSON on standard input, prints the answer and exits 0.
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { ASK_TEXT } from '@augur/dispatch-protocol';
import type { AskRequest, AskState } from '@augur/dispatch-protocol';

const MAX_ANSWER = 16 * 1024;

/** The same job asking the same thing has the same key, so asking again waits on the first question instead of sending a second one. */
const askKey = (r: AskRequest): string => createHash('sha256').update(JSON.stringify([r.job ?? '', r.question, r.choices])).digest('hex').slice(0, 32);

export interface AskDeskDeps {
  command: () => readonly string[];
  /** Called on every look at an open question, so the job that waits on it counts as working. */
  waiting?: (job: string) => void;
  /** Records on the job that it asked, and that it was answered. */
  note?: (job: string, detail: string) => void;
}

export class AskDesk {
  private readonly open = new Map<string, { state: AskState; child?: ChildProcess }>();
  /** The id the command sees for a question, kept until its answer is handed over, so a retry after a failed command is not sent twice. */
  private readonly ids = new Map<string, string>();
  constructor(private readonly deps: AskDeskDeps) {}

  ask(input: AskRequest): AskState {
    const request: AskRequest = { question: String(input.question ?? '').trim(), choices: Array.isArray(input.choices) ? input.choices.filter((c): c is string => typeof c === 'string' && !!c.trim()) : [],
      ...(typeof input.job === 'string' && input.job ? { job: input.job } : {}) };
    if (!request.question) return { state: 'failed', reason: ASK_TEXT.noQuestion };
    const [command, ...args] = this.deps.command();
    if (!command) return { state: 'off' };
    const key = askKey(request);
    if (request.job) this.deps.waiting?.(request.job);
    const known = this.open.get(key);
    if (known) {
      // A result is handed over once. After a failure the next ask runs the command again, and after an answer the same words are a new question,
      // so one yes never covers a second step.
      if (known.state.state !== 'waiting') this.open.delete(key);
      if (known.state.state === 'answered') this.ids.delete(key);
      return known.state;
    }
    const entry: { state: AskState; child?: ChildProcess } = { state: { state: 'waiting' } };
    this.open.set(key, entry);
    const id = this.ids.get(key) ?? randomUUID();
    this.ids.set(key, id);
    let answer = '', errors = '';
    const fail = (reason: string) => { if (entry.state.state === 'waiting') entry.state = { state: 'failed', reason }; };
    try {
      const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      entry.child = child;
      child.stdout.on('data', d => { if (answer.length < MAX_ANSWER) answer += String(d); });
      child.stderr.on('data', d => { errors = (errors + String(d)).slice(-500); });
      child.on('error', e => fail(ASK_TEXT.notStarted(e.message)));
      child.on('close', code => {
        const text = answer.trim().slice(0, MAX_ANSWER);
        if (code !== 0 || !text) return fail(ASK_TEXT.ended(code, errors.trim()));
        entry.state = { state: 'answered', answer: text };
        if (request.job) this.deps.note?.(request.job, ASK_TEXT.answered);
      });
      child.stdin.on('error', () => { /* a command that does not read the question still ends with a code */ });
      child.stdin.end(JSON.stringify({ id, question: request.question, choices: request.choices, job: request.job ?? null }));
      if (request.job) this.deps.note?.(request.job, request.question.slice(0, 300));
    } catch (e) { fail(ASK_TEXT.notStarted((e as Error).message)); }
    return entry.state;
  }

  /** Ends every command still waiting, when the service stops. */
  stop(): void {
    for (const { child, state } of this.open.values()) if (state.state === 'waiting') child?.kill();
    this.open.clear();
  }
}
