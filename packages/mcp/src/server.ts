// The MCP protocol layer: names, descriptions and input shapes for the tools in tools.ts. Claude Code, Claude Desktop and any other MCP client see these.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { ToolCallback } from '@modelcontextprotocol/sdk/server/mcp.js';
import { ACTIVITIES, DATA_TIERS, OUTPUT_MODES } from '@augur/core';
import { z } from 'zod';
import { DURABLE_REQUEST_ID, JOB_RUNTIMES, JOB_STATES, LEDGER_KINDS, LEDGER_STATES, ORIGIN_KINDS } from '@augur/dispatch-protocol';
import { callSession, codexCall, codexCallContext } from './call-session.js';
import type { ToolResult, Tools } from './tools.js';
import { REPLAY_TEXT, RESULT_TEXT } from './tools.js';

export const INSTRUCTIONS = [
  'Augur runs jobs on the requested model and provider.',
  'Every run needs an activity and a data tier, and the data tier is never assumed: say how sensitive the task is, and pick the highest tier the task touches. A model is only used for data at or below the tier its rules allow.',
  'When the owner assigns a model, use its exact route. Keep the assignment across follow-ups and resumed sessions. Use augur_pick for recommendations when the model is open. Report a provider or permission problem without changing routes unless the owner asks for a fallback.',
  'A read job cannot change files. Ask for write tools or file output only when the task needs them.',
  'To change the rules, use augur_policy_edit: weights and pauses apply within a minute, and anything that widens what data a model may see waits for the owner to accept it in Augur. Test a change first with augur_pick_preview.',
  'To add a route, use augur_route_add. It never takes a key, it never changes a route that already exists, and its model stays unreviewed until the owner confirms it in Model rules and sets the key with augur key set.',
].join(' ');

const out = (r: ToolResult) => ({ content: [{ type: 'text' as const, text: r.text }], ...(r.data ? { structuredContent: r.data } : {}), ...(r.isError ? { isError: true } : {}) });
const runSchema = z.object({
  request_id: z.string().regex(DURABLE_REQUEST_ID).optional().describe(RESULT_TEXT.key),
  persistPrompt: z.boolean().optional().describe(REPLAY_TEXT.persistPrompt),
  route: z.string().describe('The exact route to run. Use augur_routes to find the route for an assigned model.'),
  runtime: z.enum(JOB_RUNTIMES).optional().describe('Choose the harnessed or bare runtime. A paired route defaults to its harness. The call returns an error if the selected runtime is unavailable.'),
  failover: z.boolean().optional().describe('Allow configured fallback routes. By default the job stays on the requested route.'),
  prompt: z.string().describe('The full prompt for the model.'),
  name: z.string().optional().describe('Job name, limited to 10 words and 80 ASCII characters. Defaults to AUGUR_NAME.'),
  chat_title: z.string().trim().min(1).max(256).optional().describe('Chat title shown in browser approvals.'),
  project: z.string().trim().min(1).max(256).optional().describe('Parent project name shown in browser approvals.'),
  activity: z.enum(ACTIVITIES).describe('What the work is.'),
  data_tier: z.enum(DATA_TIERS).describe('The most sensitive data the prompt or the folder contains.'),
  tools: z.enum(['read', 'write', 'full']).optional().describe('read (default), write, or full. The no-tools tier is available only on adapters that can enforce it.'),
  output: z.enum(OUTPUT_MODES).optional().describe('text_only (default), patch_only or write_files.'),
  cwd: z.string().optional().describe('The folder the job works in. Defaults to the server\'s folder.'),
  effort: z.string().regex(/^[A-Za-z0-9-]{1,16}$/).optional().describe('Reasoning effort for this job only. Overrides the route\'s own effort setting.'),
  schema: z.record(z.string(), z.unknown()).optional().describe('JSON Schema object the answer must match. At most 64 KB.'),
  timeout_s: z.number().int().positive().optional().describe('Seconds the job may stay inactive before it is stopped, from 1 to 86400. A job that is still working is never stopped.'),
  wait_s: z.number().int().min(0).max(900).optional().describe('Seconds to wait for the answer. 300 by default.'),
  packs: z.array(z.string()).optional().describe('Charter packs to include, by name.'),
  no_charter: z.boolean().optional().describe('Send the prompt with no charter.'),
  conversation: z.string().optional().describe('Name of a conversation to open or resume. It stays on the route that opened it, and only Grok and Codex routes keep one.'),
  attachments: z.array(z.string()).max(16).optional().describe('Absolute paths of files to send with the prompt, inside cwd. Text files are added to the prompt, images are shown to a model that sees them, and one audio file is transcribed on a transcribe route. An embed job returns the path of the saved vectors.'),
  urgent: z.boolean().optional().describe('The job is wanted now. A local gateway then gives it its normal priority instead of the low one background work gets.'),
}).passthrough();

