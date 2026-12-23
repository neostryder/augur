import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { closeSteering, deliverSteer, setActiveCodexTurn } from '../codex-steering.ts';

type Plan = {
  command: string;
  args: string[];
  cwd: string;
  dir: string;
  model?: string;
  sandbox: string;
  images: string[];
  prompt: string;
  outputSchema?: Record<string, unknown>;
};
type RpcReply = {
  error?: { code: number };
  result?: { thread?: { id: string }; turn?: { id: string }; turnId?: string };
};

const plan = JSON.parse(readFileSync(0, 'utf8')) as Plan;
const child = spawn(plan.command, [...plan.args, 'app-server'], {
  cwd: plan.cwd, windowsHide: true, detached: true, stdio: ['pipe', 'pipe', 'inherit'],
});
const lines = createInterface({ input: child.stdout });
const pending = new Map<number, { resolve: (value: RpcReply) => void; reject: (error: Error) => void }>();
let nextId = 0, answer = '', usage: Record<string, number> | undefined;
let threadId = '';
let ended: (state: string) => void;
const done = new Promise<string>(resolve => { ended = resolve; });

function closed(): void {
  for (const call of pending.values()) call.reject(new Error('Codex App Server disconnected.'));
  pending.clear();
  ended('disconnected');
}
child.on('error', closed);
child.on('close', closed);
child.stdin.on('error', closed);

function send(message: Record<string, unknown>): void {
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
}

function call(method: string, params: Record<string, unknown>): Promise<RpcReply> {
  return new Promise((resolve, reject) => {
    if (child.stdin.destroyed || child.exitCode !== null) {
      reject(new Error('Codex App Server disconnected.'));
      return;
    }
    const id = ++nextId;
    pending.set(id, { resolve, reject });
    send({ id, method, params });
  });
}

lines.on('line', line => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  const { id, method, params, result, error } = message;
  if (method && id !== undefined) {
    send({ id, error: { code: -32601, message: 'Unsupported server request.' } });
    return;
  }
  if (typeof id === 'number') {
    pending.get(id)?.resolve({ result, error });
    pending.delete(id);
    return;
  }
  if (!params || params.threadId !== threadId) return;
  if (method === 'item/completed' && params.item?.type === 'agentMessage' && typeof params.item.text === 'string') answer = params.item.text;
  if (method === 'thread/tokenUsage/updated') {
    const use = params.tokenUsage?.last;
    if (use && typeof use.inputTokens === 'number' && typeof use.outputTokens === 'number') {
      usage = { input_tokens: use.inputTokens, output_tokens: use.outputTokens, cached_input_tokens: use.cachedInputTokens ?? 0, reasoning_output_tokens: use.reasoningOutputTokens ?? 0 };
    }
  }
  if (method === 'turn/completed') ended(params.turn?.status ?? 'failed');
});

let timer: ReturnType<typeof setInterval> | undefined;
let steering: Promise<void> | undefined;
try {
  const init = await call('initialize', { clientInfo: { name: 'augur', version: '1' } });
  if (init.error) throw new Error('Codex App Server initialization failed.');
  send({ method: 'initialized' });
  const thread = await call('thread/start', {
    cwd: plan.cwd, sandbox: plan.sandbox, approvalPolicy: 'never', ephemeral: true, ...(plan.model ? { model: plan.model } : {}),
  });
  threadId = thread.result?.thread?.id ?? '';
  if (!threadId) throw new Error('Codex App Server did not open a thread.');
  console.log(JSON.stringify({ type: 'thread.started', thread_id: threadId }));
  const start = await call('turn/start', {
    threadId,
    input: [{ type: 'text', text: plan.prompt, text_elements: [] }, ...plan.images.map(path => ({ type: 'localImage', path }))],
    ...(plan.outputSchema ? { outputSchema: plan.outputSchema } : {}),
  });
  const turnId: string | undefined = start.result?.turn?.id;
  if (!turnId) throw new Error('Codex App Server did not start a turn.');
  setActiveCodexTurn(plan.dir, turnId);
  timer = setInterval(() => {
    if (steering) return;
    steering = deliverSteer(plan.dir, turnId, async text => {
      const steer = await call('turn/steer', { threadId, expectedTurnId: turnId, input: [{ type: 'text', text, text_elements: [] }] });
      if (steer.error) return 'refused';
      if (steer.result?.turnId !== turnId) throw new Error('Unexpected turn acknowledgment.');
      return 'applied';
    }).catch(closed).finally(() => { steering = undefined; });
  }, 100);
  const status = await done;
  if (status !== 'completed') throw new Error('Codex App Server turn ended without completing.');
  writeFileSync(join(plan.dir, 'last-message.txt'), answer);
  if (usage) console.log(JSON.stringify({ type: 'turn.completed', usage }));
} catch (error) {
  process.stderr.write((error instanceof Error ? error.message : 'Codex App Server turn failed.') + '\n');
  process.exitCode = 1;
} finally {
  if (timer) clearInterval(timer);
  child.stdin.end();
  closed();
  await steering;
  closeSteering(plan.dir);
  lines.close();
}
