// What the MCP server offers, as plain functions over the dispatch service. Kept apart from the protocol so each tool can be tested without a client.
// Every tool goes through the same service and the same rules as the `augur` command. The server holds no authority of its own: it cannot skip the pick
// check, claim that a person named a model, or turn a rule off.
import { call as serviceCall } from '@augur/augurd/client';
import type { ClientOptions } from '@augur/augurd/client';
import { ACTIVITIES, DATA_TIERS, OUTPUT_MODES, balanceField, balanceSegments, checkEdit, cogitatorEntry, editKind, fleetCatalog, fleetOf, fleetOffers, isBalanceField, parseEditState, parseInbox, previewEdits } from '@augur/core';
import type { ActivityId, DataTier, OutputMode, PolicyEdit, PolicyFile, Snapshot } from '@augur/core';
import { JOB_RUNTIMES, TOOL_TIERS, checkBalanceSetting, describeCapabilities, isTerminal, rank, renderReport, renderResets, renderResetStatus, routeAddShapeProblems, seatLines, validateRunOptions, withSplitPools } from '@augur/dispatch-protocol';
import { DURABLE_REQUEST_ID, DURABLE_TEXT, SMOKE_EVAL_TIMEOUT_S, ledgerDate, ledgerDetail, ledgerPage, ledgerQuery, ledgerTime, nameLine, smokeResultLine } from '@augur/dispatch-protocol';
import type { LedgerFilters, LedgerJob, LedgerQuery } from '@augur/dispatch-protocol';
import type { JobRecord, JobRequest, Methods, ProseAddParams, ProseQueueStatus, ProseStatus, ResetAction, ShareCommand, ToolTier, UsageSnapshot } from '@augur/dispatch-protocol';
import { callSession, codexCall } from './call-session.js';
import { withServiceRetry } from './retry.js';

export interface ToolResult { text: string; isError?: boolean; data?: Record<string, unknown> }

export const REPLAY_TEXT = {
  title: 'Replay a job',
  description: 'Runs a finished job again on another route, using its saved prompt and the same job settings. The new job goes through the usual pick, rules, data tier, and route limits, and can be refused like any request. Jobs that used input files or a response schema cannot be replayed.',
  job: 'Id of the finished job to replay.',
  route: 'Route to run the new job on.',
  persistPrompt: "true keeps this job's prompt and input files, false discards them, and leaving it out follows the Keep prompts setting.",
  started: (id: string) => `Replay started as job ${id}.`,
  rejected: (code: string, reason: string) => `Replay refused (${code}): ${reason}`,
  link: (id: string) => `Replay of ${id}.`,
};

export const RESULT_TEXT = {
  key: 'Optional caller-generated UUID that identifies this request. Save it before sending. Repeating the same ID with the same normalized inputs returns the original job, and changed inputs are refused. When supplied, the call returns a receipt immediately unless wait_s is explicit. This mode keeps the named route and disables failover.',
  result: 'Fetch the progress or saved result of an Augur job by local job ID or request UUID. Returns current progress while the job is running, or the saved answer and patch metadata when it is done. Any chat on the same local service can fetch it, including a new one. Results can expire under normal job retention.',
  id: 'Local Augur job ID, raw or qualified, or the request UUID passed to augur_run as request_id.',
  unknown: 'The local service has no receipt for this request_id.',
  uncertain: 'The reply was lost, so it is not known whether the job was accepted. Call augur_result with the request ID, and keep the same ID and inputs if you retry.',
  accepted: 'Augur job accepted with ID ',
};

export interface McpDeps {
  call: typeof serviceCall;
  opts: ClientOptions;
  /** The text of policy.json, or null when it is missing. */
  policyText: () => string | null;
  /** The text of usage.json, or null when it is missing. Used by the dry-run pick. */
  usageText?: () => string | null;
  /** The edits agents have asked for, and what the app did with them. The app owns both files; the server only appends to the inbox. */
  inboxText?: () => string | null;
  editStateText?: () => string | null;
  aliasStateText?: () => string | null;
  aliasInboxText?: () => string | null;
  aliasFlagsText?: () => string | null;
  appendInbox?: (lines: string) => void;
  /** Names this server's calls to the service, so a pick and the run that follows it are matched. */
  session: string;
  cwd: string;
  stamp?: import('@augur/dispatch-protocol').Stamp;
  sleep?: (ms: number) => Promise<void>;
  /** Sends every call straight to `call`, with no waiting out of a service restart. For tests of the call itself. */
  noRetry?: boolean;
}

/** `field: 'balance'` with a `path` edits a balance setting, one name per level; the route labels in it stay whole. */
export interface EditArg { model?: string; provider?: string; field: string; path?: string[]; value: unknown; reason?: string }
export interface PolicyEditArgs { edits: EditArg[]; by?: string }
export interface PreviewArgs { activity: string; data_tier: string; edits?: EditArg[]; include_pending?: boolean; best_only?: boolean; snippet?: boolean }

export interface RouteAddArgs {
  name?: string;
  adapter?: string;
  provider?: string;
  options?: Record<string, unknown>;
  model?: { label?: string; id?: string; name?: string };
  balance_url?: string;
  balance_path?: string;
  /** A key pasted at the top level. The tool refuses it and does not send it on. */
  key?: unknown;
}

export interface RunArgs {
  request_id?: string;
  route: string; prompt: string; activity: string; data_tier: string; tools?: string; output?: string; cwd?: string; timeout_s?: number; wait_s?: number; runtime?: string;
  effort?: string; schema?: Record<string, unknown>; persistPrompt?: boolean; name?: string; chat_title?: string; project?: string;
  packs?: string[]; no_charter?: boolean; conversation?: string; attachments?: string[]; urgent?: boolean; failover?: boolean;
}

const WAIT_DEFAULT_S = 300, WAIT_MAX_S = 900, POLL_MS = 1500;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const fail = (text: string, data?: Record<string, unknown>): ToolResult => ({ text, isError: true, ...(data ? { data } : {}) });
const parseJsonObject = (text: string | null): Record<string, unknown> => { try { const x = JSON.parse(text ?? '{}'); return isObj(x) ? x : {}; } catch { return {}; } };
const parseJsonArray = (text: string | null): Array<Record<string, unknown>> => { try { const x = JSON.parse(text ?? '[]'); return Array.isArray(x) ? x.filter(isObj) : []; } catch { return []; } };
const parseJsonLines = (text: string | null): Array<Record<string, unknown>> => (text ?? '').split(/\r?\n/).filter(Boolean).flatMap(line => { try { const x: unknown = JSON.parse(line); return isObj(x) ? [x] : []; } catch { return []; } });
const oneOf = <T extends string>(list: readonly T[], v: string | undefined, d?: T): T | null => (v === undefined ? d ?? null : list.includes(v as T) ? (v as T) : null);