const ledgerFilters = {
  all: z.boolean().optional().describe('List all sessions.'),
  session: z.string().optional().describe('Session id, defaulting to the calling session.'),
  origin: z.enum(ORIGIN_KINDS).optional(),
  node: z.string().optional(),
  kind: z.array(z.enum(LEDGER_KINDS)).optional(),
  state: z.array(z.enum([...LEDGER_STATES, ...JOB_STATES])).optional(),
  running: z.boolean().optional().describe('Only active work.'),
  root: z.string().optional().describe('Id of the local execution root.'),
  route: z.string().optional(),
  from: z.string().optional().describe('Earliest creation time, as an ISO date or elapsed time such as 90m.'),
  until: z.string().optional().describe('Latest creation time, as an ISO date or elapsed time.'),
  text: z.string().optional(),
  limit: z.number().int().min(1).max(1000).optional(),
  page: z.string().optional().describe('Cursor for the next page, using the same filters.'),
};

export function buildServer(tools: Tools, version: string, opts?: { sessionOf?: (toolUseId: string) => Promise<string | undefined>; codex?: boolean }): McpServer {
  const server = new McpServer({ name: 'augur', version }, { instructions: INSTRUCTIONS });
  const sessionOf = opts?.sessionOf;
  if (sessionOf || opts?.codex) {
    const registerTool = server.registerTool.bind(server);
    type ToolArgs = Parameters<ToolCallback> | [unknown, ...Parameters<ToolCallback>];
    server.registerTool = ((name: string, config: Parameters<McpServer['registerTool']>[1], callback: (...args: ToolArgs) => ReturnType<ToolCallback>) =>
      registerTool(name, config, async (...args: ToolArgs) => {
        const extra = args.length === 1 ? args[0] : args[1];
        const toolUseId = extra._meta?.['claudecode/toolUseId'];
        if (opts?.codex && !toolUseId) {
          const context = codexCallContext(extra._meta);
          if (context) return codexCall.run(context, () => callSession.run(context.thread, () => callback(...args)));
        }
        const sessionId = typeof toolUseId === 'string' ? await sessionOf?.(toolUseId) : undefined;
        return sessionId === undefined ? callback(...args) : callSession.run(sessionId, () => callback(...args));
      })) as McpServer['registerTool'];
  }
  const readOnly = { readOnlyHint: true, openWorldHint: false };

  server.registerTool('augur_higgsfield_advice', {
    title: 'Advise on Higgsfield offers and credit balance',
    description: 'Augur reads a cached list of Higgsfield website offers and the Higgsfield CLI credit balance. The host supplies candidate display names, and Augur matches them after removing an offer name suffix of Unlimited. Website offers may be partial, stale, or account-specific, and apply only on the website, not through the CLI or API. The host must verify model capabilities and offer terms. Augur advises only and never executes generation.',
    annotations: readOnly,
    inputSchema: { candidates: z.array(z.string().max(240)).max(100).optional(), requested_model: z.string().max(240).optional() },
  }, async a => out(await tools.higgsfieldAdvice(a)));
  server.registerTool('augur_models', {
    title: 'List models', annotations: readOnly,
    description: 'Lists every model in the rules with its status, cost, the most sensitive data it may see, whether it is paused, and the routes that reach it. Includes live Cogitator roles, chains, uses, strengths, limits, and offers that only the owner can accept. Status and pauses guide automatic selection.',
  }, async () => out(await tools.models()));

  server.registerTool('augur_prose_add', { title: 'Add prose request', description: 'Adds a prose request to Augur queue.', inputSchema: { item: z.record(z.string(), z.unknown()) } }, async ({ item }) => out(await tools.proseAdd(item)));
  server.registerTool('augur_prose_list', { title: 'List prose requests', annotations: readOnly, description: 'Lists queued prose requests.', inputSchema: { status: z.enum(['queued', 'awaiting-approval', 'running', 'drafted', 'failed']).optional() } }, async (a) => out(await tools.proseList(a)));
  server.registerTool('augur_prose_status', { title: 'Prose queue status', annotations: readOnly, description: 'Shows prose queue counts and whether a batch is due.' }, async () => out(await tools.proseStatus()));
  server.registerTool('augur_share', {
    title: 'Cogitator share',
    description: 'Reads grant status and usage, syncs routes from current grants, lists grant requests, or asks the owner for a role or model.',
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    inputSchema: z.discriminatedUnion('action', [
      z.strictObject({ action: z.enum(['status', 'sync', 'requests']) }),
      z.strictObject({ action: z.literal('request'), want: z.string().min(1).describe('The role or model to request.'), note: z.string().optional() }),
    ]),
  }, async a => out(await tools.share(a)));
  server.registerTool('alias_list', {
    title: 'List aliases', annotations: readOnly,
    description: 'Lists model aliases with their series pattern and current provider model id.',
  }, async () => out(await tools.aliases()));

  server.registerTool('augur_pick', {
    title: 'Pick a model', annotations: readOnly,
    description: 'Ranks the models permitted for an activity and data tier by the rules and current plan usage, gives each its odds, and draws the pick by those odds. A named model always wins, and best_only takes the top score. For a caller-chosen role, first call with the role to see candidates, then call again with model set to one listed candidate to record the pick. Set snippet when drafting one sentence or one bullet with no other prose, so the prose routes get no extra weight. Give an activity and a data tier, or describe the task and Augur classifies it.',
    inputSchema: {
      activity: z.enum(ACTIVITIES).optional().describe('What the work is.'),
      data_tier: z.enum(DATA_TIERS).optional().describe('The most sensitive data the task touches.'),
      task: z.string().optional().describe('A description of the task, when no activity and data tier are given. Its text goes to the classifier the owner chose.'),
      depth: z.enum(['routine', 'everyday', 'deep', 'core']).optional().describe('How much the task weighs: routine (glue, plumbing, small edits), everyday (review, research, summaries), deep (hard reasoning, substantial coding), or core (an engine, core logic, security-critical code). Heavier work leans toward strong models. Left out, the classifier judges the task description, or the default for the activity applies.'),
      best_only: z.boolean().optional().describe('Take the top score. Left out, the pick is drawn from the odds.'),
      snippet: z.boolean().optional().describe('One sentence or one bullet, with no prose batch to attach it to.'),
      role: z.string().optional().describe('Restrict the pick to this owner-defined role.'),
      model: z.string().optional().describe('Name a model from the role candidates. For a caller-chosen role, this second pick records the caller choice.'),
    },
  }, async (a) => out(await tools.pick(a)));

  server.registerTool('augur_smoke', {
    title: 'Smoke test a route',
    description: 'Runs a fixed task in a fresh temporary directory containing only HELLO.txt, then records the result in the job ledger. The usual pick and dispatch rules apply.',
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    inputSchema: z.strictObject({ route: z.string().regex(/^[A-Za-z0-9._/-]{1,256}$/).describe('The route to check.') }),
    outputSchema: {
      route: z.string(), model: z.string().nullable(), jobId: z.string().nullable(), version: z.number().int(),
      status: z.enum(['pass', 'fail', 'not-runnable']), failureReason: z.string().nullable(), toolCalls: z.array(z.string()),
      outputTokens: z.number().int().nonnegative().nullable(), wallTimeMs: z.number().int().nonnegative(), overhead: z.enum(['minimal', 'some', 'heavy']),
    },
  }, async a => out(await tools.smoke(a)));

  server.registerTool('augur_run', {
    title: 'Run a job',
    description: 'Run a job and wait up to wait_s seconds (default 300) for the result. When request_id is supplied, the default is to return a receipt immediately. Use augur_result to recover the result. Defaults to read and text output.',
    inputSchema: runSchema,
  }, async (a) => out(await tools.run(a)));

  server.registerTool('augur_code', {
    title: 'Plan, code, and review',
    description: 'Runs a coding workflow and returns its parent job. Supply routes for assigned stages. The service picks routes for open stages, writes changes in a job folder, and attaches the final review to the parent.',
    inputSchema: {
      prompt: z.string().min(1).describe('The coding request.'),
      data_tier: z.enum(DATA_TIERS).describe('The most sensitive data the request or folder contains.'),
      routes: z.strictObject({ plan: z.string().min(1).optional(), code: z.string().min(1).optional(), review: z.string().min(1).optional() }).optional().describe('Exact Augur route for each assigned stage.'),
      cwd: z.string().optional().describe('The source folder. Defaults to the server folder.'),
      wait_s: z.number().int().min(0).max(900).optional().describe('Seconds to wait for the workflow. Defaults to 300.'),
      name: z.string().optional().describe('Parent job name. Defaults to AUGUR_NAME.'),
    },
  }, async a => out(await tools.code(a)));

  server.registerTool('augur_replay', {
    title: REPLAY_TEXT.title, description: REPLAY_TEXT.description,
    inputSchema: { job: z.string().describe(REPLAY_TEXT.job), route: z.string().describe(REPLAY_TEXT.route) },
  }, async (a) => out(await tools.replay(a)));

  server.registerTool('augur_job', {
    title: 'Read a job', annotations: readOnly,
    description: 'Returns the metadata, attribution, history, parent, children, and retries of a job, without prompt or answer text.',
    inputSchema: { id: z.string().describe('The job id.') },
  }, async (a) => out(await tools.job(a)));

  server.registerTool('augur_result', {
    annotations: readOnly, description: RESULT_TEXT.result,
    inputSchema: { id: z.string().min(1).describe(RESULT_TEXT.id) },
  }, async a => out(await tools.result(a)));

  server.registerTool('augur_jobs', {
    title: 'List jobs', annotations: readOnly,
    description: 'Lists job metadata for the calling session, or every session with all. With a since cursor, returns changes.',
    inputSchema: { ...ledgerFilters, since: z.string().regex(/^(0|[1-9][0-9]{0,19})$/).optional().describe('Service change cursor. Pass 0 first, then the cursor from the last response.') },
  }, async (a) => out(await tools.jobs(a)));

  server.registerTool('augur_job_counts', {
    title: 'Count jobs', annotations: readOnly, description: 'Counts matching ledger jobs by state.', inputSchema: ledgerFilters,
  }, async a => out(await tools.jobCounts(a)));
  server.registerTool('augur_nodes', {
    title: 'List nodes', annotations: readOnly, description: 'Lists registered nodes, polling cursors, and reachability.',
  }, async () => out(await tools.nodes()));
  server.registerTool('augur_alerts', {
    title: 'List job alert events', annotations: readOnly, description: 'Lists saved job alert events.',
    inputSchema: { since: z.string().optional().describe('An ISO date or elapsed time, such as 6h.') },
  }, async a => out(await tools.alerts(a)));

  server.registerTool('augur_cancel', {
    title: 'Cancel a job', annotations: { destructiveHint: true, openWorldHint: false },
    description: 'Asks a running job to stop.',
    inputSchema: { id: z.string().describe('The job id.') },
  }, async (a) => out(await tools.cancel(a)));

  server.registerTool('augur_balance', {
    title: 'Model balance report', annotations: readOnly,
    description: 'Shows what the automatic balance is doing. Each provider paced against a usage window gets its stance, how far each window runs ahead of or behind pace, its boost and its rough odds. The report also gives Copilot\'s spend this month, how each provider is treated, where each kind of work goes now, and recent picks. Read only.',
    inputSchema: { days: z.number().int().min(1).max(90).optional().describe('How many days of picks to summarize. Defaults to 7.') },
  }, async (a) => out(await tools.balance(a)));

  server.registerTool('gate_status', { title: 'Premium gate status', annotations: readOnly, description: 'Shows each premium provider gate, its pace gap, gated labels and last approval.' }, async () => out(await tools.gateStatus()));
  server.registerTool('gate_report', { title: 'Premium gate report', annotations: readOnly, description: 'Shows premium gate event counts and cost totals.' }, async () => out(await tools.gateReport()));

  server.registerTool('augur_backlog_add', {
    title: 'Add premium backlog item', annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    description: 'Queues agent-authored work for owner approval and a later surplus window. It validates the item against the service backlog schema. MCP cannot run, release, drop or approve backlog items and cannot set released.',
    inputSchema: { item: z.record(z.string(), z.unknown()).describe('A backlog item with requester, repo, task, prompt, activity, data, route, cwd, tools and output fields; lower is optional, estimate is 0 to 100 points of the provider weekly allowance (default 1), and deadline is optional. The service assigns author and approval status.') },
  }, async (a) => out(await tools.backlogAdd(a)));
  server.registerTool('augur_backlog_list', {
    title: 'List premium backlog items', annotations: readOnly,
    description: 'Lists premium backlog items. MCP cannot run, release, drop or approve backlog items.',
    inputSchema: { status: z.enum(['awaiting-approval', 'queued', 'running', 'done', 'failed', 'cancelled', 'expired']).optional() },
  }, async (a) => out(await tools.backlogList(a)));
  server.registerTool('augur_backlog_status', {
    title: 'Premium backlog status', annotations: readOnly,
    description: 'Shows backlog counts, queued items that fit open window budgets and the next expected window. MCP cannot run, release, drop or approve backlog items.',
  }, async () => out(await tools.backlogStatus()));

  server.registerTool('augur_resets', {
    title: 'Reset ledger', annotations: readOnly,
    description: 'Returns recent reset events and a summary of the whole ledger, optionally for one provider. It never changes anything.',
    inputSchema: {
      provider: z.string().min(1).optional().describe('The provider id. Defaults to all providers.'),
      limit: z.number().int().min(1).optional().describe('The most recent events to return. Defaults to 200, capped at 1000.'),
    },
  }, async (a) => out(await tools.resets(a)));

  server.registerTool('augur_reset_plan', {
    title: 'Plan limit resets', annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    description: 'Shows reset grants and week status, replaces manual grants, turns a manual week on or off, or sets the margin. Changes require permission to apply all edits.',
    inputSchema: {
      action: z.enum(['status', 'set', 'week', 'margin']),
      provider: z.string().min(1).optional().describe('Required for set. Status defaults to all providers. Week and margin default to claude.'),
      entries: z.array(z.string()).min(1).optional().describe('For set, counts with optional @YYYY-MM-DD expiries. A bare count has no expiry.'),
      on: z.boolean().optional().describe('For week, true starts a manual week and false clears it.'),
      days: z.number().int().min(0).optional().describe('For margin, the number of days to shift the expiry cutoff.'),
    },
  }, async (a) => out(await tools.resetPlan(a)));

  server.registerTool('augur_pressure', {
    title: 'Plan usage pressure', annotations: readOnly,
    description: 'Shows how much room each model has under its provider\'s plan right now. A low factor means its provider is close to a limit.',
  }, async () => out(await tools.pressure()));

  server.registerTool('augur_routes', {
    title: 'List routes', annotations: readOnly,
    description: 'Lists the routes, the model and adapter behind each, and any reason a route cannot run.',
  }, async () => out(await tools.routes()));

  server.registerTool('augur_route_add', {
    title: 'Add a route',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    description: 'Adds one route and, optionally, its model. The model stays unreviewed, so nothing can run it until the owner confirms it in Model rules. A key is never accepted, and an existing route name is refused with nothing written. Set the key afterwards with augur key set.',
    inputSchema: {
      name: z.string().describe('The route name. A name that already exists is refused.'),
      adapter: z.string().describe('An adapter this service has, such as codex-exec.'),
      provider: z.string().describe('The provider id the model is filed under.'),
      options: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional().describe('Adapter options. A name that looks like a key is refused.'),
      model: z.object({
        label: z.string().describe('The model label. A label with no slash is filed as provider/label.'),
        id: z.string().describe('The model id the API expects.'),
        name: z.string().optional().describe('A display name.'),
      }).optional().describe('The model to add. It stays unreviewed until the owner confirms it in Model rules.'),
      balance_url: z.string().optional().describe('Balance URL for a provider that has no usage reading. The reading stays off until the owner sets its key.'),
      balance_path: z.string().optional().describe('Path into the balance reply, such as $.balance.'),
    },
  }, async (a) => out(await tools.routeAdd(a)));

  const editShape = z.object({
    model: z.string().optional().describe('The route label as augur_policy lists it, such as codex/sol. Leave out for a provider thresholds edit.'),
    provider: z.string().optional().describe('Only needed for a thresholds edit, or when two providers carry the same label.'),
    path: z.array(z.string()).optional().describe('Only with field "balance": the balance setting, one name per level, such as ["tilt", "deep", "strong"] or ["tiers", "codex/gpt-6.1-sol"]. docs/configuring.md lists them. "inherit" puts one back to the starting value.'),
    field: z.string().describe('balance (with a path) sets a balance rule and applies at the default approval level. activities.<activity> (a weight, null to block it, or "inherit"), pause, notes, useAfter apply at once. dataTier, askFirst, output, sandbox, effort, cost, status, dataHandling.<part> and thresholds.<warnPct|denyPct|minBalance> wait for the owner to accept them in Augur.'),
    value: z.any().describe('The new value. Weights are last_resort, occasional, normal, often or preferred. Use "inherit" to go back to the provider default.'),
    reason: z.string().optional().describe('Why, shown to the owner next to a held edit.'),
  });

  server.registerTool('augur_policy', {
    title: 'Read the rules', annotations: readOnly,
    description: 'Returns the full rules from policy.json: every model with its status, data tier, weights, pause, data handling, hold rules and notes, each provider\'s thresholds, the edits queued for the app, the ones waiting for the owner, and what became of recent ones.',
  }, async () => out(await tools.policy()));

  server.registerTool('augur_policy_edit', {
    title: 'Ask for rule edits', annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    description: 'Asks Augur to change rules. Nothing is written to the rules from here: each edit goes to an inbox that the running app checks, then applies through its own rules code, which stamps it and records it in the history. Weights, pauses, notes and hold rules apply within a minute. Anything that changes what data a model may see or whether it runs waits for the owner to accept it in Augur, so an agent cannot widen its own access. The result gives each edit\'s value before and after the request.',
    inputSchema: { edits: z.array(editShape).min(1).max(20).describe('The edits, applied in order.') },
  }, async (a) => out(await tools.editPolicy(a)));

  server.registerTool('augur_pick_preview', {
    title: 'Try a pick under edits', annotations: readOnly,
    description: 'Ranks the models for an activity and data tier as the rules stand now and again with the given edits applied, with each route\'s odds. Nothing is drawn or recorded, and the preview does not count as a pick for running jobs. With include_pending it also applies the edits already queued or waiting for the owner.',
    inputSchema: {
      activity: z.enum(ACTIVITIES).describe('What the work is.'),
      data_tier: z.enum(DATA_TIERS).describe('The most sensitive data the task touches.'),
      edits: z.array(editShape).max(20).optional().describe('Edits to try. A preview cannot use "inherit".'),
      include_pending: z.boolean().optional().describe('Also apply the edits queued or waiting for the owner.'),
      best_only: z.boolean().optional().describe('Accepted and ignored. A preview never draws, so it always reports the top score as the pick.'),
      snippet: z.boolean().optional().describe('One sentence or one bullet, with no prose batch to attach it to.'),
    },
  }, async (a) => out(await tools.pickPreview(a)));

  return server;
}
