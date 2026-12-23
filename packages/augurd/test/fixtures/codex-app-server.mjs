import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline';

const reader = createInterface({ input: process.stdin });
const write = value => process.stdout.write(JSON.stringify(value) + '\n');
const reply = (id, result) => write({ id, result });
const reject = id => write({ id, error: { code: -32602, message: 'Invalid fixture request.' } });
reader.on('line', line => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') reply(id, {});
  if (method === 'thread/start') reply(id, { thread: { id: 'fixture-thread' } });
  if (method === 'turn/start') {
    if (params.threadId !== 'fixture-thread' || !params.input.some(input => input.type === 'localImage' && existsSync(input.path))) {
      reject(id);
      return;
    }
    reply(id, { turn: { id: 'fixture-turn' } });
  }
  if (method === 'turn/steer') {
    if (params.threadId !== 'fixture-thread' || params.expectedTurnId !== 'fixture-turn' || params.input[0]?.text !== 'Use the alternate caption.') {
      reject(id);
      return;
    }
    reply(id, { turnId: 'fixture-turn' });
    write({ method: 'item/completed', params: { threadId: 'fixture-thread', item: { type: 'agentMessage', text: 'Alternate caption.' } } });
    write({ method: 'turn/completed', params: { threadId: 'fixture-thread', turn: { id: 'fixture-turn', status: 'completed' } } });
  }
});