async function guarded<T>(work: () => Promise<T>, then: (v: T) => ToolResult): Promise<ToolResult> {
  try { return then(await work()); } catch (e) { return fail(e instanceof Error ? e.message : String(e)); }
}

export function createTools(deps: McpDeps) {
  const sleepFor = deps.sleep ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms)));
  const d: McpDeps = { ...deps, call: deps.noRetry ? deps.call : withServiceRetry(deps.call, sleepFor) };
  const sessionNow = () => callSession.getStore() ?? d.stamp?.sessionId ?? d.session;
  const agentSession = () => codexCall.getStore() ? d.session : sessionNow();
  const runSession = () => codexCall.getStore()?.turn ? sessionNow() : agentSession();
  const sleep = d.sleep ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms)));

  const jobLine = (j: LedgerJob) => `${j.id}  ${j.state}  ${j.kind}  ${j.route ?? j.model ?? '-'}  ${j.name || j.summary}${j.replayOf ? `  replay of ${j.replayOf}` : ''}`;

  async function higgsfieldAdvice(a: { candidates?: string[]; requested_model?: string }): Promise<ToolResult> {
    const snapshot = parseJsonObject(d.usageText?.() ?? null);
    const providers = isObj(snapshot.providers) ? snapshot.providers : {};
    const provider = isObj(providers.higgsfield) ? providers.higgsfield : {};
    const notes = isObj(provider.notes) ? provider.notes : {};
    const candidates = a.candidates ?? [];
    const normalize = (s: string) => (s.split(/\r?\n/, 1)[0] ?? '').trim().replace(/\s+unlimited$/i, '').replace(/\s+/g, ' ').toLowerCase();
    const offers = (Array.isArray(notes.higgsfieldOffers) ? notes.higgsfieldOffers : []).filter(isObj)
      .filter(row => typeof row.name === 'string' && typeof row.starts === 'string' && typeof row.expires === 'string')
      .map(row => ({ name: row.name, starts: row.starts, expires: row.expires,
        matchedCandidates: candidates.filter(candidate => normalize(candidate) === normalize(row.name as string)) }));
    const data = { requestedModel: a.requested_model ?? null, candidates, offers,
      offersState: notes.higgsfieldOffersState ?? (notes.higgsfieldPromotionsUnavailable ? 'unavailable' : offers.length ? 'reported' : 'unknown'),
      partial: notes.higgsfieldOffersPartial === true, fetchedAt: provider.fetchedAt ?? null,
      stale: provider.stale !== false || typeof provider.fetchedAt !== 'string' || !Number.isFinite(Date.parse(provider.fetchedAt)) || Date.now() - Date.parse(provider.fetchedAt) > 3600000,
      credits: Array.isArray(provider.money) ? provider.money : [], creditsError: notes.higgsfieldCreditsError ?? provider.error ?? null,
      offerSurface: 'website', cliAndApiEligible: false, accountMatch: 'unknown',
      guidance: 'If the user explicitly requested a model, keep that model and mention relevant promotional alternatives. Verify capabilities and terms yourself before you act on the advice.' };
    return { text: JSON.stringify(data), data };
  }

  async function models(): Promise<ToolResult> {
    const text = d.policyText();
    const reading = fleetOf(parseJsonObject(d.usageText?.() ?? null) as unknown as Snapshot);
    if (!text && !reading) return fail('policy.json was not found. Augur writes it when a rule is saved, so open Augur and confirm the rules for your models first.');
    let file: unknown;
    try { file = JSON.parse(text ?? '{}'); } catch { return fail('policy.json is not valid JSON.'); }
    const providers = isObj(file) && isObj(file.providers) ? file.providers : {};
    const routes = await d.call('routes', undefined, d.opts).catch(() => null);
    const rows: Array<Record<string, unknown>> = [];
    for (const [pid, p] of Object.entries(providers)) {
      if (!isObj(p) || !isObj(p.models)) continue;
      for (const [label, m] of Object.entries(p.models)) {
        if (!isObj(m)) continue;
        const pause = isObj(m.pause) && typeof m.pause.until === 'string' && Date.parse(m.pause.until) > Date.now() ? m.pause : null;
        const knowledge = pid === 'cogitator' ? cogitatorEntry(String(m.id ?? label.slice('cogitator/'.length))) : undefined;
        rows.push({ model: label, id: m.id, provider: pid, status: m.status, cost: m.cost, dataTier: m.dataTier, askFirst: m.askFirst === true, output: m.output, sandbox: m.sandbox === true,
          ...(knowledge ? { uses: knowledge.uses, strengths: knowledge.strengths, limits: knowledge.limits } : {}),
          activities: m.activities, paused: pause ? { until: pause.until, weightsChanged: isObj(pause.weights) } : null,
          routes: (routes ?? []).filter(r => r.model === label).map(r => ({ name: r.name, canRun: r.problem === null, problem: r.problem, capabilities: r.capabilities })) });
      }
    }
    const usable = rows.filter(r => r.status === 'confirmed' && !(isObj(r.paused) && r.paused.weightsChanged !== true));
    const catalog = reading ? fleetCatalog(reading.fleet) : [];
    for (const row of rows.filter(row => row.provider === 'cogitator')) {
      const knowledge = catalog.find(entry => entry.id === row.id);
      if (knowledge) Object.assign(row, { uses: knowledge.uses, strengths: knowledge.strengths, limits: knowledge.limits });
    }
    const offers = reading ? fleetOffers(reading.fleet, rows.filter(row => row.provider === 'cogitator').map(row => ({ label: String(row.model), id: String(row.id) })), (routes ?? []).map(route => route.model)) : [];
    const lines = rows.map(r => `${String(r.model).padEnd(24)} ${String(r.status).padEnd(10)} cost ${String(r.cost).padEnd(9)} data up to ${r.dataTier}${r.askFirst ? ', ask first' : ''}${r.paused ? ', paused' : ''}${(r.routes as unknown[]).length ? '' : ', no route'}`);
    const fleetLines = catalog.map(entry => `${entry.label} (${entry.role ? 'role' : 'model'}): ${(entry.uses ?? []).join(', ') || 'uses unknown'}${entry.chain ? `; chain: ${entry.chain.join(' -> ')}` : ''}; ${entry.strengths ?? 'strengths unknown'} ${entry.limits ?? 'limits unknown'}`);
    const offerLines = offers.map(offer => `Offer: ${offer.id}. The owner can accept with augur models accept ${offer.id}; new entries require confirmation in Model rules.`);
    return { text: `${usable.length} of ${rows.length} models can take jobs now.\n${[...lines, ...(reading ? [`Cogitator fleet read ${reading.fetchedAt}${reading.stale ? ' (stale)' : ''}:`, ...fleetLines, ...offerLines] : [])].join('\n')}`, data: { models: rows, cogitator: catalog, offers, fleetFetchedAt: reading?.fetchedAt ?? null, fleetStale: reading?.stale ?? null } };
  }

  async function aliases(): Promise<ToolResult> {
    const file = policyFile();
    if (!file) return fail('policy.json was not found.');
    const state = parseJsonObject(d.aliasStateText?.() ?? null), offers = parseJsonLines(d.aliasInboxText?.() ?? null), flags = parseJsonArray(d.aliasFlagsText?.() ?? null);
    const rows = Object.entries(file.providers).flatMap(([provider, p]) => Object.entries(p.models).flatMap(([label, model]) => model.series ? [{ label, provider, kind: model.series.kind, pattern: model.series.pattern, id: model.id, name: model.name ?? model.id, refresh: state[label] ?? null, offer: offers.find(o => o.label === label) ?? null, flag: flags.find(f => f.label === label) ?? null }] : []));
    return { text: rows.map(x => `${x.label}  ${x.kind}  ${x.pattern}  ${x.id}  refresh=${JSON.stringify(x.refresh)}  offer=${JSON.stringify(x.offer)}  flag=${JSON.stringify(x.flag)}`).join('\n') || 'No aliases.', data: { aliases: rows } };
  }

  async function pick(a: { activity?: string; data_tier?: string; task?: string; depth?: string; best_only?: boolean; snippet?: boolean; role?: string; model?: string }): Promise<ToolResult> {
    const activity = oneOf(ACTIVITIES, a.activity), dataTier = oneOf(DATA_TIERS, a.data_tier);
    if (a.activity && !activity) return fail(`${a.activity} is not an activity. Use one of: ${ACTIVITIES.join(', ')}.`);
    if (a.data_tier && !dataTier) return fail(`${a.data_tier} is not a data tier. Use one of: ${DATA_TIERS.join(', ')}.`);
    if (!a.task && (!activity || !dataTier)) return fail('Give a task, or both an activity and a data tier, each one of the known values.');
    if (a.model && !a.role) return fail('model names one candidate of a caller-chosen role, so it needs role too.');
    return guarded(() => d.call('pick', { caller: 'interactive', ...(activity ? { activity: activity as ActivityId } : {}), ...(dataTier ? { dataTier: dataTier as DataTier } : {}), ...(a.role ? { role: a.role } : {}), ...(a.model ? { choice: a.model } : {}), ...(a.depth === 'routine' || a.depth === 'everyday' || a.depth === 'deep' || a.depth === 'core' ? { depth: a.depth } : {}), ...(a.task ? { task: a.task } : {}), ...(a.best_only ? { best: true } : {}), ...(a.snippet ? { snippet: true } : {}), session: runSession() }, d.opts), r => {
      if ('error' in r) return fail(r.error);
      const lines = r.ranking.map(x => `${x.model.padEnd(24)} score ${x.score.toFixed(2)}  odds ${Math.round((x.odds ?? 0) * 100)}%  routes ${(r.routes[x.model] ?? []).join(', ') || 'none'}`);
      const callerChoice = a.role && !a.model ? `This role is caller-chosen. Choose one with model from: ${r.ranking.map(x => x.model).join(', ') || 'no permitted candidates'}.` : '';
      return { text: r.pick ? `Pick: ${r.pick} (${r.activity}, ${r.dataTier} data). ${[r.reason, ...seatLines(r.seats ?? {})].filter(Boolean).join('\n')}\n${lines.join('\n')}` : callerChoice || `No model is permitted ${r.activity} on ${r.dataTier} data.\n${lines.join('\n')}`, data: r as unknown as Record<string, unknown> };
    });
  }

  async function smoke(a: { route: string }): Promise<ToolResult> {
    const stamp = { ...d.stamp, origin: 'mcp' as const, originLabel: 'augur-mcp', sessionId: sessionNow() };
    return guarded(() => d.call('smoke', {
      route: a.route, caller: { kind: 'mcp', session: agentSession(), stamp, intent: 'automated' },
    }, { ...d.opts, timeoutMs: (SMOKE_EVAL_TIMEOUT_S + 30) * 1000 }), result => ({ text: smokeResultLine(result), data: { ...result } }));
  }

  async function run(a: RunArgs): Promise<ToolResult> {
    if ('released' in (a as object)) return fail('Only the service runner may set released.');
    if ((a as RunArgs & { allow?: string[] }).allow?.includes('unpicked')) return fail('Only the service runner may release an unpicked premium backlog item.');
    const activity = oneOf(ACTIVITIES, a.activity), dataTier = oneOf(DATA_TIERS, a.data_tier);
    const tools = oneOf(TOOL_TIERS, a.tools, 'read'), output = oneOf(OUTPUT_MODES, a.output, 'text_only');
    if (!activity || !dataTier || !tools || !output) return fail('An activity, a data tier, tools or output is not a known value. The data tier is never assumed: say how sensitive the task is.');
    if (!a.route || !a.prompt) return fail('A route and a prompt are required.');
    const runtime = oneOf(JOB_RUNTIMES, a.runtime);
    if (a.runtime !== undefined && !runtime) return fail('Choose harnessed or bare for the job runtime.');
    if (a.request_id !== undefined && !DURABLE_REQUEST_ID.test(a.request_id)) return fail(DURABLE_TEXT.invalid);
    const badOptions = validateRunOptions(a);
    if (badOptions) return fail(badOptions);
    const scope = codexCall.getStore();
    const stamp = { ...d.stamp, origin: 'mcp' as const, originLabel: 'augur-mcp', sessionId: sessionNow() };
    if (a.name !== undefined) stamp.name = nameLine(a.name);
    if (a.chat_title !== undefined) stamp.sessionTitle = a.chat_title;
    const req: JobRequest = { stamp, route: a.route, activity: activity as ActivityId, dataTier: dataTier as DataTier, tools: tools as ToolTier, output: output as OutputMode, cwd: a.cwd ?? d.cwd,
      ...(runtime ? { runtime } : {}), ...(a.failover === true ? { failover: true } : {}),
      ...(a.effort !== undefined ? { effort: a.effort } : {}), ...(a.schema !== undefined ? { schema: a.schema } : {}),
      ...(a.persistPrompt !== undefined ? { persistPrompt: a.persistPrompt } : {}),
      prompt: { text: a.prompt }, ...(a.timeout_s ? { timeoutS: a.timeout_s } : {}), ...(a.packs ? { packs: a.packs } : {}), ...(a.no_charter ? { noCharter: true } : {}), ...(a.conversation ? { conversation: a.conversation } : {}),
      ...(a.attachments?.length ? { attach: a.attachments } : {}), ...(a.urgent ? { urgent: true } : {}),
      caller: { kind: 'mcp', label: 'augur-mcp', session: runSession(), ...(a.project ? { project: a.project } : {}), ...(scope?.turn ? { codexTurn: scope.turn } : {}), intent: 'interactive' } };
    if (a.request_id !== undefined) {
      const requestId = a.request_id.toLowerCase();
      try {
        const receipt = await d.call('submit_durable', { requestId, request: req }, d.opts);
        if ('id' in receipt && !a.wait_s) {
          return { text: RESULT_TEXT.accepted + receipt.id, data: { ...receipt, requestId, state: 'accepted' } };
        }
        const result = await waitForSubmission(receipt, a.wait_s);
        return { ...result, data: { ...result.data, requestId } };
      } catch (e) {
        const code = (e as { code?: string }).code;
        if (code === 'unreachable' || code === 'closed' || code === 'timeout') return fail(RESULT_TEXT.uncertain, { requestId, state: 'unconfirmed' });
        return fail(e instanceof Error ? e.message : String(e));
      }
    }
    let sub;
    try { sub = await d.call('submit', req, d.opts); } catch (e) { return fail(e instanceof Error ? e.message : String(e)); }
    return waitForSubmission(sub, a.wait_s);
  }

  async function code(a: { prompt: string; data_tier: string; cwd?: string; wait_s?: number; name?: string; routes?: Methods['code']['params']['routes'] }): Promise<ToolResult> {
    const dataTier = oneOf(DATA_TIERS, a.data_tier);
    if (!dataTier || !a.prompt.trim()) return fail('Give a coding request and its data tier.');
    const stamp = { ...d.stamp, origin: 'mcp' as const, originLabel: 'augur-mcp', sessionId: sessionNow() };
    if (a.name !== undefined) stamp.name = nameLine(a.name);
    let sub;
    try {
      sub = await d.call('code', { prompt: a.prompt, dataTier, cwd: a.cwd ?? d.cwd, stamp,
        ...(a.routes ? { routes: a.routes } : {}),
        caller: { kind: 'mcp', label: 'augur-mcp', session: agentSession(), intent: 'automated' } }, d.opts);
    } catch (e) { return fail(e instanceof Error ? e.message : String(e)); }
    return waitForSubmission(sub, a.wait_s);
  }

  async function waitForSubmission(sub: Methods['submit']['result'], seconds?: number): Promise<ToolResult> {
    if ('rejected' in sub) return fail(`Rejected (${sub.rejected.code}): ${sub.rejected.reason}`, { rejected: sub.rejected });
    const waitS = Math.min(Math.max(seconds ?? WAIT_DEFAULT_S, 0), WAIT_MAX_S), until = Date.now() + waitS * 1000;
    let lastId = sub.id;
    while (Date.now() < until) {
      const r = await followed(sub.id).catch(() => null);
      if (r) lastId = r.job.id;
      if (r && isTerminal(r.job.state)) return describeResult(r.job, r.answer, sub.warnings, r.notes, r.chain);
      await sleep(POLL_MS);
    }
    return { text: `Job ${lastId} is still running. Read it later with augur_job.${sub.warnings.length ? `\nWarnings: ${sub.warnings.join(' ')}` : ''}`, data: { id: lastId, state: 'running', warnings: sub.warnings } };
  }

  async function share(a: { action: 'status' | 'sync' | 'requests' } | Extract<ShareCommand, { action: 'request' }>): Promise<ToolResult> {
    return guarded(() => d.call('share', a, d.opts), result => {
      const data = { ...result };
      if (result.action === 'status') {
        const lines = result.grants.map(grant => [grant.id, grant.state, grant.serving, grant.detail,
          grant.usage && `${grant.usage.day} in 24 hours, ${grant.usage.week} in 7 days`].filter(Boolean).join(' | '));
        return { text: lines.join('\n') || 'The share has no grants.', data };
      }
      if (result.action === 'sync') {
        const lines = [result.added.length && `Added routes: ${result.added.join(', ')}.`, result.removed.length && `Removed routes: ${result.removed.join(', ')}.`,
          result.skipped.length && `Could not add routes: ${result.skipped.join(', ')}.`, ...(result.droppedFallbacks ?? []).map(({ source, route }) => `Cleared fallback for ${source}: ${route} is no longer a route.`),
          result.cleanupPending && 'Previous share credentials still need removal.'];
        return { text: lines.filter(Boolean).join('\n') || 'The share routes are up to date.', data };
      }
      if (result.action === 'requests' || result.action === 'request') {
        return { text: result.requests.map(request => [request.want, request.state, request.ownerNote ?? request.note].filter(Boolean).join(' | ')).join('\n') || 'There are no grant requests.', data };
      }
      return fail('The service returned an unexpected share action.');
    });
  }

  async function replay(a: { job: string; route: string }): Promise<ToolResult> {
    return guarded(async () => d.call('replay', { job: await executionId(a.job), route: a.route, caller: { stamp: { ...d.stamp, origin: 'mcp', originLabel: 'augur-mcp', sessionId: sessionNow() }, kind: 'mcp', label: 'augur-mcp', session: sessionNow(), intent: 'interactive' } }, d.opts), r =>
      'rejected' in r ? fail(REPLAY_TEXT.rejected(r.rejected.code, r.rejected.reason), { rejected: r.rejected }) : { text: REPLAY_TEXT.started(r.id), data: { ...r } });
  }

  /** Walks `retriedAs` while each job has finished. A successor that is still running stops the walk. */
  async function followed(start: string): Promise<{ job: JobRecord; answer: string | null; chain: string[]; notes: string[] } | null> {
    const chain: string[] = [];
    const notes: string[] = [];
    let id = start;
    let seen: { job: JobRecord; answer: string | null } | null = null;
    for (let hop = 0; hop < 8; hop++) {
      const r = await d.call('result', { id }, d.opts);
      if (!r) return seen ? { ...seen, chain, notes } : null;
      seen = r;
      if (!chain.includes(id)) chain.push(id);
      const nextId = isTerminal(r.job.state) ? r.job.retriedAs : undefined;
      if (!nextId || chain.includes(nextId)) return { job: r.job, answer: r.answer, chain, notes };
      const next = await d.call('result', { id: nextId }, d.opts);
      if (!next) return { job: r.job, answer: r.answer, chain, notes };
      notes.push(`retried on ${next.job.route} as ${next.job.id}`);
      chain.push(next.job.id);
      if (!isTerminal(next.job.state)) return { job: next.job, answer: next.answer, chain, notes };
      id = next.job.id;
    }
    return seen ? { job: seen.job, answer: seen.answer, chain, notes } : null;
  }

  function describeResult(job: JobRecord, answer: string | null, warnings: string[] = [], notes: string[] = [], chain: string[] = []): ToolResult {
    const ok = job.state === 'completed';
    warnings = [...new Set([...warnings, ...(job.warnings ?? [])])];
    const head = [...(job.replayOf ? [REPLAY_TEXT.link(job.replayOf)] : []), ...(warnings.length ? [`Warnings: ${warnings.join(' ')}`] : []), ...notes];
    const body = ok ? (answer ?? '(no answer text)') : `The job ended as ${job.state}.${job.reason ? ` ${job.reason}` : ''}${answer ? `\n${answer}` : ''}`;
    return { text: head.length ? `${head.join('\n')}\n${body}` : body, ...(ok ? {} : { isError: true }), data: { id: job.id, state: job.state, replayOf: job.replayOf ?? null, answer, reason: job.reason, patch: job.patch, usage: job.usage, ...(chain.length > 1 ? { chain, retriedAs: job.id } : {}) } };
  }

  async function executionId(id: string): Promise<string> {
    if (!id.includes(':')) return id;
    const chain = await d.call('ledger_get', { id }, d.opts);
    if (chain?.job.kind === 'augur-job') return chain.job.localId;
    throw new Error(`Job ${id} is not a local execution job. This command requires a local Augur job id.`);
  }

  async function job(a: { id: string }): Promise<ToolResult> {
    return guarded(async () => {
      const chain = await d.call('ledger_get', { id: a.id }, d.opts);
      if (!chain) return null;
      const history = chain.job.kind === 'augur-job' ? (await d.call('events', { id: chain.job.localId }, d.opts)).map(({ at, kind }) => ({ at, kind })) : [];
      return { ...chain, history };
    }, r => r ? { text: `${ledgerDetail(r)}${r.history.length ? `\nHistory:\n${r.history.map(e => `${ledgerDate(e.at)}  ${e.kind}`).join('\n')}` : ''}`, data: r } : fail('No such job.'));
  }

  async function result(a: { id: string }): Promise<ToolResult> {
    return guarded(async () => {
      const requestId = DURABLE_REQUEST_ID.test(a.id) ? a.id.toLowerCase() : null;
      const id = requestId ? (await d.call('submission', { requestId }, d.opts))?.id : a.id;
      if (!id) return fail(RESULT_TEXT.unknown, { requestId });
      const found = await followed(id);
      if (!found) return fail('No such job.');
      const { job, answer, chain, notes } = found;
      const response = isTerminal(job.state)
        ? describeResult(job, answer, [], notes, chain)
        : { text: `${job.id}  ${job.state}`, data: { id: job.id, state: job.state } };
      return { ...response, data: { ...response.data, ...(requestId ? { requestId } : {}) } };
    }, response => response);
  }

  const query = (a: LedgerFilters): LedgerQuery => ledgerQuery(a, sessionNow());

  async function jobs(a: LedgerFilters & { since?: string }): Promise<ToolResult> {
    return guarded(async () => {
      const now = Date.now();
      const q = ledgerQuery({ ...a, limit: a.limit ?? 20 }, sessionNow(), now);
      if (a.since === undefined) return ledgerPage(await d.call('ledger_list', q, d.opts), a, now);
      if (a.page !== undefined) throw new Error('Pass a change cursor or a page cursor, not both.');
      const page = await d.call('ledger_changes', { since: a.since, limit: q.limit }, d.opts);
      const ids = new Set<string>();
      let next: string | null | undefined;
      do {
        const matches = await d.call('ledger_list', { ...q, limit: 1000, ...(next ? { page: next } : {}) }, d.opts);
        for (const job of matches.jobs) ids.add(job.id);
        next = matches.next;
      } while (next);
      return { ...page, changes: page.changes.filter(c => 'job' in c && ids.has(c.job.id)) };
    }, r => 'jobs' in r ? { text: r.jobs.map(jobLine).join('\n') || 'No jobs.', data: { ...r } }
      : { text: r.changes.map(c => 'job' in c ? `${c.cursor}  ${jobLine(c.job)}` : '').join('\n') || 'No matching changes.', data: { ...r } });
  }

  async function jobCounts(a: LedgerFilters): Promise<ToolResult> {
    return guarded(() => d.call('ledger_counts', query(a), d.opts), counts => ({ text: Object.entries(counts).map(([state, n]) => `${state}: ${n}`).join('\n'), data: { counts } }));
  }

  async function nodes(): Promise<ToolResult> {
    return guarded(() => d.call('ledger_nodes', undefined, d.opts), nodes => ({ text: nodes.map(n => `${n.node}  last poll ${ledgerDate(n.lastSeenAt)}  cursor ${n.cursor}  ${n.unreachableSince !== null ? 'unreachable' : n.lastSeenAt === null ? 'unknown' : 'reachable'}  unreachable since ${ledgerDate(n.unreachableSince)}${n.gap ? `\n  History gap since ${ledgerDate(n.gap.at)}` : ''}`).join('\n') || 'No registered nodes.', data: { nodes } }));
  }

  async function alerts(a: { since?: string }): Promise<ToolResult> {
    return guarded(async () => {
      const since = a.since === undefined ? null : ledgerTime(a.since);
      return (await d.call('ledger_alerts', undefined, d.opts)).filter(event => since === null || event.at >= since);
    }, alerts => ({ text: alerts.map(a => `${ledgerDate(a.at)}  ${a.type}  ${a.jobId}  ${a.summary}`).join('\n') || 'No job alert events.', data: { alerts } }));
  }

  async function cancel(a: { id: string }): Promise<ToolResult> {
    return guarded(async () => d.call('cancel', { id: await executionId(a.id) }, d.opts), r => r ? { text: r.ok ? `Cancel requested (${r.state}).` : `Already ${r.state}.`, data: r as unknown as Record<string, unknown> } : fail('No such job.'));
  }

  async function balance(a: { days?: number }): Promise<ToolResult> {
    return guarded(() => d.call('balance', typeof a.days === 'number' ? { days: a.days } : undefined, d.opts), r => 'error' in r ? fail(r.error) : { text: renderReport(r).join('\n'), data: r as unknown as Record<string, unknown> });
  }

  async function resets(a: { provider?: string; limit?: number }): Promise<ToolResult> {
    return guarded(() => d.call('resets', a, d.opts), r => ({ text: renderResets(r).join('\n'), data: { events: r.events, summary: r.summary } }));
  }

  async function resetPlan(a: { action: ResetAction['action']; provider?: string; entries?: string[]; on?: boolean; days?: number }): Promise<ToolResult> {
    const { action, provider, entries, on, days } = a;
    let request: ResetAction;
    switch (action) {
      case 'status': request = { action, provider }; break;
      case 'set':
        if (!provider || !entries?.length) return fail('Give a provider and at least one reset count.');
        request = { action, provider, entries };
        break;
      case 'week':
        if (on === undefined) return fail('Set on to true or false.');
        request = { action, provider, on };
        break;
      case 'margin':
        if (days === undefined) return fail('Give the margin in days.');
        request = { action, provider, days };
        break;
    }
    return guarded(() => d.call('reset_plan', request, d.opts), r => ({ text: renderResetStatus(r), data: { providers: r } }));
  }

  async function pressure(): Promise<ToolResult> {
    return guarded(() => d.call('pressure', undefined, d.opts), r => r
      ? { text: `Scarcity ${r.scarcity}.\n${Object.entries(r.factors).map(([m, f]) => `${m.padEnd(24)} usage factor ${f.toFixed(2)}`).join('\n')}`, data: r as unknown as Record<string, unknown> }
      : fail('Pressure needs policy.json and usage.json.'));
  }

  async function routes(): Promise<ToolResult> {
    return guarded(() => d.call('routes', undefined, d.opts), r => ({ text: r.map(x => {
      const modes = Object.keys(x.runtimes ?? {});
      const runtimes = modes.length ? `   ${modes.join(', ')}${modes.length > 1 ? ' (harnessed default)' : ''}` : '';
      return `${x.name.padEnd(14)} ${x.model.padEnd(20)} ${x.adapter}   ${describeCapabilities(x.capabilities)}${runtimes}${x.problem ? `   cannot run: ${x.problem}` : ''}`;
    }).join('\n') || 'No routes.', data: { routes: r } }));
  }

  async function proseAdd(item: Record<string, unknown>): Promise<ToolResult> {
    return guarded(() => d.call('prose_add', item as unknown as ProseAddParams, d.opts), r => 'error' in (r as object) ? fail((r as { error: string }).error) : { text: `Added prose item ${(r as { id: string }).id}.`, data: r as Record<string, unknown> });
  }
  async function proseList(a: { status?: string }): Promise<ToolResult> {
    return guarded(() => d.call('prose_list', a.status ? { status: a.status as ProseStatus } : undefined, d.opts), r => ({ text: (r as Array<{ id: string; status: string; repo: string; target: string }>).map(x => `${x.id}  ${x.status}  ${x.repo}  ${x.target}`).join('\n') || 'No prose items.', data: { items: r as unknown[] } }));
  }
  async function proseStatus(): Promise<ToolResult> {
    return guarded(() => d.call('prose_status', undefined, d.opts), r => { const x = r as ProseQueueStatus; return { text: `${Object.entries(x.counts).map(([k, v]) => `${k}: ${v}`).join(', ')}; ${x.due ? 'batch due' : 'batch not due'}.`, data: { ...x } }; });
  }

  /** Adds one route. A key or a bad shape is refused here, so it never reaches the service. The service checks the rest and writes. */
  async function routeAdd(a: RouteAddArgs): Promise<ToolResult> {
    const raw: Record<string, unknown> = { ...a };
    if (a.balance_url !== undefined) raw.balanceUrl = a.balance_url;
    if (a.balance_path !== undefined) raw.balancePath = a.balance_path;
    delete raw.balance_url; delete raw.balance_path;
    const problems = routeAddShapeProblems(raw);
    if (problems.length) return fail(`Nothing was written. ${problems.join(' ')}`);
    const options: Record<string, string | number | boolean> = {};
    if (a.options) for (const [key, value] of Object.entries(a.options)) if (typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value)) || typeof value === 'boolean') options[key] = value;
    const model = a.model && typeof a.model.label === 'string' && typeof a.model.id === 'string'
      ? { label: a.model.label, id: a.model.id, ...(typeof a.model.name === 'string' ? { name: a.model.name } : {}) } : undefined;
    const params = {
      name: a.name ?? '', adapter: a.adapter ?? '', provider: a.provider ?? '',
      ...(a.options ? { options } : {}),
      ...(model ? { model } : {}),
      ...(a.balance_url !== undefined ? { balanceUrl: a.balance_url } : {}),
      ...(a.balance_path !== undefined ? { balancePath: a.balance_path } : {}),
    };
    return guarded(() => d.call('route_add', params, d.opts), r => {
      const text = typeof r.text === 'string' ? r.text : 'The service did not say what happened.';
      return r.ok ? { text, data: r as unknown as Record<string, unknown> } : fail(text, r as unknown as Record<string, unknown>);
    });
  }

  // ------------------------------------------------------------------ rules: read, ask for edits, and try them

  const readJson = (text: string | null): unknown => { try { return text ? JSON.parse(text) : null; } catch { return null; } };
  const policyFile = (): PolicyFile | null => { const v = readJson(d.policyText()); return isObj(v) && isObj(v.providers) ? v as unknown as PolicyFile : null; };
  const labelProvider = (file: PolicyFile, model: string, provider?: string): string | null => {
    const hits = Object.entries(file.providers).filter(([id, p]) => (!provider || id === provider) && p.models[model]).map(([id]) => id);
    return hits.length === 1 ? hits[0] as string : null;
  };
  /** The value a field has in policy.json now. */
  const current = (file: PolicyFile, e: PolicyEdit): unknown => {
    if (isBalanceField(e.field)) { let at: unknown = file.balance; for (const k of balanceSegments(e.field)) { if (!isObj(at) || !Object.hasOwn(at, k)) return null; at = at[k]; } return at ?? null; }
    const p = file.providers[e.provider];
    if (e.field.startsWith('thresholds.')) return (p?.thresholds as unknown as Record<string, unknown> | undefined)?.[e.field.slice(11)] ?? null;
    const m = p?.models[e.model] as unknown as Record<string, unknown> | undefined;
    if (!m) return null;
    if (e.field.startsWith('activities.')) return isObj(m.activities) ? m.activities[e.field.slice(11)] ?? null : null;
    if (e.field.startsWith('dataHandling.')) return isObj(m.dataHandling) ? m.dataHandling[e.field.slice(13)] ?? null : null;
    return m[e.field] ?? null;
  };
  const toEdit = (file: PolicyFile, a: EditArg, by: string, id: string, at: string): PolicyEdit | { problem: string } => {
    if (!a.field) return { problem: 'An edit names a field.' };
    if (a.field === 'series' || a.field === 'role') return { problem: `${a.field} can only be set by the owner in the terminal.` };
    if (a.field === 'balance') {
      if (!Array.isArray(a.path) || !a.path.every(x => typeof x === 'string')) return { problem: 'A balance edit gives a path: one name per level, such as ["tilt", "deep", "strong"].' };
      const bad = checkBalanceSetting(a.path, a.value);
      return bad ? { problem: bad } : { id, at, by, provider: '', model: '', field: balanceField(a.path), value: a.value, ...(a.reason ? { reason: a.reason } : {}) };
    }
    if (isBalanceField(a.field)) return { problem: 'Name a balance setting with field "balance" and a path.' };
    const thresholds = a.field.startsWith('thresholds.');
    const provider = thresholds ? a.provider ?? (a.model ? labelProvider(file, a.model) : null) ?? '' : labelProvider(file, a.model ?? '', a.provider);
    if (!provider) return { problem: thresholds ? 'A thresholds edit names its provider.' : a.model ? `${a.model} is not in the rules, or more than one provider has it.` : 'An edit names a model.' };
    return { id, at, by, provider, model: thresholds ? '' : a.model as string, field: a.field, value: a.value, ...(a.reason ? { reason: a.reason } : {}) };
  };
  const pending = (): PolicyEdit[] => {
    const seen = new Set(parseEditState(d.editStateText?.() ?? null).seen);
    return parseInbox(d.inboxText?.() ?? null).filter(e => !seen.has(e.id));
  };

  /** The full rules as policy.json holds them, with the edits still waiting and what became of the recent ones. */
  async function policy(): Promise<ToolResult> {
    const file = policyFile();
    if (!file) return fail('policy.json was not found. Augur writes it when a rule is saved, so open Augur and confirm the rules for your models first.');
    const state = parseEditState(d.editStateText?.() ?? null), queued = pending();
    const count = Object.values(file.providers).reduce((n, p) => n + Object.keys(p.models).length, 0);
    const lines = [`${count} models. ${queued.length} edit${queued.length === 1 ? '' : 's'} queued for the app, ${state.held.length} waiting for the owner.`,
      ...state.held.map(h => `  waiting: ${h.model || h.provider} ${h.field} -> ${JSON.stringify(h.value)} (${h.by})`)];
    return { text: lines.join('\n'), data: { updatedAt: file.updatedAt, weights: file.weights, dataTiers: file.dataTiers, activities: file.activities, unreviewed: file.unreviewed, providers: file.providers,
      queued, held: state.held, recent: state.results.slice(-20) } };
  }

  /**
   * Asks for edits to the rules. The server writes nothing but a line in the inbox: the running app checks each edit and applies it through the rules' own code.
   * Weights, pauses, notes and hold rules apply at once. Data tier, ask first, output, sandbox, cost, status, data handling and thresholds wait in the app for the owner.
   */
  async function editPolicy(a: PolicyEditArgs): Promise<ToolResult> {
    const file = policyFile();
    if (!file) return fail('policy.json was not found. Augur writes it when a rule is saved.');
    if (!d.appendInbox) return fail('This server cannot reach the edit inbox.');
    if (!Array.isArray(a.edits) || !a.edits.length) return fail('Give at least one edit.');
    const by = a.by ?? `augur-mcp ${d.session}`, at = new Date().toISOString();
    const rows: Array<Record<string, unknown>> = [], lines: string[] = [];
    for (const [i, arg] of a.edits.slice(0, 20).entries()) {
      const e = toEdit(file, arg, by, `${at}-${d.session}-${i}`, at);
      if ('problem' in e) { rows.push({ model: arg.model, field: arg.field === 'balance' ? `balance.${(arg.path ?? []).join('.')}` : arg.field, status: 'rejected', reason: e.problem }); continue; }
      const bad = checkEdit(e, (p, m) => !!file.providers[p]?.models[m]);
      const shown = isBalanceField(e.field) ? `balance.${balanceSegments(e.field).join('.')}` : e.field;
      if (bad) { rows.push({ model: e.model || e.provider, field: shown, status: 'rejected', reason: bad }); continue; }
      lines.push(JSON.stringify(e));
      rows.push({ model: e.model || e.provider, field: shown, before: current(file, e), value: e.value, status: editKind(e.field) === 'direct' ? 'queued' : 'needs-owner' });
    }
    if (lines.length) d.appendInbox(`${lines.join('\n')}\n`);
    const queued = rows.filter(r => r.status === 'queued').length, held = rows.filter(r => r.status === 'needs-owner').length, rejected = rows.filter(r => r.status === 'rejected').length;
    const text = [`${queued} queued, ${held} waiting for the owner to accept in Augur, ${rejected} rejected.`,
      ...rows.map(r => `${String(r.model ?? '').padEnd(24)} ${String(r.field).padEnd(26)} ${r.status}${r.reason ? `: ${r.reason}` : ` (${JSON.stringify(r.before)} -> ${JSON.stringify(r.value)})`}`),
      queued || held ? 'Augur applies queued edits within a minute while it is running, or when its panel opens. Read augur_policy afterwards for the result.' : ''].filter(Boolean).join('\n');
    return { text, ...(rejected === rows.length ? { isError: true } : {}), data: { edits: rows } };
  }

  /** Ranks the models for an activity and data tier as the rules stand, and again with the given edits applied, without recording a pick. */
  async function pickPreview(a: PreviewArgs): Promise<ToolResult> {
    const file = policyFile();
    if (!file) return fail('policy.json was not found.');
    const activity = oneOf(ACTIVITIES, a.activity), dataTier = oneOf(DATA_TIERS, a.data_tier);
    if (!activity || !dataTier) return fail(`Give an activity (${ACTIVITIES.join(', ')}) and a data tier (${DATA_TIERS.join(', ')}).`);
    const usageValue = readJson(d.usageText?.() ?? null), usage = isObj(usageValue) && isObj(usageValue.providers) ? withSplitPools(usageValue as unknown as UsageSnapshot) : null;
    const given: PolicyEdit[] = [], problems: string[] = [], at = new Date().toISOString();
    for (const [i, arg] of (a.edits ?? []).entries()) {
      const e = toEdit(file, arg, 'preview', `p${i}`, at);
      if ('problem' in e) problems.push(`${arg.model ?? ''} ${arg.field}: ${e.problem}`); else given.push(e);
    }
    const waiting = a.include_pending ? [...pending(), ...parseEditState(d.editStateText?.() ?? null).held] : [];
    const preview = previewEdits(file, [...waiting, ...given]);
    problems.push(...preview.problems);
    const show = (f: PolicyFile) => rank(f, usage, { activity, dataTier, ...(a.snippet ? { snippet: true } : {}) });
    const before = show(file), after = show(preview.file);
    const names = (r: ReturnType<typeof rank>) => r.ranking.map(x => `${x.model} ${x.score.toFixed(2)} ${Math.round(x.odds * 100)}%`);
    const text = [`${activity} on ${dataTier} data. Now: ${before.pick ?? 'no model is permitted'}. With ${preview.applied} edit${preview.applied === 1 ? '' : 's'}: ${after.pick ?? 'no model is permitted'}.`,
      'preview: no draw made',
      `Now:        ${names(before).join(', ') || '(none)'}`, `With edits: ${names(after).join(', ') || '(none)'}`, ...(problems.length ? ['Not applied:', ...problems.map(p => `  ${p}`)] : [])].join('\n');
    return { text, data: { activity, dataTier, now: before, withEdits: after, applied: preview.applied, problems } };
  }

  async function gateStatus(): Promise<ToolResult> {
    return guarded(() => d.call('gate_status', undefined, d.opts), r => 'error' in r ? fail(r.error) : { text: r.providers.map(p => `${p.provider}: ${p.state}, ${p.gap === null ? 'no weekly window' : `${p.gap} points behind pace`}${p.window ? `; ${p.window}` : ''}; gated ${p.labels.join(', ')}${p.lastApproval ? `; approved ${p.lastApproval}` : ''}`).concat(r.backlog?.awaiting.length ? [`${r.backlog.awaiting.length} premium ${r.backlog.awaiting.length === 1 ? 'task waits' : 'tasks wait'} for the owner's approval`] : []).join('\n') || 'No premium gates.', data: r as unknown as Record<string, unknown> });
  }
  async function gateReport(): Promise<ToolResult> {
    return guarded(() => d.call('gate_report', undefined, d.opts), r => 'error' in r ? fail(String(r.error)) : { text: JSON.stringify(r), data: r as Record<string, unknown> });
  }

  async function backlogAdd(a: { item: unknown }): Promise<ToolResult> {
    return guarded(() => d.call('backlog_add', { item: a.item }, d.opts), r => 'error' in (r as object) ? fail((r as { error: string }).error) : { text: `Added backlog item ${(r as { id: string }).id} (${(r as { status: string }).status}).`, data: r as Record<string, unknown> });
  }
  async function backlogList(a: { status?: string }): Promise<ToolResult> {
    return guarded(() => d.call('backlog_list', a.status ? { status: a.status } : undefined, d.opts), r => { const rows = r as Array<Record<string, unknown>>; return { text: rows.map(backlogLine).join('\n') || 'No backlog items.', data: { items: rows.map(backlogView) } }; });
  }
  async function backlogStatus(): Promise<ToolResult> {
    return guarded(() => d.call('backlog_status', undefined, d.opts), r => {
      const body = r as Record<string, unknown>, items = Array.isArray(body.items) ? body.items.map(x => backlogView(x as Record<string, unknown>)) : [];
      const data = { ...body, items };
      return { text: JSON.stringify(data), data };
    });
  }

  function backlogView(x: Record<string, unknown>): Record<string, unknown> {
    const prompt = x.prompt as { file?: string; text?: string } | undefined;
    const { prompt: _prompt, ...item } = x;
    return { ...item, promptSource: prompt?.file ? { file: prompt.file } : { inlineLength: prompt?.text?.length ?? 0 } };
  }

  function backlogLine(x: Record<string, unknown>): string {
    const prompt = x.prompt as { file?: string; text?: string } | undefined;
    const source = prompt?.file ? `file ${prompt.file}` : `inline ${prompt?.text?.length ?? 0} chars`;
    return `${x.id}  ${x.author}  ${x.status}  ${x.route}  activity=${x.activity} requester=${x.requester} repo=${x.repo}  data=${x.data} tools=${x.tools} output=${x.output} cwd=${x.cwd} prompt=${source} estimate=${x.estimate ?? 1} deadline=${x.deadline ?? 'none'}  ${x.task}`;
  }

  return { models, higgsfieldAdvice, aliases, pick, run, code, smoke, share, replay, job, result, jobs, jobCounts, nodes, alerts, cancel, pressure, balance, resets, resetPlan, routes, routeAdd, policy, editPolicy, pickPreview, proseAdd, proseList, proseStatus, gateStatus, gateReport, backlogAdd, backlogList, backlogStatus };
}

export type Tools = ReturnType<typeof createTools>;
