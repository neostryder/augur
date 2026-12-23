import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { DATA_TIERS, type DataTier } from '@augur/core';
import { DURABLE_REQUEST_ID } from '@augur/dispatch-protocol';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { COPILOT_HANDOFF_COPY as copy } from './copilot-handoff-copy.js';
import { COPILOT_LANDING_PAGE, COPILOT_ROUTES, type CopilotRoute } from './copilot-handoff-routes.js';

const uuid = z.string().regex(DURABLE_REQUEST_ID).transform(id => id.toLowerCase());
const mode = z.enum(['chat', 'research']);
const routes = Object.keys(COPILOT_ROUTES) as CopilotRoute[];
const route = z.enum(routes);
const browser = z.strictObject({
  work_account_verified: z.literal(true), work_iq_enabled: z.literal(true), temporary_chat: z.literal(false),
  model_verified: z.literal(true), mode_verified: z.literal(true),
});
const observed = z.enum(['submitted', 'completed']);
const sessionObservation = z.enum(['verified', 'sign_in_required', 'browser_unavailable']);
const browserOrder = ['codex', 'system', 'playwright'] as const;
export type CopilotSessionObservation = z.infer<typeof sessionObservation>;
type Receipt = {
  requestId: string;
  mode: z.infer<typeof mode>;
  route: z.infer<typeof route>;
  state: 'prepared' | 'submission_unconfirmed' | z.infer<typeof observed>;
  attemptId: string | null;
  updatedAt: number;
};

const reply = (receipt: Receipt, fields: Record<string, unknown> = {}) => ({
  content: [{ type: 'text' as const, text: receipt.state }],
  structuredContent: { ...receipt, ...fields },
});

const refusal = (text: string) => ({ content: [{ type: 'text' as const, text }], isError: true as const });

export function buildCopilotHandoff(db: DatabaseSync, version: string, approved: (route: CopilotRoute, tier?: DataTier) => boolean,
  reportSession?: (observation: CopilotSessionObservation) => Promise<void>): McpServer {
  db.exec(`pragma journal_mode=WAL; pragma synchronous=FULL; pragma busy_timeout=5000;
    create table if not exists copilot_handoffs(
      request_id text primary key, mode text not null, state text not null,
      attempt_id text, updated_at integer not null, route text not null default 'm365-gpt'
    );`);
  db.exec('begin immediate');
  try {
    const columns = db.prepare('pragma table_info(copilot_handoffs)').all();
    if (!columns.some(column => column.name === 'route')) {
      db.exec("alter table copilot_handoffs add column route text not null default 'm365-gpt'");
    }
    db.exec('commit');
  } catch (error) {
    db.exec('rollback');
    throw error;
  }
  const select = db.prepare('select request_id as requestId, mode, route, state, attempt_id as attemptId, updated_at as updatedAt from copilot_handoffs where request_id=?');
  const row = (id: string) => select.get(id) as Receipt | undefined;
  const prepare = db.prepare("insert or ignore into copilot_handoffs(request_id, mode, state, updated_at, route) values (?, ?, 'prepared', ?, ?)");
  const claim = db.prepare("update copilot_handoffs set state='submission_unconfirmed', attempt_id=?, updated_at=? where request_id=? and state='prepared'");
  const advance = db.prepare("update copilot_handoffs set state=?, updated_at=? where request_id=? and attempt_id=? and state=?");
  const server = new McpServer({ name: 'augur-copilot-handoff', version }, { instructions: copy.instructions });

  server.registerTool('copilot_handoff_sign_in', {
    description: copy.signIn, inputSchema: z.strictObject({ observed: sessionObservation.optional() }),
  }, async ({ observed }) => {
    if (observed) await reportSession?.(observed);
    return {
      content: [{ type: 'text', text: observed ?? COPILOT_LANDING_PAGE }],
      structuredContent: { url: COPILOT_LANDING_PAGE, browserOrder, ...(observed ? { observed } : {}) },
    };
  });

  server.registerTool('copilot_handoff_routes', {
    description: copy.routes, annotations: { readOnlyHint: true, openWorldHint: false }, inputSchema: z.strictObject({}),
  }, () => {
    const approvals = Object.fromEntries(routes.map(route => [route, approved(route)]));
    return { content: [{ type: 'text', text: routes.join(', ') }], structuredContent: { routes, approvals, workIq: true, temporaryChat: false } };
  });

  server.registerTool('copilot_handoff_prepare', {
    description: copy.prepare, inputSchema: z.strictObject({ request_id: uuid, mode, route: route.default('m365-gpt') }),
  }, ({ request_id, mode, route }) => {
    prepare.run(request_id, mode, Date.now(), route);
    const receipt = row(request_id)!;
    if (receipt.mode !== mode) return refusal(copy.modeConflict);
    if (receipt.route !== route) return refusal(copy.routeConflict);
    return reply(receipt, { url: COPILOT_LANDING_PAGE });
  });

  server.registerTool('copilot_handoff_status', {
    description: copy.status, annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: z.strictObject({ request_id: uuid }),
  }, ({ request_id }) => {
    const receipt = row(request_id);
    return receipt ? reply(receipt, { url: COPILOT_LANDING_PAGE }) : refusal(copy.missing);
  });

  server.registerTool('copilot_handoff_claim', {
    description: copy.claim, inputSchema: z.strictObject({ request_id: uuid, attempt_id: uuid, route, data_tier: z.enum(DATA_TIERS), browser }),
  }, ({ request_id, attempt_id, route, data_tier }) => {
    const before = row(request_id);
    if (!before) return refusal(copy.missing);
    if (before.route !== route) return refusal(copy.routeConflict);
    if (!approved(route, data_tier)) return refusal(copy.approvalRequired);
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
