import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { DURABLE_REQUEST_ID } from '@augur/dispatch-protocol';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { COPILOT_HANDOFF_COPY as copy } from './copilot-handoff-copy.js';

const landingPage = 'https://copilot.cloud.microsoft/home';
const uuid = z.string().regex(DURABLE_REQUEST_ID).transform(id => id.toLowerCase());
const mode = z.enum(['chat', 'research']);
const observed = z.enum(['submitted', 'completed']);
type Receipt = {
  requestId: string;
  mode: z.infer<typeof mode>;
  state: 'prepared' | 'submission_unconfirmed' | z.infer<typeof observed>;
  attemptId: string | null;
  updatedAt: number;
};

const reply = (receipt: Receipt, fields: Record<string, unknown> = {}) => ({
  content: [{ type: 'text' as const, text: receipt.state }],
  structuredContent: { ...receipt, ...fields },
});

const refusal = (text: string) => ({ content: [{ type: 'text' as const, text }], isError: true as const });

export function buildCopilotHandoff(db: DatabaseSync, version: string): McpServer {
  db.exec(`pragma journal_mode=WAL; pragma synchronous=FULL; pragma busy_timeout=5000;
    create table if not exists copilot_handoffs(
      request_id text primary key, mode text not null, state text not null,
      attempt_id text, updated_at integer not null
    );`);
  const select = db.prepare('select request_id as requestId, mode, state, attempt_id as attemptId, updated_at as updatedAt from copilot_handoffs where request_id=?');
  const row = (id: string) => select.get(id) as Receipt | undefined;
  const prepare = db.prepare("insert or ignore into copilot_handoffs(request_id, mode, state, attempt_id, updated_at) values (?, ?, 'prepared', null, ?)");
  const claim = db.prepare("update copilot_handoffs set state='submission_unconfirmed', attempt_id=?, updated_at=? where request_id=? and state='prepared'");
  const advance = db.prepare("update copilot_handoffs set state=?, updated_at=? where request_id=? and attempt_id=? and state=?");
  const server = new McpServer({ name: 'augur-copilot-handoff', version }, { instructions: copy.instructions });

  server.registerTool('copilot_handoff_prepare', {
    description: copy.prepare, inputSchema: z.strictObject({ request_id: uuid, mode }),
  }, ({ request_id, mode }) => {
    prepare.run(request_id, mode, Date.now());
    const receipt = row(request_id)!;
    if (receipt.mode !== mode) return refusal(copy.modeConflict);
    return reply(receipt, { url: landingPage });
  });

  server.registerTool('copilot_handoff_status', {
    description: copy.status, annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: z.strictObject({ request_id: uuid }),
  }, ({ request_id }) => {
    const receipt = row(request_id);
    return receipt ? reply(receipt, { url: landingPage }) : refusal(copy.missing);
  });

  server.registerTool('copilot_handoff_claim', {
    description: copy.claim, inputSchema: z.strictObject({ request_id: uuid, attempt_id: uuid }),
  }, ({ request_id, attempt_id }) => {
    const changed = claim.run(attempt_id, Date.now(), request_id).changes;
    const receipt = row(request_id);
    return receipt ? reply(receipt, { maySubmit: Number(changed) === 1 }) : refusal(copy.missing);
  });

  server.registerTool('copilot_handoff_record', {
    description: copy.record, inputSchema: z.strictObject({ request_id: uuid, attempt_id: uuid, observed }),
  }, ({ request_id, attempt_id, observed }) => {
    const before = row(request_id);
    if (!before) return refusal(copy.missing);
    if (before.attemptId !== attempt_id) return refusal(copy.denied);
    const previous = observed === 'submitted' ? 'submission_unconfirmed' : 'submitted';
    advance.run(observed, Date.now(), request_id, attempt_id, previous);
    const receipt = row(request_id)!;
    return receipt.state === observed || (receipt.state === 'completed' && observed === 'submitted')
      ? reply(receipt)
      : refusal(copy.invalidTransition);
  });
  return server;
}
