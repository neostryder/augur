import { randomUUID } from 'node:crypto';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import { closeSteering, deliverSteer, setActiveCodexTurn } from '../codex-steering.js';

type Frame = { type?: string; user_message_uuid?: string; user_message_uuids?: string[] };
type Pending = { id: string; settle: (state: 'applied' | 'unconfirmed') => void };

export async function runClaudeStream(child: ChildProcessWithoutNullStreams, dir: string, prompt: object): Promise<void> {
  const turnId = randomUUID();
  const jsonl = createInterface({ input: child.stdout });
  const send = (value: object) => child.stdin.write(JSON.stringify(value) + '\n');
  const inFlight: { pending?: Pending } = {};
  let active = false, finished = false, delivery: Promise<void> | null = null;
  const poll = setInterval(() => {
    if (!active || finished || delivery) return;
    delivery = deliverSteer(dir, turnId, (content, id) => {
      if (finished) return Promise.resolve('refused');
      return new Promise(resolve => {
        inFlight.pending = { id, settle: resolve };
        send({ type: 'user', uuid: id, priority: 'now', message: { role: 'user', content }, parent_tool_use_id: null });
      });
    }).finally(() => { delivery = null; });
  }, 125);
  send({ ...prompt, uuid: turnId });
  try {
    for await (const line of jsonl) {
      let frame: Frame;
      try { frame = JSON.parse(line) as Frame; } catch { continue; }
      if (!frame || typeof frame !== 'object') continue;
      const inputs = Array.isArray(frame.user_message_uuids) ? frame.user_message_uuids : [frame.user_message_uuid];
      const pending = inFlight.pending;
      if (inputs.includes(turnId)) {
        if (!active && (frame.type === 'assistant' || frame.type === 'stream_event')) {
          active = true;
          setActiveCodexTurn(dir, turnId);
        }
        if (pending && inputs.includes(pending.id)) {
          pending.settle('applied');
          delete inFlight.pending;
        }
      }
      if (frame.type !== 'result') continue;
      finished = true;
      if (inFlight.pending && pending) {
        send({ type: 'control_request', request_id: randomUUID(), request: { subtype: 'cancel_async_message', message_uuid: pending.id } });
        pending.settle('unconfirmed');
        delete inFlight.pending;
      }
      process.stdout.write(line + '\n');
      child.stdin.end();
      break;
    }
  } finally {
    finished = true;
    clearInterval(poll);
    inFlight.pending?.settle('unconfirmed');
    await delivery;
    closeSteering(dir);
    jsonl.close();
    child.stdout.resume();
  }
}
