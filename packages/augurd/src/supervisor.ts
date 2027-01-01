// Accepts jobs, applies the rules, launches one runner per job and keeps the store true to what the runners leave on disk.
import { spawn, spawnSync } from 'node:child_process';
import { hostname, tmpdir } from 'node:os';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { utimesSync, appendFileSync, closeSync, cpSync, existsSync, mkdtempSync, lstatSync, mkdirSync, opendirSync, openSync, readFileSync, readdirSync, readSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { ACTIVITIES, DATA_TIERS, OUTPUT_MODES } from '@augur/core';
import type { PolicyFile } from '@augur/core';
import { BRIEF_RESULTS, GRADE_LABELS, STUDENT_RE, classifyDepth, classifyTask, decide as decideGrade, fitScores, grade as gradeText, gradeStats, gradeTier } from '@augur/decision';
import type { BriefResult, DecisionBackend, GradeVerdictLabel } from '@augur/decision';
import { ASK_TEXT, BUDGET_WINDOW_MS, NAMED_PROMPT_WINDOW, PICK_WINDOW_MIN, TOOL_TIERS, account, agreement, attachmentKind, balanceReport, budgetStatus, calibrateRoutes, copilotSpend, checkLineage, routeSecretName, checkNamed, checkPick, evaluate, failureLine, isTerminal, learnedShares, learnedTilt, lookup, matchNamedModels, pressure, propose, rank, resolveBalance, resolveLabel, surplusWindowStatus, trainingKey, usageFactors, schemaPrompt, validateRunOptions, validateSchemaAnswer } from '@augur/dispatch-protocol';
import type { Adapter, BalanceReport, BudgetStatus, Conversation, Depth, GradeAnswer, GradeParams, GradeReport, JobRecord, JobRequest, LaunchPlan, PickAnswer, PickParams, RateCard, Rejection, ResolvedAttachment, RouteCapabilities, RouteConfig, UsageSnapshot } from '@augur/dispatch-protocol';
import { JOB_RUNTIMES } from '@augur/dispatch-protocol';
import { routeRuntimes, runtimeCredential, type RuntimeCredential } from './route-runtimes.js';
import { openaiApi } from './adapters/api.js';
import { MAX_COMMAND_LINE, optNum, optStr } from './adapters/util.js';
import { atomicWrite } from './home-files.js';
import { realInside, realInsideAny, realOf } from './real-paths.js';
import type { ServiceConfig } from './config.js';
import { buildEnv } from './env.js';
import type { Store, Submission } from './store.js';
import type { DecisionLog } from './decisions.js';
import { buildCharter, resolveAmbient, resolveCharterDir } from './charter.js';

const CODEX_PROMPT_PREFIX = 'codex-turn:';
const codexId = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
function codexPromptScope(thread: string | undefined, turn: string): string | null {
  return typeof thread === 'string' && typeof turn === 'string' && codexId.test(thread) && codexId.test(turn)
    ? `${CODEX_PROMPT_PREFIX}${thread.toLowerCase()}:${turn.toLowerCase()}` : null;
}

// Route and install failures stay queued; item-specific rule failures end the item.
export const REJECTION_CATEGORIES = {
  transient: ['model_unreviewed', 'no_policy', 'adapter_unavailable', 'sandbox_required', 'isolation_required', 'text_only', 'read_not_enforceable', 'unknown_route', 'unknown_model', 'model_paused', 'ask_first', 'quota_denied', 'pace_denied', 'not_picked', 'budget_exhausted', 'jobs_off'],
  permanent: ['activity_not_permitted', 'data_tier_too_high', 'bad_request', 'prompt_too_large', 'attachment_rejected', 'depth_exceeded', 'descendants_exceeded', 'delegation_not_granted', 'unknown_job', 'no_saved_prompt', 'job_not_finished', 'inputs_not_replayable'],
} as const;
import { loadToolkits } from './toolkits.js';
import { fillJobName, fillJobSummary, type JobSummarizer } from './job-summary.js';
import { inferStamp, type PeerInfo } from './job-stamp.js';
import { DURABLE_TEXT, validStamp } from '@augur/dispatch-protocol';
import { SMOKE_EVAL_TIMEOUT_S, looksLikeSecretValue, smokeOverhead } from '@augur/dispatch-protocol';
import type { Extraction, Methods, SmokeResult } from '@augur/dispatch-protocol';
import { SMOKE_EVAL_PROMPT, SMOKE_EVAL_VERSION, SMOKE_FILE, smokeFileProblem } from './smoke-eval.js';
import { MAX_HOPS, classifyFailure, classifyNetworkFailure, networkBackoffS } from './failover.js';
import { RouteLimits, isUsageLimit } from './route-limits.js';
import { augurHome, scriptPath } from './paths.js';
import { browserBridgeGrant, type BrowserBridge } from './browser-bridge.js';
import { hasStoredKey } from './secrets.js';
import { RubricStore } from './rubrics.js';
import { ProseQueue } from './prose-queue.js';
import type { ProseItem, ProseStatus } from './prose-queue.js';
import { appendGate, gateTotals, readGate } from './balance-files.js';
import { PremiumBacklog } from './premium-backlog.js';
import type { BacklogItem, BacklogStatus } from './premium-backlog.js';
import { QUICK_ADAPTERS, Slots } from './slots.js';
import { CODING_ADAPTER, CODING_ROLES, REVIEW_SCHEMA, codingRouteProblem, runCoding } from './coding.js';
import type { CodingRole, CodingStep } from './coding.js';

export const REPLAY_TEXT = {
  unknownJob: 'No job has that id.',
  noSavedPrompt: 'This job has no saved prompt to replay.',
  notFinished: 'This job has not finished yet.',
  inputs: (items: string[]) => `Replay cannot reproduce ${items.join(', ')} yet.`,
  inputFile: (name: string) => `input file ${name}`,
  schema: 'response schema',
  missingInputs: 'missing input details',
  badPersistence: 'persistPrompt must be true or false.',
  badReplay: 'Replay needs a job, a route, and a caller.',
};

export interface SupervisorDeps {
  browser?: BrowserBridge;
  browserPipe?: string;
  summarizer?: JobSummarizer;
  syncShare?: (keyName: string) => Promise<void>;
  store: Store; config: ServiceConfig; dir: string; adapters: Map<string, Adapter>;
  /** Augur home. The charter folder is `<home>/charter` unless `runner.charterDir` is set. */
  home?: string;
  routes: () => Record<string, RouteConfig> | null; policy: () => PolicyFile | null; usage: () => UsageSnapshot | null;
  /** Answers the typed questions behind a pick by task description. `local` is a backend that runs on this network, for text about students. */
  decision?: { primary: DecisionBackend; local?: DecisionBackend };
  /** Where picks and their outcomes are recorded for training. */
  decisions?: DecisionLog;
  runnerPath?: string; now?: () => number; env?: NodeJS.ProcessEnv;
  /** The owner's rate card, read when a budget is checked. */
  rates?: () => RateCard;
  /** Whether each job runs in its own systemd user scope. Defaults to asking systemd once; tests stand in for it. */
  scopes?: () => boolean;
  /** Why jobs are refused right now (Augur set to usage only), or null when they run. */
  jobsOff?: () => string | null;
  /** Whether this computer cannot reach the internet right now. Defaults to a short connection test; tests stand in for it. */
  offline?: () => boolean;
  /** Seconds to wait before network retry `attempt`. Defaults to 10, 20, 40, then 60; tests shorten it. */
  networkBackoffS?: (attempt: number) => number;
}

/** True when a connection to a public address on port 443 fails within three seconds. A probe that cannot run counts as online. */
export function internetDown(): boolean {
  const probe = "const s=require('net').connect({host:'1.1.1.1',port:443});s.setTimeout(3000);s.on('connect',()=>process.exit(0));s.on('error',()=>process.exit(1));s.on('timeout',()=>process.exit(1));";
  const r = spawnSync(process.execPath, ['-e', probe], { stdio: 'ignore', timeout: 6000, windowsHide: true, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } });
  return r.status === 1;
}

let scopeProbe: boolean | undefined;
/** Whether systemd can give a job its own user scope here, so cancelling it also ends processes that left its process group. Asked once. */
export function systemdScopes(): boolean {
  scopeProbe ??= process.platform === 'linux'
    && spawnSync('systemd-run', ['--user', '--scope', '--quiet', '--collect', 'true'], { stdio: 'ignore', timeout: 10000 }).status === 0;
  return scopeProbe;
}

export type SubmitResult = { id: string; warnings: string[] } | { rejected: Rejection };
type SubmitChain = { req: JobRequest; hops: string[]; resumes?: number; netTries?: number; coding?: CodingStep; durable?: boolean; requestedRoute?: boolean };

const readJson = <T>(path: string): T | null => { try { return JSON.parse(readFileSync(path, 'utf8')) as T; } catch { return null; } };
const alive = (pid: number | null | undefined): boolean => { if (!pid) return false; try { process.kill(pid, 0); return true; } catch { return false; } };
const reject = (code: Rejection['code'], reason: string): { rejected: Rejection } => ({ rejected: { code, reason } });
const COPY_EXCLUDE = new Set(['.git', 'node_modules', '.venv']);
/** Files that usually hold secrets stay out of the copy a patch-only job works on. The copy limits what a job can change, and this keeps the obvious credentials out of its view too. */
const SECRET_FILE = /^(\.env(\..*)?|id_(rsa|dsa|ecdsa|ed25519)|\.npmrc|\.pypirc|\.netrc|.*\.(pem|key|p12|pfx))$/i;
/** The most a job's working directory may hold when it is copied for a sandbox. The copy runs on the service's own thread, so a larger folder is refused up front rather than freezing every other request. */
export const COPY_MAX_FILES = 20000;
export const COPY_MAX_BYTES = 512 * 1024 * 1024;
/** A filter for one copy: it leaves out secrets and build folders, skips links and junctions (a loop would never end), and stops the copy when it passes the caps. */
export const copyFilterWithCaps = (maxFiles = COPY_MAX_FILES, maxBytes = COPY_MAX_BYTES): ((src: string) => boolean) => {
  let files = 0, bytes = 0;
  return (src: string): boolean => {
    const name = basename(src);
    if (COPY_EXCLUDE.has(name) || SECRET_FILE.test(name)) return false;
    let st; try { st = lstatSync(src); } catch { return false; }
    if (st.isSymbolicLink()) return false;
    if (st.isDirectory() && name === 'target' && readdirSync(dirname(src)).some(entry => entry === 'Cargo.toml' || entry === 'pom.xml')) return false;
    if (st.isFile()) {
      files += 1; bytes += st.size;
      if (files > maxFiles) throw new Error(`the working directory holds more than ${maxFiles} files; pass a smaller cwd with only what the job needs`);
      if (bytes > maxBytes) throw new Error(`the working directory holds more than ${Math.round(maxBytes / 1024 / 1024)} MB; pass a smaller cwd with only what the job needs`);
    }
    return true;
  };
};
function checkWorkspace(cwd: string): void {
  const filter = copyFilterWithCaps();
  const walk = (src: string): void => {
    if (!filter(src) || !lstatSync(src).isDirectory()) return;
    const dir = opendirSync(src);
    try {
      let entry;
      while ((entry = dir.readSync()) !== null) walk(join(src, entry.name));
    } finally { dir.closeSync(); }
  };
  walk(cwd);
}
const GIT = ['-c', 'core.autocrlf=false', '-c', 'core.safecrlf=false'];
const NULL_DEVICE = process.platform === 'win32' ? 'NUL' : '/dev/null';

function removeWorkspaceLinks(path: string): number {
  const st = lstatSync(path);
  if (st.isSymbolicLink()) { rmSync(path, { recursive: true, force: true }); return 1; }
  if (!st.isDirectory()) return 0;
  return readdirSync(path).reduce((count, name) => count + removeWorkspaceLinks(join(path, name)), 0);
}

const CONVERSATION_NAME = /^[A-Za-z0-9._-]{1,64}$/;

interface RunnerResult { exitCode: number | null; signal?: string | null; killedBy: 'cancel' | 'timeout' | null; endedAt: number; spawnError?: string; endedAfterDone?: boolean; stderrDetail?: string }
interface JobFile { command: string; args: string[]; cwd: string; stdin: 'prompt' | 'none'; timeoutS: number | null; jobhost: string | null; env: Record<string, string>;
  files: NonNullable<LaunchPlan['files']>; promptArgs: number[]; redact: boolean; replayInputs?: string[]; inputFiles?: string[]; scope?: string | null; scopeEnv?: Record<string, string>; doneMarker?: string; smokeVersion?: number }

/** What systemd-run and systemctl need to reach the user's systemd. A job's own environment leaves these out, so the runner is handed them. */
export const SCOPE_ENV = ['XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS'] as const;

function readJobFile(path: string): JobFile | null {
  const file = readJson<JobFile>(path);
  if (!file) return null;
  return { ...file, files: file.files ?? [], promptArgs: file.promptArgs ?? [], env: file.env ?? {}, redact: file.redact ?? false, timeoutS: file.timeoutS ?? null, jobhost: file.jobhost ?? null };
}

const MAX_ATTACHMENTS = 16;
/** A Grok job that ends its turn without its expected file is resumed in the same session, at most this many times, under a conversation with this name prefix. */
const MAX_RESUMES = 2;
const RESUME_PREFIX = 'resume-';
const RESUMABLE = new Set(['grok-exec']);
/** A route's size cap for one kind of attachment, in megabytes. */
const optMb = (route: RouteConfig, key: string, fallback: number): number => optNum(route.options, key) ?? fallback;

/** A surplus window with fewer hours than this left, budget unspent and an empty backlog raises a tray notice. */
const SURPLUS_ENDING_HOURS = 12;

export class Supervisor {
  private readonly proseQueue: ProseQueue;
  private readonly backlog: PremiumBacklog;
  private adopted = new Set<string>();
  private outputSeen = new Set<string>();
  private readonly activityCache = new Map<string, { at: number; lastActivityAt: number; activityLine: string; heartbeatAt: number }>();
  /** The request and the routes already used for each job this process launched. A restart drops the map, and then that job is not retried. */
  private readonly submitted = new Map<string, SubmitChain>();
  private readonly codingShutdown = new AbortController();
  private readonly codingRuns = new Map<string, string | null>();
  private readonly networkPending = new Set<string>();
  private readonly codingTripwires = new Map<string, { size: number; alerted: boolean }>();
  private releasingBacklog = false;
  private lastBacklogEvaluation = 0;
  private readonly gateFallbackJobs = new Set<string>();
  private readonly limits: RouteLimits;
  private readonly now: () => number;
  private readonly runner: string;
  constructor(private d: SupervisorDeps) {
    this.now = d.now ?? Date.now;
    this.runner = d.runnerPath ?? scriptPath(import.meta.url, 'runner');
    this.backlog = new PremiumBacklog(d.home ?? augurHome(d.env), () => this.now());
    this.limits = new RouteLimits(d.home ?? augurHome(d.env), () => this.now());
    const unlinked = this.backlog.list('running').filter(item => !item.result?.jobId);
    const recovered = unlinked.flatMap(item => {
      const job = this.d.store.list({ limit: 10000 }).find(row => row.caller.label === `backlog:${item.id}`);
      const provider = job ? this.d.routes()?.[job.route]?.model.split('/')[0] : undefined;
      return job && provider ? [{ item, provider }] : [];
    });
    this.backlog.reconcile((id, itemId) => {
      const job = id ? this.d.store.get(id) : this.d.store.list({ limit: 10000 }).find(row => row.caller.label === `backlog:${itemId}`) ?? null;
      return job ? { id: job.id, state: job.state, provider: this.d.routes()?.[job.route]?.model.split('/')[0] } : null;
    });
    for (const { item, provider } of recovered) this.surplusSpend(provider, item.estimate ?? 1);
    mkdirSync(join(d.dir, 'jobs'), { recursive: true });
    this.proseQueue = new ProseQueue(d.home ?? augurHome(), this.now, (items, prompt, caller) => this.runProseGroup(items, prompt, caller), d.config.proseBatchSize, d.config.proseBatchHours);
    this.proseQueue.resetRunning();
  }

  proseAdd(raw: unknown, holdForApproval = false): ProseItem | { error: string } { return this.proseQueue.add(raw, holdForApproval); }
  proseList(status?: ProseStatus): ProseItem[] { return this.proseQueue.list(status); }
  proseStatus(): ReturnType<ProseQueue['status']> { return this.proseQueue.status(); }
  proseApprove(id: string): ProseItem | { error: string } { return this.proseQueue.approve(id); }
  proseRun(dryRun = false, automatic = false, caller?: { kind: 'cli' | 'service'; label: string; interactive?: boolean }): ReturnType<ProseQueue['run']> { return this.proseQueue.run(dryRun, automatic, caller); }

  private async runProseGroup(items: ProseItem[], prompt: string, caller: { kind: 'cli' | 'service'; label: string; interactive?: boolean }): Promise<{ text: string; modelId: string; cost: number | null; runId: string }> {
    const route = Object.entries(this.d.routes() ?? {}).find(([label]) => label === this.d.config.proseRoute);
    if (!route) throw new Error(`No route for ${this.d.config.proseRoute}; set proseRoute to an available route label.`);
    const tiers = ['public', 'internal', 'sensitive', 'regulated'];
    const tier = tiers[Math.max(...items.map(x => tiers.indexOf((x as ProseItem & { dataTier?: string }).dataTier ?? 'internal')))] as JobRequest['dataTier'];
    const cwd = this.proseScratch();
    try {
      const classifiedTier = this.d.decision ? (await classifyTask(this.d.decision, prompt)).dataTier : tier;
      const promoted = tiers[Math.max(tiers.indexOf(tier), tiers.indexOf(gradeTier(tier, prompt)), tiers.indexOf(classifiedTier))] as JobRequest['dataTier'];
      const submitted = this.submit({ route: route[0], activity: 'draft_prose', dataTier: promoted, tools: 'read', output: 'text_only', cwd, prompt: { text: prompt }, persistPrompt: false, failover: false, caller, ...(caller.kind === 'service' && this.d.config.proseAutoRun ? { named: true } : {}) });
      if ('rejected' in submitted) throw new Error(`${submitted.rejected.code}: ${submitted.rejected.reason} The owner can choose a route with a rule that permits ${promoted} data and read-only text output.`);
      const until = Date.now() + 900_000;
      while (Date.now() < until) {
        const result = this.result(submitted.id);
        if (result && isTerminal(result.job.state)) {
          if (result.job.state !== 'completed' || result.answer === null) throw new Error(result.job.reason ?? 'Prose run failed.');
          return { text: result.answer, modelId: result.job.served?.model ?? route[1].model, cost: result.job.usage?.costUsd ?? null, runId: submitted.id };
        }
        await new Promise(resolve => setTimeout(resolve, 1000));
      }
      throw new Error('Prose run timed out.');
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  }

  /** An empty working folder for one prose group. It sits outside the service data folder, because a job may not run inside it. */
  private proseScratch(): string { const p = join(tmpdir(), 'augur-prose-scratch'); mkdirSync(p, { recursive: true }); return mkdtempSync(join(p, 'group-')); }

  attributeJob(id: string, peer: PeerInfo): void {
    const job = this.d.store.get(id);
    if (!job?.ledger) return;
    void inferStamp(job.ledger.stamp, peer).then(result => {
      const current = this.d.store.get(id)?.ledger;
      if (current && !current.compacted) this.d.store.ledger.setLocalMetadata(id, { ...current, ...result });
    }).catch(() => {});
  }

  jobDir(id: string): string { return join(this.d.dir, 'jobs', id); }

  /** A job waiting on the owner's answer writes nothing and uses nothing, so its error log's time is moved up: neither the stall flag nor its inactivity limit counts the wait. */
  noteWaiting(id: string): void {
    if (this.d.store.get(id)?.state !== 'running') return;
    const at = new Date();
    try { utimesSync(join(this.jobDir(id), 'stderr.log'), at, at); } catch { /* no log yet */ }
  }

  noteAsk(id: string, detail: string): void {
    if (this.d.store.get(id)) this.d.store.event(id, 'permission_requested', detail, this.now());
  }

  /** Adapter ids this service can run. */
  private adapterFor(route: RouteConfig): Adapter | undefined {
    return this.d.adapters.get(route.adapter) ?? (route.share && route.adapter === openaiApi.id ? openaiApi : undefined);
  }

  knownAdapters(): readonly string[] { return [...this.d.adapters.keys()]; }

  // ------------------------------------------------------------------ submit

  /** Why a route cannot start a job right now, in the words a job would be refused with, or null when it can. */
  /** Why a route cannot run, or null. `name` is the route's name in routes.json; a route whose key is kept in the key store needs it to look the key up. */
  routeProblem(route: RouteConfig, name?: string, credentials = this.runtimeCredential(route, name)): string | null {
    if (route.model.startsWith('claude/') && route.adapter !== 'claude-exec') return 'Claude subscription routes require the claude-exec adapter. Set this route\'s adapter to claude-exec, or use a claude-api/* label with an Anthropic API key.';
    const adapter = this.adapterFor(route);
    if (!adapter) return `Adapter ${route.adapter} is not enabled.`;
    if (credentials === null) return "The paired credential source is missing or invalid. Check that both routes name each other in runtimePeer, share a policy model, and use the same provider, and that the direct official text route has keySource set to store.";
    const problem = adapter.validate(credentials ? this.withRuntimeModel(route, credentials) : route);
    if (problem) return problem;
    if (credentials) return hasStoredKey(credentials.keyName) ? null : "The paired API route has no stored key. Add the key to the official API route named in runtimePeer, then try again.";
    return this.keyProblem(route, name);
  }

  private runtimeCredential(route: RouteConfig, name: string | undefined) {
    return route.options?.keySource === 'runtime-peer' ? runtimeCredential(name, route, this.d.routes()) : undefined;
  }

  private withRuntimeModel(route: RouteConfig, credentials: RuntimeCredential): RouteConfig {
    return { ...route, options: { ...route.options, model: credentials.model } };
  }

  /** What the route takes, from its adapter and options. A route whose adapter is not enabled takes nothing. */
  routeCapabilities(route: RouteConfig): RouteCapabilities {
    const attachments = this.adapterFor(route)?.attachmentKinds?.(route) ?? [];
    const mode = optStr(route.options, 'mode');
    const embed = mode === 'embeddings', maxInput = optNum(route.options, 'maxInput');
    const dimensions = optNum(route.options, 'dimensions');
    return {
      attachments, vision: attachments.includes('image'), embed, transcribe: attachments.includes('audio'), ...(mode === 'moderation' ? { moderate: true } : {}),
      ...(attachments.includes('image') ? { maxImageMb: optMb(route, 'maxImageMb', 10) } : {}),
      ...(attachments.includes('audio') ? { maxAudioMb: optMb(route, 'maxAudioMb', 25) } : {}),
      ...(maxInput !== undefined ? { maxInput } : {}),
      ...(embed ? { embedding: { model: optStr(route.options, 'model') ?? route.model, ...(dimensions !== undefined ? { dimensions } : {}) } } : {}),
    };
  }

  private keyProblem(route: RouteConfig, name?: string): string | null {
    if (route.share || route.model.startsWith('claude/') || route.options?.keySource !== 'store' || !name) return null;
    return hasStoredKey(routeSecretName(name)) ? null : 'No key is stored for this route. Add it on the Routes page.';
  }

  /** Rejections that may pass, or that another route can get around. Only these send a job to a fallback route. */
  private static readonly FAILOVER = new Set(['budget_exhausted', 'model_paused', 'pace_denied', 'quota_denied', 'adapter_unavailable', 'prompt_too_large', 'attachment_rejected']);

  /** What a route has used in its budget window and whether a new job would be refused; null when the route has no budget. */
  budget(name: string, route: RouteConfig): BudgetStatus | null {
    if (!route.budget) return null;
    const jobs = this.d.store.since(name, this.now() - BUDGET_WINDOW_MS[route.budget.per]).filter(job => job.adapter !== CODING_ADAPTER), rates = this.d.rates?.() ?? {}, calibration = calibrateRoutes(this.d.store.list({ limit: 500 }))[name];
    return budgetStatus(name, route.budget, jobs.map(j => account(j, route.model, rates, calibration)));
  }

  code(input: Methods['code']['params']): SubmitResult {
    if (this.codingShutdown.signal.aborted) return reject('jobs_off', 'The service is stopping.');
    const off = this.d.jobsOff?.();
    if (off) return reject('jobs_off', off);
    if (!input || typeof input.prompt !== 'string' || !input.prompt.trim() || typeof input.cwd !== 'string' || !input.caller || !DATA_TIERS.includes(input.dataTier)) {
      return reject('bad_request', 'Give a coding request, working directory, caller, and data tier.');
    }
    const routes = this.d.routes() ?? {};
    if (input.routes !== undefined && (!input.routes || typeof input.routes !== 'object' || Array.isArray(input.routes))) return reject('bad_request', 'Give a route by coding stage.');
    for (const [stage, route] of Object.entries(input.routes ?? {})) {
      if (!Object.hasOwn(CODING_ROLES, stage) || typeof route !== 'string') return reject('bad_request', 'Give a route for plan, code, or review.');
      if (!Object.hasOwn(routes, route)) return reject('unknown_route', `Route ${route} is not in routes.json.`);
    }
    const stamp = input.stamp ?? input.caller.stamp ?? {};
    if (!validStamp(stamp)) return reject('bad_request', 'The job stamp is invalid.');
    const dataTier = gradeTier(input.dataTier, input.prompt), activity = CODING_ROLES.code.activity;
    let caller = { ...input.caller, intent: input.caller.intent ?? 'interactive', session: input.caller.session ?? stamp.sessionId ?? randomUUID() };
    const request: JobRequest = { route: CODING_ADAPTER, cwd: input.cwd, activity, dataTier, tools: 'write', output: 'patch_only', prompt: { text: input.prompt }, caller };
    const bad = this.validate(request);
    if (bad) return reject('bad_request', bad);
    if (realInside(this.d.dir, input.cwd)) return reject('bad_request', 'The coding working directory cannot contain the service data folder.');
    const store = this.d.store, parent = input.parent ? store.get(input.parent.jobId) : null;
    if (input.parent) {
      if (!parent || isTerminal(parent.state)) return reject('delegation_not_granted', 'The parent job is not running.');
      const problem = checkLineage({ ...request, parent: { jobId: parent.id, rootJobId: parent.rootJobId, depth: parent.depth } }, this.d.routes()?.[parent.route] ?? null,
        store.countDescendants(parent.rootJobId), { maxDepth: this.d.config.maxDepth, maxDescendants: this.d.config.maxDescendants });
      if (problem) return { rejected: problem };
      if (store.get(parent.rootJobId)?.caller.intent === 'automated') caller = { ...caller, intent: 'automated' };
    }
    const id = randomBytes(6).toString('hex'), workspace = join(this.jobDir(id), 'workspace'), createdAt = this.now();
    store.insert({ id, route: CODING_ADAPTER, adapter: CODING_ADAPTER, activity, dataTier, tools: 'write', output: 'patch_only', cwd: input.cwd,
      createdAt, rootJobId: parent?.rootJobId ?? id, parentJobId: parent?.id ?? null, depth: parent ? parent.depth + 1 : 0, caller, named: false,
      expectFile: null, timeoutS: null, harnessVersion: null, workspace });
    this.stampJob(id, { ...stamp, name: stamp.name || 'Coding workflow' }, null);
    store.transition(id, 'running', { startedAt: createdAt }, createdAt);
    this.codingRuns.set(id, null);
    void Promise.resolve().then(async () => {
      if (this.codingShutdown.signal.aborted) return;
      const record = store.get(id)!;
      const patch = join(this.jobDir(id), 'changes.patch');
      let files = 0;
      try {
        if (record.state !== 'running') return;
        const problem = this.prepareWorkspace(record, workspace);
        if (problem) throw new Error(problem);
        const report = await runCoding(input.prompt, (role, prompt, coder) => this.codingStep(record, stamp, role, prompt, coder, input.routes?.[role]), () => {
          const changed = this.workspacePatch(record, patch);
          if (changed === null) throw new Error('Augur could not read the coding workspace diff.');
          files = changed;
          return files ? readFileSync(patch, 'utf8') : '';
        });
        const answer = JSON.stringify(report);
        writeFileSync(join(this.jobDir(id), 'answer.txt'), answer);
        store.setChars(id, { answer: answer.length });
        if (report.verdict === 'fail') {
          store.transition(id, 'failed', { reason: 'Coding review failed after two fix rounds.' }, this.now());
          if (this.d.config.ledgerAlerts.failed) store.ledger.alertLocal(id, 'job.failed', 'Coding review failed after two fix rounds.');
        } else {
          if (files) store.setPatch(id, patch, files);
          store.transition(id, 'completed', {}, this.now());
        }
      } catch (e) {
        if (!this.codingShutdown.signal.aborted && store.get(id)?.state !== 'cancel_requested') store.transition(id, 'failed', { reason: failureLine((e as Error).message) }, this.now());
      } finally {
        this.codingRuns.delete(id);
        if (!this.codingShutdown.signal.aborted) {
          this.codingUsage(record);
          if (store.get(id)?.state === 'cancel_requested') store.transition(id, 'cancelled', { reason: 'Coding workflow cancelled.' }, this.now());
        }
      }
    });
    return { id, warnings: [] };
  }

  private async codingStep(parent: JobRecord, stamp: NonNullable<JobRequest['stamp']>, role: CodingRole, prompt: string, coder?: CodingStep['coder'], requested?: string): Promise<{ answer: string; route: string; model: string }> {
    const routes = this.d.routes() ?? {}, policy = this.d.policy(), store = this.d.store;
    if (!policy) throw new Error('Coding requires policy.json.');
    const step: CodingStep = { parentId: parent.id, role, ...(role === 'review' && coder ? { coder } : {}) };
    const roleName = `coding-${role}`, activity = CODING_ROLES[role].activity;
    const options: Array<[string, RouteConfig]> = [], problems: string[] = [];
    for (const [name, route] of Object.entries(routes)) {
      if (requested && name !== requested) continue;
      const problem = codingRouteProblem(policy, step, parent.dataTier, name, route, !!requested);
      if (requested && problem) throw new Error(problem);
      if (!problem && (requested || (!this.routeProblem(route, name) && !this.limits.held(name) && !this.budget(name, route)?.exhausted))) options.push([name, route]);
      else if (problem && (route.adapter === 'anthropic-api' || route.model.startsWith('claude-api/')) && !problem.includes('outside')) problems.push(problem);
    }
    const scopedPolicy = (candidates: string[]): PolicyFile => ({ ...policy, roles: { ...policy.roles, [roleName]: { activity, candidates, callerChooses: false } } });
    const params: PickParams = { role: roleName, activity, dataTier: parent.dataTier, caller: parent.caller.intent, session: parent.caller.session };
    const candidates = options.map(([, route]) => route.model), direct = candidates.filter(label => !label.startsWith('copilot/'));
    const sameCoder = role === 'code' ? options.find(([name, route]) => name === coder?.route && route.model === coder.model) : undefined;
    const scope = { policy: scopedPolicy(candidates), preferred: direct, ...(sameCoder ? { repeat: sameCoder[1].model } : {}) };
    const picked = requested ? null : await this.pick(params, scope);
    this.codingShutdown.signal.throwIfAborted();
    if (store.get(parent.id)?.state !== 'running') throw new Error('Coding workflow cancelled.');
    if (picked && ('error' in picked || !picked.pick)) {
      const why = problems[0] ?? ('error' in picked ? picked.error : `No coding ${role} route is permitted for ${parent.dataTier} data.`);
      throw new Error(why);
    }
    if (picked?.proposal?.pending) throw new Error(`The coding ${role} pick ${picked.pickId ?? ''} requires an owner's answer.`);
    const ranking = picked?.ranking.filter(r => r.model !== picked.pick).map(r => r.model) ?? [];
    const ordered = picked ? [picked.pick, ...ranking.filter(label => !label.startsWith('copilot/')), ...ranking.filter(label => label.startsWith('copilot/'))]
      : options.map(([, route]) => route.model);
    if (sameCoder) options.unshift(...options.splice(options.indexOf(sameCoder), 1));
    let started: SubmitResult | undefined;
    for (const label of ordered) {
      for (const [route] of options.filter(([, config]) => config.model === label)) {
        const req: JobRequest = { route, activity, dataTier: parent.dataTier, tools: role === 'code' ? 'write' : 'read', output: role === 'code' ? 'patch_only' : 'text_only',
          cwd: parent.workspace!, prompt: { text: prompt }, caller: parent.caller, persistPrompt: false,
          stamp: { ...stamp, name: role === 'plan' ? 'Coding plan' : role === 'code' ? 'Coding implementation' : 'Coding review' },
          ...(role === 'review' ? { schema: REVIEW_SCHEMA } : {}) };
        const job = requested ? { ...req, failover: false } : req;
        started = this.submitTo(job, { req: job, hops: [route], coding: step, requestedRoute: !!requested });
        if ('id' in started) break;
      }
      if (started && 'id' in started) break;
    }
    if (!started || 'rejected' in started) throw new Error(started?.rejected.reason ?? `No coding ${role} route can start.`);
    let id = started.id;
    for (;;) {
      this.codingRuns.set(parent.id, id);
      const job = store.get(id)!;
      if (store.get(parent.id)?.state === 'cancel_requested' && !isTerminal(job.state) && job.state !== 'cancel_requested') this.cancel(id);
      if (job.retriedAs && isTerminal(job.state)) { id = job.retriedAs; continue; }
      if (isTerminal(job.state) && (!this.networkPending.has(id) || store.get(parent.id)?.state !== 'running')) {
        this.codingUsage(parent);
        if (store.get(parent.id)?.state !== 'running') throw new Error('Coding workflow cancelled.');
        if (job.state !== 'completed') throw new Error(`Coding ${role} job ${id} ended as ${job.state}.`);
        const answer = readFileSync(join(this.jobDir(id), 'answer.txt'), 'utf8');
        if (role === 'code' && job.patch && !this.apply(id)?.ok) throw new Error(`The patch from coding job ${id} could not be applied to the workflow folder.`);
        return { answer, route: job.route, model: job.ledger?.model ?? job.route };
      }
      await sleep(100, undefined, { signal: this.codingShutdown.signal });
    }
  }

  stopCoding(): void { this.codingShutdown.abort(); }

  private codingUsage(parent: JobRecord): void {
    const jobs = this.d.store.list({ root: parent.rootJobId, limit: 2147483647 }).filter(row => row.parentJobId === parent.id);
    const usage = jobs.flatMap(job => job.usage ? [job.usage] : []);
    if (!usage.length) return;
    const total = (key: 'inputTokens' | 'outputTokens' | 'cachedReadTokens' | 'cachedWriteTokens' | 'costUsd') => usage.reduce((sum, row) => sum + (row[key] ?? 0), 0);
    this.d.store.setUsage(parent.id, { inputTokens: total('inputTokens'), outputTokens: total('outputTokens'), cachedReadTokens: total('cachedReadTokens'),
      cachedWriteTokens: total('cachedWriteTokens'), source: 'reported',
      ...(usage.length === jobs.length && usage.every(row => row.costUsd !== undefined) ? { costUsd: total('costUsd'), currency: 'USD' } : {}) });
  }

  /**
   * Submits to the route named. When that route cannot take the job for a reason that may pass, each fallback route is tried in order, and every one is
   * checked against every rule as if it had been asked for, so a fallback never gets around a data tier, a pick or a pause. `failover: false` keeps the job put.
   */
  submit(input: JobRequest, routeOverride?: RouteConfig, replayOf: string | null = null, smokeVersion?: number, requestedRoute = false): SubmitResult {
    const stamp = input?.stamp ?? input?.caller?.stamp ?? {};
    if (!validStamp(stamp)) return reject('bad_request', 'The job stamp is invalid.');
    const off = this.d.jobsOff?.() ?? null;
    if (off) return reject('jobs_off', off);
    if (!routeOverride && !replayOf && smokeVersion === undefined) {
      const request = this.runtimeRequest(input);
      if ('rejected' in request) return request;
      input = request;
    }
    const route = routeOverride ?? (input?.caller?.codexTurn !== undefined ? this.d.routes()?.[input.route] : undefined);
    if ((requestedRoute && input.failover !== true) || (route && this.codexNamed(input, route.model))) input = { ...input, failover: false };
    const chain = requestedRoute ? { req: input, hops: [input.route], requestedRoute } : undefined;
    const first = this.submitTo(input, chain, routeOverride, replayOf, smokeVersion);
    // A named conversation stays on the route it was opened on, including when that route refuses the job.
    if (!('rejected' in first) || input.failover === false || input.conversation || !Supervisor.FAILOVER.has(first.rejected.code)) return first;
    for (const next of this.d.routes()?.[input.route]?.fallback ?? []) {
      if (next === input.route) continue;
      const r = this.submitTo({ ...input, route: next }, undefined, undefined, replayOf);
      if ('rejected' in r) continue;
      const note = `${input.route} could not take the job (${first.rejected.reason}), so ${next} did.`;
      this.d.store.event(r.id, 'failover', `${input.route} to ${next}: ${first.rejected.code}`, this.now());
      return { ...r, warnings: [note, ...r.warnings] };
    }
    return first;
  }

  submitDurable(requestId: string, input: JobRequest): SubmitResult {
    const { caller, stamp, ...body } = input;
    const request = { ...body, failover: false };
    const fingerprint = createHash('sha256').update(JSON.stringify(request, (_key, value: unknown) => (
      value && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
        : value
    ))).digest('hex');
    const existing = this.d.store.submission(requestId);
    if (existing) {
      if (existing.fingerprint !== fingerprint) return reject('bad_request', DURABLE_TEXT.conflict);
      return { id: existing.id, warnings: this.d.store.get(existing.id)?.warnings ?? [] };
    }
    if (!validStamp(stamp ?? caller?.stamp ?? {})) return reject('bad_request', 'The job stamp is invalid.');
    const off = this.d.jobsOff?.();
    if (off) return reject('jobs_off', off);
    const resolved = this.runtimeRequest({ ...request, caller, stamp });
    if ('rejected' in resolved) return resolved;
    return this.submitTo(resolved, { req: resolved, hops: [resolved.route], requestedRoute: true, durable: true }, undefined, null, undefined, { requestId, fingerprint });
  }

  runtimes(name: string, routes = this.d.routes() ?? {}) {
    return routeRuntimes(name, routes, route => this.adapterFor(route)?.transport);
  }

  private runtimeRequest(input: JobRequest): JobRequest | { rejected: Rejection } {
    if (!input || typeof input.route !== 'string') return input;
    if (input.runtime !== undefined && !JOB_RUNTIMES.includes(input.runtime)) {
      return reject('bad_request', 'Choose harnessed or bare for the job runtime.');
    }
    const choices = this.runtimes(input.route);
    if (!input.runtime && !(choices.harnessed && choices.bare)) return input;
    const runtime = input.runtime ?? 'harnessed';
    const route = choices[runtime];
    if (!route) return reject('bad_request', `Route ${input.route} has no ${runtime} runtime.`);
    return { ...input, route, runtime, failover: false };
  }

  async smoke({ route, caller, parent }: Methods['smoke']['params'], peer: PeerInfo = {}): Promise<SmokeResult> {
    const routes = this.d.routes(), config = routes && Object.hasOwn(routes, route) ? routes[route] : undefined;
    const cwd = mkdtempSync(join(tmpdir(), 'augur-smoke-'));
    const request: JobRequest = {
      route, caller, parent, cwd, stamp: { ...caller.stamp, summary: 'Route smoke eval' },
      activity: 'write_code', dataTier: 'public', tools: 'write',
      output: config && this.adapterFor(config)?.isolation ? 'patch_only' : 'write_files',
      prompt: { text: SMOKE_EVAL_PROMPT }, timeoutS: SMOKE_EVAL_TIMEOUT_S,
      failover: false, persistPrompt: false, noCharter: true,
    };
    let submitted: SubmitResult | undefined;
    try {
      writeFileSync(join(cwd, SMOKE_FILE), '');
      submitted = this.submit(request, undefined, null, SMOKE_EVAL_VERSION, true);
    } finally {
      if (!submitted || 'rejected' in submitted) rmSync(cwd, { recursive: true, force: true });
    }
    const { store } = this.d;
    if ('rejected' in submitted) {
      const result: SmokeResult = {
        route, model: config?.model ?? null, jobId: null, version: SMOKE_EVAL_VERSION, status: 'not-runnable',
        failureReason: failureLine(submitted.rejected.reason), toolCalls: [], outputTokens: null, wallTimeMs: 0, overhead: smokeOverhead(0, null),
      };
      store.ledger.recordSmoke(result);
      return result;
    }
    this.attributeJob(submitted.id, peer);
    const deadline = performance.now() + SMOKE_EVAL_TIMEOUT_S * 1000;
    let canceled = false;
    for (;;) {
      const result = store.ledger.smokeResult(submitted.id);
      if (result) return result;
      const job = store.get(submitted.id);
      if (!job) throw new Error('The smoke job disappeared before its result was recorded.');
      if (isTerminal(job.state)) return this.finishSmoke(job, SMOKE_EVAL_VERSION);
      if (!canceled && performance.now() >= deadline) {
        canceled = true;
        this.cancel(submitted.id);
      }
      await sleep(250, undefined, { ref: false });
    }
  }

  replay(job: string, route: string, caller: JobRequest['caller'], parent?: JobRequest['parent'], requestedRoute = false): SubmitResult {
    if (typeof job !== 'string' || !job || typeof route !== 'string' || !route || !caller || typeof caller !== 'object') return reject('bad_request', REPLAY_TEXT.badReplay);
    const original = this.d.store.get(job);
    if (!original) return reject('unknown_job', REPLAY_TEXT.unknownJob);
    if (!isTerminal(original.state)) return reject('job_not_finished', REPLAY_TEXT.notFinished);
    let prompt: string;
    try { prompt = readFileSync(join(this.jobDir(job), 'prompt.txt'), 'utf8'); } catch { return reject('no_saved_prompt', REPLAY_TEXT.noSavedPrompt); }
    const file = readJobFile(join(this.jobDir(job), 'job.json'));
    const inputs = file ? [...(file.replayInputs ?? []), ...file.files.map(f => f.name === 'output-schema.json' ? REPLAY_TEXT.schema : REPLAY_TEXT.inputFile(f.name))] : [REPLAY_TEXT.missingInputs];
    // Older saved jobs recorded attachments in the launch arguments only.
    const attachedAt = file?.args.indexOf('--attachments-json') ?? -1;
    if (file?.replayInputs === undefined && attachedAt >= 0) {
      try { for (const a of JSON.parse(file!.args[attachedAt + 1]!) as Array<{ path: string }>) inputs.push(REPLAY_TEXT.inputFile(basename(a.path))); }
      catch { inputs.push(REPLAY_TEXT.missingInputs); }
    }
    if (inputs.length) return reject('inputs_not_replayable', REPLAY_TEXT.inputs([...new Set(inputs)]));
    const internal = this.d.store.internal(job);
    return this.submit({ route, activity: original.activity, dataTier: original.dataTier, tools: original.tools, output: original.output, cwd: original.cwd,
      prompt: { text: prompt }, persistPrompt: true, caller, ...(parent ? { parent } : {}),
      ...(internal?.timeoutS != null ? { timeoutS: internal.timeoutS } : {}), ...(internal?.expectFile != null ? { expectFile: internal.expectFile } : {}),
    }, undefined, job, undefined, requestedRoute);
  }

  private submitTo(input: JobRequest, chain?: SubmitChain, routeOverride?: RouteConfig, replayOf: string | null = null, smokeVersion?: number, submission?: Submission): SubmitResult {
    let req = input;
    const coding = chain?.coding, codingParent = coding ? this.d.store.get(coding.parentId) : null;
    if (coding && (codingParent?.state !== 'running' || req.cwd !== codingParent.workspace)) return reject('bad_request', 'The coding workflow is no longer running.');
    const bad = this.validate(req, !!coding);
    if (bad) return reject('bad_request', bad);
    req = { ...req, persistPrompt: req.persistPrompt ?? this.d.config.persistPrompts };
    const routes = this.d.routes();
    const route = req.route === input.route && routeOverride ? routeOverride : routes && Object.hasOwn(routes, req.route) ? routes[req.route] : undefined;
    if (!route) return reject('unknown_route', `Route ${req.route} is not in routes.json.`);
    const policy = this.d.policy();
    const requestedRoute = chain?.requestedRoute === true;
    const codexNamed = !requestedRoute && this.codexNamed(req, route.model);
    if (codexNamed || (requestedRoute && req.failover !== true)) req = { ...req, failover: false };
    if (coding) {
      const problem = policy ? codingRouteProblem(policy, coding, req.dataTier, req.route, route, requestedRoute) : 'Coding requires policy.json.';
      if (problem) return reject('bad_request', problem);
      const off = this.d.jobsOff?.();
      if (off) return reject('jobs_off', off);
      if (!requestedRoute && this.limits.held(req.route)) return reject('quota_denied', `Route ${req.route} is held for a provider limit.`);
    }
    // A route that hit a usage limit stays held for a day, so the job goes straight to its fallback instead of failing there first.
    const heldRoute = this.limits.held(req.route);
    if (heldRoute && !routeOverride && !req.conversation && req.failover !== false && route.fallback?.length) {
      const hops = chain?.hops ?? [req.route];
      if (hops.length < MAX_HOPS) {
        for (const next of route.fallback) {
          if (hops.includes(next) || this.limits.held(next)) continue;
          const moved = this.submitTo({ ...req, route: next }, { req: chain?.req ?? input, hops: [...hops, next] });
          if ('rejected' in moved) continue;
          this.d.store.event(moved.id, 'failover', `${req.route} to ${next}: held for a usage limit until ${new Date(heldRoute.until).toISOString()}`, this.now());
          return moved;
        }
      }
    }
    const adapter = this.adapterFor(route);
    if (!adapter) return reject('adapter_unavailable', `Adapter ${route.adapter} is not enabled.`);
    const credentials = this.runtimeCredential(route, req.route);
    const invalid = this.routeProblem(route, req.route, credentials);
    if (invalid) return reject('adapter_unavailable', `Route ${req.route}: ${invalid}`);
    const conv = this.conversationPlan(req, adapter);
    if ('rejected' in conv) return conv;

    let root = codingParent?.rootJobId ?? null, parentId = codingParent?.id ?? null, depth = codingParent ? codingParent.depth + 1 : 0;
    if (codingParent?.parentJobId && (depth > this.d.config.maxDepth || this.d.store.countDescendants(codingParent.rootJobId) >= this.d.config.maxDescendants)) {
      return reject('delegation_not_granted', 'The coding step exceeds the delegated job tree limits.');
    }
    if (req.parent) {
      const parent = this.d.store.get(req.parent.jobId);
      if (!parent || isTerminal(parent.state)) return reject('delegation_not_granted', 'The parent job is not running.');
      root = parent.rootJobId; parentId = parent.id; depth = parent.depth + 1;
      if (this.d.store.get(root)?.caller.intent === 'automated') req = { ...req, caller: { ...req.caller, intent: 'automated' } };
      const lineage = checkLineage({ ...req, parent: { jobId: parent.id, rootJobId: parent.rootJobId, depth: parent.depth } }, routes?.[parent.route] ?? null,
        this.d.store.countDescendants(parent.rootJobId), { maxDepth: this.d.config.maxDepth, maxDescendants: this.d.config.maxDescendants });
      if (lineage) return { rejected: lineage };
    }

    const usage = this.d.usage();
    const premium = !!policy && resolveBalance(policy.balance).gate.premium.includes(route.model);
    const session = req.caller.session;
    const legacySession = req.caller.codexTurn === undefined && typeof session === 'string' && !session.startsWith(CODEX_PROMPT_PREFIX) ? session : undefined;
    const promptNamed = codexNamed || !!(!requestedRoute && premium && req.caller.intent === 'automated' && req.released !== true && legacySession &&
      checkNamed(route.model, legacySession, false, this.d.store.recentPrompts(legacySession, NAMED_PROMPT_WINDOW), this.now()).ok);
    if (promptNamed) req = { ...req, named: true, ...(premium ? { released: true } : {}) };
    if (!requestedRoute && policy && req.caller.intent === 'automated' && req.released !== true && resolveBalance(policy.balance).gate.premium.includes(route.model)) {
      const ranked = rank(policy, usage, { activity: req.activity, dataTier: req.dataTier, caller: 'automated', gateState: this.gateRead() }, new Date(this.now()));
      const cost = (label: string) => ({ free: 0, very_cheap: 1, cheap: 2, moderate: 3, high: 4, very_high: 5 }[Object.values(policy.providers).find(p => p.models[label])?.models[label]?.cost ?? 'moderate'] ?? 3);
      const fallback = ranked.ranking.map(r => r.model).sort((a, b) => cost(a) - cost(b))[0];
      const fallbackRoute = fallback ? Object.entries(routes ?? {}).find(([, x]) => x.model === fallback)?.[0] : null;
      return reject('ask_first', `Premium models are not used for automated tasks. Use ${fallbackRoute ?? 'no permitted route'} for ${req.activity} on ${req.dataTier} data.`);
    }
    const named = requestedRoute ? { value: true, note: null, via: 'route request' }
      : promptNamed ? { value: true, note: null, via: 'prompt' } : this.confirmNamed(req, route.model);
    if ('rejected' in named) return named;
    if (named.note) req = { ...req, named: named.value };
    if (policy && !requestedRoute) {
      const gate = resolveBalance(policy.balance).gate, provider = route.model.split('/')[0] as string;
      const live = rank(policy, usage, { activity: req.activity, dataTier: req.dataTier, caller: req.caller.intent, gateState: this.gateRead(), surplusState: this.surplusRead() }, new Date(this.now()));
      const window = live.surplus[provider];
      req = { ...req, premiumGateLift: req.caller.intent === 'interactive' && gate.paceLift.includes(route.model) && (live.gateState[provider] === true || !!window?.open && !window.spent && !window.stale) };
    }
    const readSandbox = !!coding && req.tools === 'read' && adapter.id === 'codex-exec';
    const capabilities = coding ? { ...adapter.capabilities, isolatesWorkspace: true, ...(readSandbox ? { enforcesReadOnly: true } : {}) } : adapter.capabilities;
    const decision = evaluate(req, { policy, usage, route, capabilities, now: new Date(this.now()) }, { ownerChoice: codexNamed, requestedRoute });
    if (!decision.allow) { this.d.store.event(null, 'policy_evaluated', `rejected ${decision.rejection.code}: ${req.route}`, this.now()); return { rejected: named.note && decision.rejection.code === 'ask_first' ? { ...decision.rejection, reason: `${decision.rejection.reason} ${named.note}` } : decision.rejection }; }
    const spent = this.budget(req.route, route);
    if (spent?.exhausted) { this.d.store.event(null, 'policy_evaluated', `rejected budget_exhausted: ${req.route}`, this.now()); return reject('budget_exhausted', spent.exhausted); }
    const warnings = [...decision.warnings];
    if (spent?.usdUnchecked) warnings.push(`${req.route} has a dollar budget, but no job in its window has a known cost, so only its job count is checked. Set a rate for ${route.model} in rates.json.`);
    if (named.note) warnings.push(named.note);
    if (!requestedRoute && req.named) this.d.store.event(null, 'named_claim', `${route.model} ${named.via}`, this.now());
    if (!requestedRoute && this.d.config.requirePick && !req.allow?.includes('unpicked')) {
      const check = checkPick(route.model, !!req.named, req.caller.session ?? null, this.d.store.picksSince(this.now() - PICK_WINDOW_MIN * 60000), this.now());
      if (!check.ok) { this.d.store.event(null, 'policy_evaluated', `rejected not_picked: ${req.route}`, this.now()); return reject('not_picked', check.reason); }
      if (check.note) warnings.push(check.note);
    }

    if (process.platform === 'win32' && !(this.d.config.jobhostPath && existsSync(this.d.config.jobhostPath))) {
      return reject('adapter_unavailable', 'The Windows job host (jobhost.exe) was not found, so jobs cannot be contained. Build it with pnpm --filter @augur/augurd build:jobhost.');
    }
    let prompt: string;
    try { prompt = req.prompt.text ?? readFileSync(realOf(req.prompt.file as string) ?? (req.prompt.file as string), 'utf8'); } catch { return reject('bad_request', 'The prompt file could not be read.'); }
    // A route can name the largest prompt it takes. A bigger job is refused here and, when the route has a fallback, goes on to it: a prompt is never cut to fit.
    const attached = this.attachments(req, route, adapter);
    if ('rejected' in attached) { this.d.store.event(null, 'policy_evaluated', `rejected ${attached.rejected.code}: ${req.route}`, this.now()); return attached; }
    const maxInput = route.options?.maxInput, size = prompt.length + attached.items.filter(a => a.kind === 'text').reduce((n, a) => n + a.bytes, 0);
    if (typeof maxInput === 'number' && size > maxInput) {
      this.d.store.event(null, 'policy_evaluated', `rejected prompt_too_large: ${req.route}`, this.now());
      return reject('prompt_too_large', `The prompt${attached.items.length ? ' and its text files are' : ' is'} ${size} characters and route ${req.route} takes at most ${maxInput}.`);
    }
    const id = randomBytes(6).toString('hex'), dir = this.jobDir(id);
    const workspace = adapter.isolation ? join(adapter.isolation.root(route), 'jobs', id) : coding ? join(dir, 'workspace') : null;
    if (workspace) {
      try { checkWorkspace(req.cwd); }
      catch (e) { return reject('bad_request', (e as Error).message); }
    }
    // The charter is prefixed before the adapter plans, so every transport receives it. The stored prompt length stays the caller's text.
    const ambient = route.model.startsWith('claude/') ? 'keep' : resolveAmbient(route.options?.ambient, this.d.config.runner.ambient);
    // A resumed conversation already carries the charter from its first turn.
    const skipCharter = !!route.share || req.noCharter === true || adapter.charterEngine === null || conv.resume?.fresh === false;
    // The activity's toolkit adds its pack to the charter and its MCP servers to a harness that can carry them for one job.
    const toolkits = smokeVersion === undefined ? loadToolkits(this.d.home ?? augurHome(this.d.env)) : null, kit = toolkits?.kits[req.activity];
    for (const note of toolkits?.notes ?? []) warnings.push(note);
    if (kit && Object.keys(kit.mcp).length && !adapter.toolkit) warnings.push(`Route ${req.route} cannot carry the tools for ${req.activity}, so the job runs without them.`);
    const charter = skipCharter ? null : buildCharter({
      dir: resolveCharterDir(this.d.config.runner.charterDir, this.d.home ?? augurHome(this.d.env)),
      engine: adapter.charterEngine, tools: req.tools, cwd: req.cwd, packs: [...(req.packs ?? []), ...(kit?.pack ? [kit.pack] : [])],
    });
    // A job that can act here is told how to ask the owner. A Grok Bot routine runs elsewhere and has its own approval step.
    const asks = this.d.config.askCommand.length > 0 && (req.tools === 'write' || req.tools === 'full') && adapter.id !== 'grokbot-webhook' && !route.share && smokeVersion === undefined && req.dataTier !== 'regulated';
    const sent = schemaPrompt((charter?.text ? charter.text + prompt : prompt) + (asks ? `\n\n${ASK_TEXT.jobNote}` : ''), req.schema, adapter.id);
    const inputFiles = req.persistPrompt ? attached.items.map((a, i) => `input-${i}-${basename(a.path)}`) : [];
    const attachments = attached.items.map((a, i) => inputFiles[i] ? { ...a, path: join(dir, inputFiles[i]!), sourcePath: a.path } : a);
    let plan: LaunchPlan;
    const { browserSchedule, ...adapterRequest } = req;
    const launchRequest = coding && workspace ? { ...adapterRequest, cwd: workspace } : adapterRequest;
    const runtimeRoute = credentials ? this.withRuntimeModel(route, credentials) : route;
    const launchRoute = readSandbox ? { ...runtimeRoute, options: { ...runtimeRoute.options, sandbox: 'read-only' } } : runtimeRoute;
    const browser = this.d.browser;
    const browserGrant = browser && this.d.browserPipe && !route.share && smokeVersion === undefined && adapter.toolkit === 'inject' &&
      route.options?.browserBridge === true && route.options?.chrome !== true && route.options?.allowWeb !== false &&
      req.tools !== 'none' && (req.dataTier === 'public' || req.dataTier === 'internal')
      ? join(dir, 'browser-grant') : null;
    const baseKit = !coding && kit && adapter.toolkit ? kit : undefined;
    const launchKit = browserGrant ? { ...baseKit, mcp: { ...baseKit?.mcp, augur_browser: {
      command: process.execPath, args: [scriptPath(import.meta.url, 'browser-mcp', '../../mcp/src/browser.ts'), id, browserGrant, this.d.browserPipe!, req.tools],
      [browserBridgeGrant]: true,
    } } } : baseKit;
    try { plan = adapter.plan(launchRequest, launchRoute, { jobDir: dir, prompt: sent, workspace, ambient: this.d.config.runner.ambient, ...(credentials ? { runtimeKeyName: credentials.keyName } : {}), ...(conv.resume ? { resume: conv.resume } : {}), ...(attachments.length ? { attachments } : {}), ...(launchKit ? { toolkit: launchKit } : {}) }); } catch (e) { return reject('bad_request', `Route ${req.route}: ${(e as Error).message}`); }
    if (req.schema && !plan.files?.some(f => f.name === 'output-schema.json')) plan.files = [...(plan.files ?? []), { name: 'output-schema.json', content: JSON.stringify(req.schema) }];
    if (process.platform === 'win32') {
      const len = plan.command.length + 1 + plan.args.reduce((n, a) => n + a.length + 3, 0);
      if (len > MAX_COMMAND_LINE) return reject('prompt_too_large', `The command for ${adapter.id} would be ${len} characters, over the Windows limit of about 32767. This harness takes its prompt as an argument.`);
    }
    mkdirSync(dir, { recursive: true });
    if (browserGrant && browser) writeFileSync(browserGrant, browser.grant(id), { mode: 0o600, flag: 'wx' });
    for (let i = 0; i < inputFiles.length; i++) cpSync(attached.items[i]!.path, join(dir, inputFiles[i]!));
    const file: JobFile = { command: plan.command, args: plan.args, cwd: plan.cwd, stdin: plan.stdin === null ? 'none' : 'prompt', timeoutS: req.timeoutS ?? null,
      jobhost: this.d.config.jobhostPath, env: asks ? { ...plan.env, AUGUR_ASK_JOB: id } : plan.env, files: plan.files ?? [], promptArgs: plan.promptArgs ?? [], redact: !req.persistPrompt, inputFiles,
      ...(plan.doneMarker ? { doneMarker: plan.doneMarker } : {}),
      ...(smokeVersion !== undefined ? { smokeVersion } : {}),
      replayInputs: attached.items.map(a => REPLAY_TEXT.inputFile(basename(a.path))),
      ...((this.d.scopes ?? systemdScopes)()
        ? { scope: `augur-job-${id}`, scopeEnv: Object.fromEntries(SCOPE_ENV.flatMap(k => process.env[k] ? [[k, process.env[k] as string]] : [])) }
        : { scope: null }) };
    writeFileSync(join(dir, 'job.json'), JSON.stringify(file));
    if (plan.stdin !== null) writeFileSync(join(dir, 'prompt.in'), plan.stdin);
    if (req.persistPrompt) writeFileSync(join(dir, 'prompt.txt'), prompt);
    const createdAt = this.now();
    this.d.store.insert({ id, route: req.route, adapter: adapter.id, activity: req.activity, dataTier: req.dataTier, tools: req.tools, output: req.output, cwd: req.cwd,
      createdAt, rootJobId: root ?? id, parentJobId: parentId, replayOf, depth, caller: req.caller, named: !!req.named, expectFile: req.expectFile ?? null,
      timeoutS: req.timeoutS ?? null, harnessVersion: null, workspace, conversation: req.conversation ?? null, turn: conv.turn ?? null, released: req.released === true, submission });
    if (browserGrant && !req.parent && req.caller.kind === 'cli' && req.caller.intent === 'automated' && browserSchedule) {
      browser?.bindSchedule(id, browserSchedule);
    }
    if (req.conversation && conv.resume) {
      if (!conv.existing) this.d.store.insertConversation({
        name: req.conversation, route: req.route, adapter: adapter.id, nativeId: conv.nativeId, cwd: req.cwd, tools: req.tools,
        turns: 0, createdAt, lastUsedAt: createdAt,
      });
      else if (conv.fresh) this.d.store.reopenConversation(req.conversation, { nativeId: conv.nativeId, tools: req.tools, cwd: req.cwd });
    }
    this.d.store.setWarnings(id, warnings);
    this.d.store.setLaunchMeta(id, { promptChars: prompt.length, ambient, ...(charter?.text ? { charter: charter.parts, charterChars: charter.text.length } : {}), ...(charter?.notes.length ? { charterNotes: charter.notes } : {}) });
    const s = this.d.store;
    s.event(id, 'requested', `${req.caller.kind}${req.caller.label ? ' ' + req.caller.label : ''}`, this.now());
    s.event(id, 'policy_evaluated', warnings.join(' | '), this.now());
    if (req.allow?.length) s.event(id, 'checks_overridden', req.allow.join(', '), this.now());
    this.d.store.event(id, 'queued', '', this.now());
    this.d.decisions?.linkJob(req.caller.session ?? null, route.model, id);
    const selectedByPick = !req.named && this.d.store.picksSince(this.now() - PICK_WINDOW_MIN * 60000).some(p => p.model === route.model && !p.named && p.session === (req.caller.session ?? null));
    if (policy && selectedByPick && resolveBalance(policy.balance).tiers[route.model] === 'light' && req.caller.intent !== 'automated') {
      const ranked = rank(policy, usage, { activity: req.activity, dataTier: req.dataTier, caller: req.caller.intent, gateState: this.gateRead(), ...(req.named ? { named: route.model } : {}) }, new Date(this.now()));
      if (ranked.blocked.some(b => resolveBalance(policy.balance).gate.premium.includes(b.model) && /ask[- ]first/.test(b.why))) this.gateFallbackJobs.add(id);
    }
    this.submitted.set(id, chain ? { ...chain, ...(requestedRoute ? { req } : {}) } : { req, hops: [req.route], durable: !!submission });
    const stamp = req.stamp ?? req.caller.stamp ?? {};
    const { summary, name } = this.stampJob(id, stamp, route.model);
    if (this.d.summarizer && !coding && (!summary || !name)) {
      const get = () => this.d.store.get(id)?.ledger;
      const patch = (meta: NonNullable<JobRecord['ledger']>) => this.d.store.ledger.setLocalMetadata(id, meta);
      if (!summary) void fillJobSummary(prompt, this.d.summarizer, get, patch);
      if (!name) void fillJobName(prompt, this.d.summarizer, get, patch);
    }
    this.tick();
    return { id, warnings };
  }

  private stampJob(id: string, stamp: NonNullable<JobRequest['stamp']>, model: string | null): { summary: string; name: string } {
    const { summary = '', name = '', ...fields } = stamp;
    this.d.store.ledger.setLocalMetadata(id, { stamp: fields,
      attribution: { session: fields.sessionId || fields.sessionTitle ? 'stamped' : 'unknown', origin: fields.origin || fields.originLabel ? 'stamped' : 'unknown', process: fields.pid || fields.parentPid ? 'stamped' : 'unknown', host: fields.host ? 'stamped' : 'unknown' },
      summary, summarySource: summary ? 'caller' : 'none', name, nameSource: name ? 'caller' : 'none', model, compacted: false });
    return { summary, name };
  }

  // ------------------------------------------------------------------ picks and pressure

  private proseOn: boolean | undefined;
  private gateRead(): Record<string, boolean> { return readJson<{ state?: Record<string, boolean> }>(join(this.d.dir, 'gate-state.json'))?.state ?? {}; }
  private surplusRead(): Record<string, { open: boolean; spent: number; openedAt?: number; resetsAt?: string; stale?: boolean }> { return readJson<{ surplus?: Record<string, { open: boolean; spent: number; openedAt?: number; resetsAt?: string; stale?: boolean }> }>(join(this.d.dir, 'gate-state.json'))?.surplus ?? {}; }
  private surplusSpend(provider: string, points: number): void {
    const path = join(this.d.dir, 'gate-state.json'), state = readJson<{ state?: Record<string, boolean>; at?: string; week?: number; openMs?: Record<string, number>; openedAt?: Record<string, number>; surplus?: Record<string, { open: boolean; spent: number; openedAt?: number; resetsAt?: string; stale?: boolean }> }>(path);
    const surplus = { ...(state?.surplus ?? {}) }, old = surplus[provider];
    if (!old?.open) return;
    surplus[provider] = { ...old, spent: old.spent + points };
    atomicWrite(path, JSON.stringify({ ...state, surplus }) + '\n');
  }
  private gateKeep(state: Record<string, boolean>, surplus?: Record<string, { open: boolean; hoursLeft: number | null; unused: number; budgetLeft: number; spent: boolean; resetsAt: string | null; stale: boolean }>): void {
    try {
      const path = join(this.d.dir, 'gate-state.json'), now = this.now(), week = Math.floor(now / (7 * 86400_000)), old = readJson<{ state?: Record<string, boolean>; at?: string; week?: number; openMs?: Record<string, number>; openedAt?: Record<string, number>; surplus?: Record<string, { open: boolean; spent: number; openedAt?: number; resetsAt?: string; stale?: boolean }> }>(path);
      const sameWeek = old?.week === week, openMs = sameWeek ? { ...(old?.openMs ?? {}) } : {}, openedAt = sameWeek ? { ...(old?.openedAt ?? {}) } : {}, spent = { ...(old?.surplus ?? {}) }, elapsed = old?.at ? Math.max(0, now - Date.parse(old.at)) : 0;
      for (const [provider, isOpen] of Object.entries(old?.state ?? {})) {
        if (isOpen && sameWeek) openMs[provider] = (openMs[provider] ?? 0) + elapsed;
        if (isOpen && !state[provider]) delete openedAt[provider];
      }
      for (const [provider, isOpen] of Object.entries(state)) if (isOpen && !old?.state?.[provider]) openedAt[provider] = now;
      for (const [provider, reading] of Object.entries(surplus ?? {})) {
        const was = spent[provider];
        const sameWindow = !!was && was.resetsAt === reading.resetsAt;
        spent[provider] = reading.open ? { open: true, spent: sameWindow ? was.spent : 0, openedAt: sameWindow ? was.openedAt : now, resetsAt: reading.resetsAt ?? undefined, stale: reading.stale } : { open: false, spent: was?.spent ?? 0, ...((reading.resetsAt ?? was?.resetsAt) ? { resetsAt: reading.resetsAt ?? was?.resetsAt } : {}), stale: reading.stale };
        if ((!reading.open || !sameWindow) && was?.open) appendGate(this.d.home ?? augurHome(this.d.env), { at: new Date(now).toISOString(), kind: 'surplus-close', label: '', provider, caller: 'service', gap: null, hoursLeft: reading.hoursLeft, unused: reading.unused, budgetLeft: 0 });
        if (reading.open && (!sameWindow || !was?.open)) appendGate(this.d.home ?? augurHome(this.d.env), { at: new Date(now).toISOString(), kind: 'surplus-open', label: '', provider, caller: 'service', gap: null, hoursLeft: reading.hoursLeft, unused: reading.unused, budgetLeft: reading.budgetLeft });
      }
      if (sameWeek && JSON.stringify(state) === JSON.stringify(old?.state ?? {}) && JSON.stringify(spent) === JSON.stringify(old?.surplus ?? {})) return;
      const body = JSON.stringify({ state, at: new Date(now).toISOString(), week, openMs, openedAt, surplus: spent }) + '\n';
      let same = false;
      try { same = readFileSync(path, 'utf8') === body; } catch { /* missing or held open for a moment: write it below */ }
      if (!same) { try { atomicWrite(path, body); } catch { writeFileSync(path, body); } }
    } catch { /* the next report tries again */ }
  }
  /** Whether the prose pace switch was on at the last pick, read from `prose-switch.json` the first time. It turns off at a lower lead than it turns on at, so the last answer has to outlive a restart. */
  private proseWas(): boolean {
    this.proseOn ??= readJson<{ on?: unknown }>(join(this.d.dir, 'prose-switch.json'))?.on === true;
    return this.proseOn;
  }
  /** Keeps the switch's new state when it changed. */
  private proseKeep(on: boolean): void {
    if (on === this.proseWas()) return;
    this.proseOn = on;
    try { writeFileSync(join(this.d.dir, 'prose-switch.json'), JSON.stringify({ on, at: new Date(this.now()).toISOString() }) + '\n'); } catch { /* the next pick tries again */ }
  }

  /** Ranks the models a task may use, records the pick, and names the routes that reach each model. */
  async pick(req: PickParams, scope?: { policy: PolicyFile; preferred: string[]; repeat?: string }): Promise<PickAnswer> {
    const policy = scope?.policy ?? this.d.policy();
    if (!policy) return { error: 'policy.json was not found. Augur writes it when a rule is saved.' };
    const role = req.role ? policy.roles?.[req.role] : undefined;
    if (req.role && !role) return { error: `Unknown role ${req.role}.` };
    const choice = typeof req.choice === 'string' ? resolveLabel(policy, req.choice) : null;
    if (req.choice !== undefined && (req.named || role?.callerChooses !== true || !choice || !role.candidates.includes(choice))) {
      return { error: 'Choose a candidate from a role that allows caller selection, or use a named pick.' };
    }
    const declared = { activity: !!req.activity, dataTier: !!req.dataTier }, descriptions: Record<string, string> = {};
    let activity = req.activity ?? role?.activity, dataTier = req.dataTier, classified: unknown, fitError: string | undefined, weight = req.depth;
    const fits = { ...(req.fits ?? {}) };
    const backend = this.d.decision;
    if (req.task && backend && (!activity || !dataTier)) {
      const c = await classifyTask(backend, req.task);
      activity ??= c.activity ?? undefined; dataTier ??= c.dataTier; classified = c.detail;
      weight ??= c.depth ?? undefined;
    } else if (req.task && backend && !weight) {
      const c = await classifyDepth(backend, req.task);
      weight = c.depth ?? undefined; classified = { depth: c.detail };
    }
    if (!activity) return { error: req.task ? 'The task could not be classified. Pass the activity, or configure a decision backend.' : 'Give an activity and data tier, or a task description.' };
    dataTier ??= 'sensitive';
    if (!ACTIVITIES.includes(activity) || !DATA_TIERS.includes(dataTier)) return { error: 'Unknown activity or data tier.' };
    const preview = req.preview === true || !!(role?.callerChooses && !req.named && !choice);
    const snippet = req.snippet === true ? { snippet: true as const } : {};
    const depth = weight ? { depth: weight } : {};
    const spent = this.spentPicks(req.session ?? null);
    if (req.task && backend) {
      const asked = rank(policy, this.d.usage(), { activity, dataTier, caller: req.caller ?? 'interactive', ...(req.role ? { role: req.role } : {}), gateState: this.gateRead(), proseSwitched: this.proseWas(), ...depth, ...snippet }, new Date(this.now())).ranking.map(r => r.model).filter(m => fits[m] === undefined);
      // Student-related text is scored only by a backend on this network, as classifyTask does; with none, fit stays neutral.
      const fitter = STUDENT_RE.test(req.task) ? (backend.local ?? (backend.primary.local ? backend.primary : undefined)) : backend.primary;
      if (asked.length && fitter) {
        const describe = (m: string) => { const e = Object.values(policy.providers).map(p => p.models[m]).find(Boolean); return `${e?.name ?? e?.id ?? m}. Permitted: ${Object.keys(e?.activities ?? {}).join(', ')}. ${e?.notes ?? ''}`.trim(); };
        for (const m of asked) descriptions[m] = describe(m);
        const got = await fitScores(fitter, req.task, asked.map(m => ({ model: m, description: descriptions[m] as string })));
        Object.assign(fits, got.fits); fitError = got.error;
      }
    }
    const rules = resolveBalance((policy as { balance?: unknown }).balance), answers = rules.training.enabled && this.d.decisions ? this.d.decisions.answers() : [];
    const key = trainingKey(activity, weight ?? rules.depth[activity] ?? 'everyday');
    // What a person chose before for this kind of work leans each fit a little, and never decides the pick alone.
    const shares = learnedShares(answers, key, rules.training.window, rules.training.min);
    if (Object.keys(shares).length) {
      const live = rank(policy, this.d.usage(), { activity, dataTier, caller: req.caller ?? 'interactive', ...(req.role ? { role: req.role } : {}), gateState: this.gateRead(), surplusState: this.surplusRead(), ...(req.named ? { named: req.named } : {}), ...depth, ...snippet, spent }, new Date(this.now())).ranking.map(r => r.model);
      for (const m of live) fits[m] = Math.min(1, Math.round((fits[m] ?? 0.5) * learnedTilt(shares[m] ?? 0) * 1000) / 1000);
    }
    const request = {
      activity, dataTier, caller: req.caller ?? 'interactive', ...(req.role ? { role: req.role } : {}), gateState: this.gateRead(), surplusState: this.surplusRead(), ...(req.named ? { named: req.named } : {}), ...depth, fits, proseSwitched: this.proseWas(), ...snippet,
      spent, ...(choice ? { choice } : {}), draw: !preview && req.best !== true, ...(req.best === true ? { best: true } : {}), ...(req.seed !== undefined ? { seed: req.seed } : {}),
    };
    const usage = this.d.usage(), now = new Date(this.now()), result = rank(policy, usage, request, now);
    if (role && req.role && scope) {
      const candidates = scope.repeat && result.ranking.some(row => row.model === scope.repeat) ? [scope.repeat] : scope.preferred;
      const preferred = candidates.filter(label => result.ranking.some(row => row.model === label));
      if (preferred.length) {
        const first = rank({ ...policy, roles: { ...policy.roles, [req.role]: { ...role, candidates: preferred } } }, usage, request, now);
        if (first.pick) Object.assign(result, { pick: first.pick, drawn: first.drawn, seed: first.seed, reason: first.reason });
      }
    }
    if (!preview && req.caller !== 'automated') this.gateKeep(result.gateState, result.surplus);
    const newId = randomBytes(6).toString('hex');
    const events = preview ? [] : result.blocked.flatMap(b => {
      if (!resolveBalance(policy.balance).gate.premium.includes(b.model)) return [];
      const provider = b.model.split('/')[0] as string, kind = req.caller === 'automated' ? 'denied-automated' : /ask-first/.test(b.why) ? 'blocked' : null;
      return kind ? [{ at: new Date(this.now()).toISOString(), kind, label: b.model, provider, caller: req.caller ?? 'interactive', gap: result.gateGaps[provider] ?? null, pickId: newId }] : [];
    });
    for (const event of events) appendGate(this.d.home ?? augurHome(this.d.env), event as Parameters<typeof appendGate>[1]);
    for (const note of preview ? [] : result.notes.filter(x => x.startsWith('ask-first lifted: '))) {
      const provider = note.slice('ask-first lifted: '.length).split(/ (?:is|resets in) /)[0] as string;
      const rules = resolveBalance(policy.balance);
      const lifted: string[] = rules.gate.paceLift.filter((label: string) => label !== req.named && label.startsWith(`${provider}/`) && (policy.providers[provider]?.models[label]?.askFirst || rules.gate.premium.includes(label)) && result.ranking.some(r => r.model === label));
      for (const label of lifted) {
        const reading = result.surplus[provider], windowLifted = !!reading?.open && !reading.spent && !reading.stale;
        appendGate(this.d.home ?? augurHome(this.d.env), { at: new Date(this.now()).toISOString(), kind: windowLifted ? 'surplus-lifted' : 'lifted', label, provider, caller: req.caller ?? 'interactive', gap: result.gateGaps[provider] ?? null, pickId: newId, ...(windowLifted ? { hoursLeft: reading.hoursLeft, unused: reading.unused, budgetLeft: reading.budgetLeft } : {}) });
      }
    }
    const routes: Record<string, string[]> = {};
    for (const [name, r] of Object.entries(this.d.routes() ?? {})) if (this.adapterFor(r)) (routes[r.model] ??= []).push(name);
    if (preview) return { ...result, routes, activity, dataTier, ...(backend ? { decision: { backend: backend.primary.id, ...(classified ? { classified } : {}), ...(fitError ? { fitError } : {}) } } : {}) };
    this.proseKeep(result.proseSwitch.on);
    const picked = result.ranking.find(r => r.model === result.pick);
    const owner = result.pick ? Object.entries(policy.providers).find(([, p]) => p.models[result.pick as string]) : undefined;
    const proposal = rules.training.enabled && this.d.decisions && result.pick && owner && !req.named
      ? propose(rules, { label: result.pick, provider: owner[0], id: owner[1].models[result.pick]?.id ?? '' }, key, result.depth, newId, answers) : null;
    const pending = proposal !== null && proposal.mode !== 'auto';
    const pickId = this.d.decisions?.pick({ id: newId, ...(proposal ? { proposal: { mode: proposal.mode, key: proposal.key, reason: proposal.reason } } : {}), session: req.session ?? null, ...(req.task ? { task: req.task } : {}), activity, dataTier, pick: result.pick ?? null,
      ranking: result.ranking.map(r => ({ model: r.model, ...(fits[r.model] !== undefined ? { fit: fits[r.model] } : {}) })), named: req.named ?? null, caller: req.caller ?? 'interactive',
      ...(backend ? { backend: backend.primary.id } : {}), classified: { activity: !declared.activity, dataTier: !declared.dataTier }, descriptions,
      ...(result.pick?.startsWith('copilot/') ? { spend: copilotSpend(this.d.usage()) } : {}),
      depth: result.depth, reason: result.reason, seats: { ...(result.seats.second ? { second: result.seats.second.model } : {}), ...(result.seats.web ? { web: result.seats.web.model } : {}), ...(result.seats.shadow ? { shadow: result.seats.shadow.model } : {}) },
      ...(picked ? { odds: picked.odds } : {}), drawn: result.drawn, seed: result.seed });
    if (result.pick && !pending) this.d.store.addPick({ at: this.now(), session: req.session ?? null, model: result.pick, activity, dataTier, named: req.named ?? null, cleared: result.ranking.map(r => r.model), ...(picked ? { odds: picked.odds } : {}), drawn: result.drawn, seed: result.seed });
    return { ...result, routes, activity, dataTier, ...(pickId ? { pickId } : {}), ...(proposal ? { proposal: { ...proposal, pending } } : {}), ...(backend ? { decision: { backend: backend.primary.id, ...(classified ? { classified } : {}), ...(fitError ? { fitError } : {}) } } : {}) };
  }

  /** Records a person's answer to a pending proposal and clears the route they chose for jobs. The newest answer for a pick counts. */
  pickAnswer(id: string, model: string, why?: string): { ok: true; agreed: boolean; key: string; n: number; agreedOf: number } | { error: string } {
    const log = this.d.decisions, policy = this.d.policy();
    if (!log || !policy) return { error: 'The service keeps no decision record, so there is nothing to answer.' };
    const row = log.pickRow(id);
    if (!row || !row.pick) return { error: 'No pick with that id is in the decision log.' };
    if (!Object.values(policy.providers).some(p => p.models[model])) return { error: `${model} is not a model in the rules.` };
    const key = row.proposal?.key ?? trainingKey(row.activity, (row.depth ?? 'everyday') as Depth);
    log.answer({ pick: id, key, proposed: row.pick, chosen: model, ...(why ? { why } : {}) });
    const agreed = model === row.pick;
    // A proposal that waited was not registered when it was made; the chosen route is registered now so jobs may run on it.
    if (row.proposal && row.proposal.mode !== 'auto') this.d.store.addPick({ at: this.now(), session: row.session, model, activity: row.activity, dataTier: row.dataTier, named: agreed ? null : model, cleared: agreed ? row.ranking.map(r => r.model) : [model] });
    const stats = agreement(log.answers(), key, resolveBalance((policy as { balance?: unknown }).balance).training.window);
    return { ok: true, agreed, key, n: stats.n, agreedOf: stats.agreed };
  }

  /** Picks per route over the last 24 hours and within one session, for the route caps. A pick where the route was named does not count. */
  private spentPicks(session: string | null): NonNullable<import('@augur/dispatch-protocol').PickRequest['spent']> {
    const out = { day: {} as Record<string, number>, session: {} as Record<string, number> };
    for (const p of this.d.store.picksSince(this.now() - 86400_000)) {
      if (p.named) continue;
      out.day[p.model] = (out.day[p.model] ?? 0) + 1;
      if (session && p.session === session) out.session[p.model] = (out.session[p.model] ?? 0) + 1;
    }
    return out;
  }

  /** The balance report for the policy and usage as they stand, with what the pick log shows for the last `days` days. */
  balance(days = 7, persistGate = true): BalanceReport | { error: string } {
    const policy = this.d.policy();
    if (!policy) return { error: 'policy.json was not found. Augur writes it when a rule is saved.' };
    const usage = this.d.usage(), now = new Date(this.now());
    const state = rank(policy, usage, { activity: 'research', dataTier: 'public', gateState: this.gateRead(), surplusState: this.surplusRead() }, now);
    if (persistGate) this.gateKeep(state.gateState, state.surplus);
    const rules = resolveBalance(policy.balance);
    const surplus = Object.entries(state.surplus).flatMap(([provider, window]) => {
      const status = surplusWindowStatus(window, rules.gate.surplus);
      return status ? [{ provider, status }] : [];
    });
    const report = balanceReport(policy, usage, now, this.d.decisions ? this.d.decisions.summary(Math.min(Math.max(Math.round(days), 1), 90)) : null, 'internal', this.proseWas(), surplus);
    if (report.claude.prose) this.proseKeep(report.claude.prose.on);
    return report;
  }

  gateStatus(): { close: number; providers: Array<{ provider: string; state: 'open' | 'closed'; gap: number | null; window: string | null; labels: string[]; lastApproval: string | null }>; backlog: { awaiting: Array<{ id: string; task: string; route: string; estimate: number | null; requester: string; deadline: string | null }>; queued: number; running: number } } | { error: string } {
    const policy = this.d.policy();
    if (!policy) return { error: 'policy.json was not found.' };
    const now = new Date(this.now()), rules = resolveBalance(policy.balance), result = rank(policy, this.d.usage(), { activity: 'research', dataTier: 'public', gateState: this.gateRead(), surplusState: this.surplusRead() }, now);
    const ledger = readGate(this.d.home ?? augurHome(this.d.env));
    const providers = [...new Set(rules.gate.premium.map(x => x.split('/')[0] as string))].map(provider => {
      const approvals = ledger.filter(x => x.provider === provider && x.kind === 'approved');
      const window = result.surplus[provider], windowStatus = window ? surplusWindowStatus(window, rules.gate.surplus) : null;
      return { provider, state: result.gateState[provider] ? 'open' as const : 'closed' as const, gap: result.gateGaps[provider] ?? null, window: windowStatus,
        labels: rules.gate.premium.filter(x => x.startsWith(`${provider}/`)), lastApproval: approvals.at(-1)?.at ?? null };
    });
    const rows = this.backlog.list();
    const backlog = { awaiting: rows.filter(x => x.status === 'awaiting-approval').map(x => ({ id: x.id, task: x.task, route: x.route, estimate: x.estimate ?? null, requester: x.requester, deadline: x.deadline ?? null })),
      queued: rows.filter(x => x.status === 'queued').length, running: rows.filter(x => x.status === 'running').length };
    return { close: rules.gate.close, providers, backlog };
  }

  /** Notices for the owner's attention: backlog tasks waiting for approval, and a surplus window about to close with budget unspent and nothing queued to use it. */
  premiumNotices(): Array<{ key: string; title: string; body: string }> {
    const rows = this.backlog.list(), out: Array<{ key: string; title: string; body: string }> = [];
    for (const item of rows.filter(x => x.status === 'awaiting-approval')) out.push({ key: `await.${item.id}`, title: 'A premium task waits for your approval', body: `${item.task} (${item.route}, asked by ${item.requester}). Approve it in Augur or run augur backlog approve ${item.id}.` });
    const policy = this.d.policy();
    if (policy && !rows.some(x => x.status === 'queued' || x.status === 'running' || x.status === 'awaiting-approval')) {
      const result = rank(policy, this.d.usage(), { activity: 'research', dataTier: 'public', gateState: this.gateRead(), surplusState: this.surplusRead() }, new Date(this.now()));
      for (const [provider, window] of Object.entries(result.surplus)) {
        if (!window.open || window.spent || window.stale || window.hoursLeft === null || window.hoursLeft > SURPLUS_ENDING_HOURS) continue;
        out.push({ key: `window.${provider}.${window.resetsAt ?? 'next'}`, title: `${provider} has unused premium budget that is about to expire`, body: `The ${provider} surplus window closes at reset in about ${Math.max(1, Math.round(window.hoursLeft))}h with ${Math.floor(window.budgetLeft)} points of budget left and nothing queued to use it. Add a task with augur backlog add.` });
      }
    }
    return out;
  }

  backlogAdd(item: unknown, author: 'owner' | 'agent' = 'owner'): BacklogItem | { error: string } {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return { error: 'Item must be an object.' };
    const allowed = new Set(['requester', 'repo', 'task', 'prompt', 'activity', 'data', 'route', 'lower', 'estimate', 'deadline', 'cwd', 'tools', 'output']);
    const extras = Object.keys(item).filter(key => !allowed.has(key));
    if (extras.length) return { error: `Unknown item field${extras.length === 1 ? '' : 's'}: ${extras.join(', ')}.` };
    const prompt = (item as { prompt?: unknown }).prompt;
    if (prompt && typeof prompt === 'object' && !Array.isArray(prompt) && Object.keys(prompt).some(key => key !== 'text' && key !== 'file')) return { error: 'Prompt takes only text or file.' };
    const candidate = item as { cwd?: unknown; prompt?: { file?: unknown } };
    if (typeof candidate.cwd === 'string') { try { if (!statSync(candidate.cwd).isDirectory()) return { error: 'cwd must be an absolute path to an existing directory.' }; } catch { return { error: 'cwd must be an absolute path to an existing directory.' }; } }
    if (typeof candidate.prompt?.file === 'string') {
      const file = resolve(candidate.prompt.file), cwd = typeof candidate.cwd === 'string' ? resolve(candidate.cwd) : '';
      if (!cwd || !existsSync(file) || !realInsideAny(file, [cwd, ...this.d.config.promptRoots])) return { error: 'Prompt file must exist inside cwd or a configured prompt root.' };
    }
    return this.backlog.add(item, author);
  }
  backlogApprove(id: string): BacklogItem | { error: string } {
    const found = this.backlog.list().find(row => row.id === id);
    if (found?.status === 'expired') return { error: `Backlog item ${id} has expired and cannot be approved.` };
    if (found?.status === 'awaiting-approval' && found.deadline && Date.parse(found.deadline) <= this.now()) return { error: `Backlog item ${id} has expired and cannot be approved.` };
    const item = this.backlog.approve(id); return item ?? { error: `No backlog item ${id} awaiting approval.` };
  }
  backlogList(status?: string): BacklogItem[] { return this.backlog.list(status as BacklogStatus | undefined); }
  backlogDrop(id: string): { dropped: boolean } { return { dropped: this.backlog.drop(id) }; }
  backlogStatus(): Record<string, unknown> {
    const items = this.backlog.list(), policy = this.d.policy(), routes = this.d.routes() ?? {};
    const windows = policy ? rank(policy, this.d.usage(), { activity: 'research', dataTier: 'public', gateState: this.gateRead(), surplusState: this.surplusRead() }, new Date(this.now())).surplus : {};
    const decisions = policy ? this.backlogReleaseDecisions(items.filter(item => item.status === 'queued'), policy, routes, windows, this.now()) : [];
    const fit = decisions.filter(decision => decision.release);
    const next = Object.entries(windows).filter(([, w]) => w.hoursLeft !== null && w.hoursLeft >= 0).sort((a, b) => (a[1].hoursLeft ?? Infinity) - (b[1].hoursLeft ?? Infinity))[0];
    return { counts: Object.fromEntries(['awaiting-approval', 'queued', 'running', 'done', 'failed', 'cancelled', 'expired'].map(s => [s, items.filter(i => i.status === s).length])), items, invalidRows: this.backlog.invalidCount(), fitting: fit.map(d => d.item.id), nextWindow: next ? { provider: next[0], hours: next[1].hoursLeft } : null };
  }
  backlogRun(dryRun = false): { released: string[]; candidates: string[]; wouldExpire: string[]; wouldFail: Array<{ id: string; reason: string }>; wouldHold: Array<{ id: string; reason: string }> } { return this.releaseDue(this.now(), dryRun); }

  /** Releases eligible owner-queued work from open provider windows. */
  releaseDue(now: number, dryRun = false): { released: string[]; candidates: string[]; wouldExpire: string[]; wouldFail: Array<{ id: string; reason: string }>; wouldHold: Array<{ id: string; reason: string }> } {
    if (this.releasingBacklog) return { released: [], candidates: [], wouldExpire: [], wouldFail: [], wouldHold: [] };
    this.releasingBacklog = true;
    try {
    const policy = this.d.policy();
    if (!policy) return { released: [], candidates: [], wouldExpire: [], wouldFail: [], wouldHold: [] };
    const home = this.d.home ?? augurHome(this.d.env), evaluated = rank(policy, this.d.usage(), { activity: 'research', dataTier: 'public', gateState: this.gateRead(), surplusState: this.surplusRead() }, new Date(now));
    if (!dryRun) this.gateKeep(evaluated.gateState, evaluated.surplus);
    const windows = rank(policy, this.d.usage(), { activity: 'research', dataTier: 'public', gateState: this.gateRead(), surplusState: this.surplusRead() }, new Date(now)).surplus;
    const routes = this.d.routes() ?? {}, candidates: string[] = [], released: string[] = [], wouldExpire: string[] = [], wouldFail: Array<{ id: string; reason: string }> = [], wouldHold: Array<{ id: string; reason: string }> = [];
    for (const expired of this.backlog.list('awaiting-approval')) if (expired.deadline && Date.parse(expired.deadline) <= now) {
      if (dryRun) wouldExpire.push(expired.id); else this.backlog.update(expired.id, 'expired', 'deadline passed');
    }
    const decisions = this.backlogReleaseDecisions(this.backlog.list('queued'), policy, routes, windows, now);
    for (let index = 0; index < decisions.length; index++) {
      const decision = decisions[index]!;
      const { item, provider, reason, failure } = decision;
      if (decision.expired) {
        if (dryRun) wouldExpire.push(item.id);
        else { this.backlog.update(item.id, 'expired', 'deadline passed'); this.d.store.event(null, 'alert', `Premium backlog item ${item.id} expired at its deadline.`, now); }
        continue;
      }
      if (reason) {
        if (failure) { if (dryRun) wouldFail.push({ id: item.id, reason }); else this.backlog.update(item.id, 'failed', reason); }
        else { if (dryRun) wouldHold.push({ id: item.id, reason }); else this.backlogNote(item, reason); }
        continue;
      }
      candidates.push(item.id);
      if (dryRun) continue;
      const route = routes[item.route] as RouteConfig;
      const req: JobRequest = { route: item.route, activity: item.activity as JobRequest['activity'], dataTier: item.data, tools: item.tools, output: item.output,
        stamp: { origin: 'service', originLabel: `backlog:${item.id}`, host: hostname(), pid: process.pid, parentPid: process.ppid },
        cwd: item.cwd, prompt: item.prompt, caller: { kind: 'job', label: `backlog:${item.id}`, intent: 'automated' }, released: true,
        // The owner-approved backlog release has no interactive pick; all other rule checks still apply.
        allow: ['unpicked'], failover: false };
      this.backlog.update(item.id, 'running', 'releasing', undefined, undefined, true);
      let result: SubmitResult;
      try { result = this.submit(req); } catch (error) {
        this.backlog.update(item.id, 'failed', error instanceof Error ? error.message : String(error));
        decisions.splice(index + 1);
        const refreshed = rank(policy, this.d.usage(), { activity: 'research', dataTier: 'public', gateState: this.gateRead(), surplusState: this.surplusRead() }, new Date(now)).surplus;
        decisions.push(...this.backlogReleaseDecisions(this.backlog.list('queued'), policy, routes, refreshed, now));
        continue;
      }
      if ('rejected' in result) {
        const transient = REJECTION_CATEGORIES.transient.some(code => code === result.rejected.code);
        this.backlog.update(item.id, transient ? 'queued' : 'failed', result.rejected.reason, undefined, undefined, transient);
        continue;
      }
      this.backlog.update(item.id, 'running', 'released by service', { jobId: result.id, cost: item.estimate ?? 1 }, provider);
      this.d.store.event(result.id, 'approved', `released from premium backlog item ${item.id}`, now);
      appendGate(home, { at: new Date(now).toISOString(), kind: 'released', label: route.model, provider, caller: 'automated', gap: null, itemId: item.id, jobId: result.id, estimatePoints: item.estimate ?? 1, note: `released from premium backlog item ${item.id}` });
      this.surplusSpend(provider, item.estimate ?? 1);
      released.push(item.id);
    }
    return { released, candidates, wouldExpire, wouldFail, wouldHold };
    } finally { this.releasingBacklog = false; }
  }

  private backlogReleaseDecisions(items: BacklogItem[], policy: PolicyFile, routes: Record<string, RouteConfig>, windows: Record<string, { open: boolean; stale: boolean; budgetLeft: number }>, now: number): Array<{ item: BacklogItem; provider: string; release: boolean; reason?: string; failure?: boolean; expired?: boolean }> {
    const busy = new Set(this.backlog.list('running').map(item => item.provider ?? routes[item.route]?.model.split('/')[0]).filter((provider): provider is string => !!provider));
    const remaining = new Map(Object.entries(windows).map(([provider, window]) => [provider, window.budgetLeft]));
    const queue = [...items].sort((a, b) => (Date.parse(a.deadline ?? '9999-12-31') - Date.parse(b.deadline ?? '9999-12-31')) || (Date.parse(a.createdAt) - Date.parse(b.createdAt)));
    return queue.map(item => {
      const route = routes[item.route], provider = route?.model.split('/')[0] ?? item.route.split('/')[0] as string, window = windows[provider];
      const hold = (reason: string, failure = false) => ({ item, provider, release: false, reason, failure });
      if (item.deadline && Date.parse(item.deadline) <= now) return { item, provider, release: false, expired: true };
      if (route?.model.startsWith('copilot/')) return hold('Copilot labels are not released from the premium backlog.', true);
      if (!route) return hold('route is not in routes.json');
      const model = policy.providers[route.model.split('/')[0] as string]?.models[route.model];
      if (model?.status !== 'confirmed') return hold(`${route.model} is not confirmed`);
      if (!this.backlogCanRelease(item, policy, route)) return hold(this.backlogReleaseProblem(item, policy, route), true);
      let cwdExists = false; try { cwdExists = statSync(item.cwd).isDirectory(); } catch { /* a removed cwd is a permanent backlog failure */ }
      if (!cwdExists) return hold('working directory no longer exists', true);
      const routeProblem = this.routeProblem(route, item.route);
      if (routeProblem) return hold(`route is not currently eligible: ${routeProblem}`);
      if (!window?.open) return hold('surplus window is closed');
      if (window.stale) return hold('surplus window is stale');
      if ((item.estimate ?? 1) > (remaining.get(provider) ?? 0)) return hold('surplus budget is exhausted');
      if (busy.has(provider)) return hold('provider already has a running backlog item');
      remaining.set(provider, (remaining.get(provider) ?? 0) - (item.estimate ?? 1));
      busy.add(provider);
      return { item, provider, release: true };
    });
  }

  private backlogCanRelease(item: BacklogItem, policy: PolicyFile | null, route: RouteConfig | undefined): boolean {
    if (!route || item.status !== 'queued') return false;
    const model = policy?.providers[route.model.split('/')[0] as string]?.models[route.model];
    return !route.model.startsWith('copilot/') && resolveBalance(policy?.balance).gate.premium.includes(route.model) && !!model && model.status === 'confirmed'
      && DATA_TIERS.indexOf(item.data) <= DATA_TIERS.indexOf(model.dataTier) && !!model.activities[item.activity as keyof typeof model.activities];
  }
  private backlogReleaseProblem(item: BacklogItem, policy: PolicyFile | null, route: RouteConfig): string {
    if (route.model.startsWith('copilot/')) return 'Copilot labels are not released from the premium backlog.';
    if (!resolveBalance(policy?.balance).gate.premium.includes(route.model)) return `Route ${item.route} is not a configured premium route.`;
    const model = policy?.providers[route.model.split('/')[0] as string]?.models[route.model];
    if (model && DATA_TIERS.indexOf(item.data) > DATA_TIERS.indexOf(model.dataTier)) return `${route.model} may see ${model.dataTier} data at most, and the task is ${item.data}.`;
    return model?.activities[item.activity as keyof typeof model.activities] ? `Route ${item.route} is not a configured premium route.` : `${route.model} is not permitted to ${item.activity}.`;
  }
  private backlogNote(item: BacklogItem, note: string): void { if (item.statusLog.at(-1)?.note !== note) this.backlog.update(item.id, item.status, note); }

  gateReport(): Record<string, unknown> | { error: string } {
    const status = this.gateStatus();
    if ('error' in status) return status;
    const ledger = readGate(this.d.home ?? augurHome(this.d.env)), now = this.now(), totals = gateTotals(ledger);
    const state = readJson<{ week?: number; state?: Record<string, boolean>; at?: string; openMs?: Record<string, number>; openedAt?: Record<string, number> }>(join(this.d.dir, 'gate-state.json'));
    const openMs: Record<string, number> = state?.week === Math.floor(now / (7 * 86400_000)) ? { ...(state.openMs ?? {}) } : {};
    if (state?.week === Math.floor(now / (7 * 86400_000)) && state.at) for (const [provider, open] of Object.entries(state.state ?? {})) if (open) openMs[provider] = (openMs[provider] ?? 0) + Math.max(0, now - Date.parse(state.at));
    const openHours = Object.fromEntries(Object.entries(openMs).map(([provider, ms]) => [provider, Math.round(ms / 360000) / 10]));
    return { ...totals, openHours, providers: status.providers.map(({ provider, window }) => ({ provider, window })).filter(row => row.window !== null) };
  }

  gateRecord(input: { kind: string; route: string; scope: string; note?: string }): { ok: true } | { error: string } {
    if (input.kind !== 'approved' || !['this', 'task', 'session'].includes(input.scope)) return { error: 'Use --kind approved and --scope this, task or session. This records an approval granted elsewhere; it does not grant permission.' };
    const policy = this.d.policy();
    if (!policy || !resolveBalance(policy.balance).gate.premium.includes(input.route)) return { error: `${input.route} is not a premium route.` };
    const provider = input.route.split('/')[0] as string;
    appendGate(this.d.home ?? augurHome(this.d.env), { at: new Date(this.now()).toISOString(), kind: 'approved', label: input.route, provider, caller: 'owner', gap: null, scope: input.scope, ...(input.note ? { note: input.note.slice(0, 200) } : {}) });
    return { ok: true };
  }

  pressure(): { pressure: ReturnType<typeof pressure>; factors: Record<string, number>; scarcity: number } | null {
    const policy = this.d.policy(), usage = this.d.usage();
    if (!policy || !usage) return null;
    const press = pressure(policy, usage, new Date(this.now()));
    return { pressure: press, ...usageFactors(policy, press) };
  }

  /** Checks a claim that a person named the model. Returns the value to use and a note when the claim could not be confirmed. */
  private confirmNamed(req: JobRequest, model: string): { rejected: Rejection } | { value: boolean; note: string | null; via: string } {
    if (!req.named) return { value: false, note: null, via: 'none' };
    const mode = this.d.config.verifyNamed;
    if (mode === 'off') return { value: true, note: null, via: 'unchecked' };
    const session = req.caller.session ?? null;
    const check = checkNamed(model, session, !!req.caller.interactive, session ? this.d.store.recentPrompts(session, NAMED_PROMPT_WINDOW) : [], this.now());
    if (check.ok) return { value: true, note: null, via: check.via };
    if (mode === 'enforce') return { value: false, note: `${check.reason} It was treated as not named.`, via: 'refused' };
    return { value: true, note: `${check.reason} It was accepted as named because the service only records this check.`, via: 'unconfirmed' };
  }

  private codexNamed(req: JobRequest, model: string): boolean {
    const caller = req.caller;
    if (req.parent || caller?.kind !== 'mcp' || caller.intent !== 'automated' || caller.codexTurn === undefined) return false;
    const scope = codexPromptScope(caller.session, caller.codexTurn);
    return !!scope && checkNamed(model, scope, false, this.d.store.recentPrompts(scope, NAMED_PROMPT_WINDOW), this.now()).ok;
  }

  /** Records which models a person's message named, for confirming later claims. The text is not kept. */
  humanPrompt(session: string, text: string, codexTurn?: string): { models: string[] } | { error: string } {
    const policy = this.d.policy();
    if (!policy) return { error: 'policy.json was not found. Augur writes it when a rule is saved.' };
    if (!session || session.startsWith(CODEX_PROMPT_PREFIX)) return { error: 'A session is required.' };
    const scope = codexTurn === undefined ? session : codexPromptScope(session, codexTurn);
    if (!scope) return { error: 'Give a valid Codex thread and turn.' };
    const label = text.trim();
    const models = codexTurn === undefined ? matchNamedModels(policy, text)
      : Object.values(policy.providers).some(provider => Object.hasOwn(provider.models, label)) ? [label] : [];
    this.d.store.addPrompt({ at: this.now(), session: scope, models });
    return { models };
  }

  /** Records a brief check against the pick it belongs to. */
  label(id: string, result: string, note?: string): { ok: true; pick: string; job: string | null } | { error: string } {
    if (!this.d.decisions) return { error: 'The service keeps no decision log.' };
    if (!BRIEF_RESULTS.includes(result as BriefResult)) return { error: `The brief result is one of ${BRIEF_RESULTS.join(', ')}.` };
    return this.d.decisions.label(id, result as BriefResult, note);
  }

  private rubricStore?: RubricStore;
  private rubrics(): RubricStore { return this.rubricStore ??= new RubricStore(join(this.d.home ?? augurHome(), 'rubrics')); }

  /**
   * Grades a candidate against one of the owner's rubrics. The data tier is what the caller declared, or regulated when the text names students, and
   * text in the sensitive and regulated tiers is graded only on this network. The grade is recorded; the answer says what it may be used for.
   */
  async grade(req: GradeParams): Promise<GradeAnswer | { error: string }> {
    if (!this.d.decisions) return { error: 'The service keeps no decision log, so it cannot record grades.' };
    if (!this.d.decision) return { error: 'No decision backend is configured, so there is nothing to grade with.' };
    if (typeof req.task !== 'string' || typeof req.candidate !== 'string' || !req.task.trim() || !req.candidate.trim()) return { error: 'A grade needs a task and a candidate, both as text.' };
    if (req.tier !== undefined && !DATA_TIERS.includes(req.tier)) return { error: 'Unknown data tier.' };
    const r = this.rubrics().get(String(req.rubric ?? ''));
    if ('error' in r) return r;
    const tier = gradeTier(req.tier, `${req.task} ${req.candidate} ${req.reference ?? ''}`);
    const out = await gradeText(this.d.decision, r.rubric, { task: req.task, candidate: req.candidate, ...(req.reference ? { reference: req.reference } : {}) }, tier);
    if ('error' in out) return out;
    const stats = gradeStats(this.d.decisions.records(), r.rubric);
    const logged = this.d.decisions.grade({ rubric: r.rubric.id, version: r.rubric.version, tier, backend: out.grade.backend, overall: out.grade.overall, uncertainty: out.grade.uncertainty,
      dims: out.grade.dims, mode: stats.mode, verdictFor: id => decideGrade(r.rubric, out.grade, stats.mode, id), task: req.task, candidate: req.candidate });
    return { id: logged.id, rubric: r.rubric.id, version: r.rubric.version, tier, backend: out.grade.backend, dims: out.grade.dims, overall: out.grade.overall, uncertainty: out.grade.uncertainty,
      mode: stats.mode, verdict: logged.verdict as GradeAnswer['verdict'], audit: logged.audit };
  }

  /** A person's check of a grade: agree, too high, or too low. */
  gradeLabel(id: string, label: string, note?: string): { ok: true; rubric: string; mode: 'shadow' | 'advise' | 'gate' } | { error: string } {
    if (!this.d.decisions) return { error: 'The service keeps no decision log.' };
    if (!GRADE_LABELS.includes(label as GradeVerdictLabel)) return { error: `The grade label is one of ${GRADE_LABELS.join(', ')}.` };
    const done = this.d.decisions.gradeLabel(id, label as GradeVerdictLabel, note);
    if ('error' in done) return done;
    const r = this.rubrics().get(done.rubric);
    if ('error' in r) return { ok: true, rubric: done.rubric, mode: 'shadow' };
    return { ok: true, rubric: done.rubric, mode: gradeStats(this.d.decisions.records(), r.rubric).mode };
  }

  /** Each rubric with its labelled grades, agreement and earned mode. */
  gradeReport(only?: string): GradeReport | { error: string } {
    if (!this.d.decisions) return { error: 'The service keeps no decision log.' };
    const all = this.rubrics().list(), rows = this.d.decisions.records();
    const picked = only ? all.rubrics.filter(r => r.id === only) : all.rubrics;
    if (only && !picked.length) { const one = this.rubrics().get(only); return 'error' in one ? one : { rubrics: [], problems: [] }; }
    return { rubrics: picked.map(r => ({ ...gradeStats(rows, r), stakes: r.stakes })), problems: only ? [] : all.problems };
  }

  private validate(req: JobRequest, privateWorkspace = false): string | null {
    if (req.persistPrompt !== undefined && typeof req.persistPrompt !== 'boolean') return REPLAY_TEXT.badPersistence;
    const badOptions = validateRunOptions(req);
    if (badOptions) return badOptions;
    if (!ACTIVITIES.includes(req.activity)) return 'Unknown activity.';
    if (!DATA_TIERS.includes(req.dataTier)) return 'Unknown data tier.';
    if (!TOOL_TIERS.includes(req.tools)) return 'Unknown tool tier.';
    if (!OUTPUT_MODES.includes(req.output)) return 'Unknown output mode.';
    if (!isAbsolute(req.cwd) || !existsSync(req.cwd) || !statSync(req.cwd).isDirectory()) return 'cwd must be an existing absolute directory.';
    const inData = relative(resolve(this.d.dir), resolve(req.cwd));
    if (!privateWorkspace && ((!inData.startsWith('..') && !isAbsolute(inData)) || realInside(req.cwd, this.d.dir))) return 'cwd may not be inside the service data folder.';
    if ((req.prompt.text === undefined) === (req.prompt.file === undefined)) return 'Give the prompt as text or as a file, not both.';
    if (req.prompt.file !== undefined) {
      const file = resolve(req.prompt.file), roots = [req.cwd, ...this.d.config.promptRoots].map(r => resolve(r));
      if (!roots.some(r => file === r || file.startsWith(r + sep)) || !realInsideAny(file, roots)) return 'A prompt file must be inside the job working folder or a folder listed in promptRoots.';
      if (realInside(file, this.d.dir)) return 'A prompt file may not be inside the service data folder.';
    }
    if (req.expectFile !== undefined) {
      const target = resolve(req.cwd, req.expectFile);
      if (target !== resolve(req.cwd) && !target.startsWith(resolve(req.cwd) + sep)) return 'expectFile must stay inside cwd.';
    }
    if (req.timeoutS !== undefined && !(req.timeoutS > 0 && req.timeoutS <= 86400)) return 'timeoutS must be between 1 and 86400.';
    if (req.packs !== undefined && (!Array.isArray(req.packs) || req.packs.some(p => typeof p !== 'string'))) return 'packs must be a list of strings.';
    if (req.noCharter !== undefined && typeof req.noCharter !== 'boolean') return 'noCharter must be true or false.';
    if (req.attach !== undefined && (!Array.isArray(req.attach) || req.attach.length > MAX_ATTACHMENTS || req.attach.some(a => typeof a !== 'string' || !a))) return `attach must be a list of at most ${MAX_ATTACHMENTS} file paths.`;
    if (req.conversation !== undefined && (typeof req.conversation !== 'string' || !CONVERSATION_NAME.test(req.conversation))) return 'A conversation name is 1 to 64 characters: letters, digits, dot, underscore or hyphen.';
    return null;
  }

  /** Checks each attachment: inside the working folder or a prompt root, a file of a type the route takes, and under the size caps. Text counts toward the route's input limit where it is checked. */
  private attachments(req: JobRequest, route: RouteConfig, adapter: Adapter): { rejected: Rejection } | { items: ResolvedAttachment[] } {
    if (!req.attach?.length) return { items: [] };
    const refuse = (reason: string) => ({ rejected: { code: 'attachment_rejected' as const, reason } });
    const kinds = adapter.attachmentKinds?.(route) ?? [];
    if (!kinds.length) return refuse(`Route ${req.route} takes no attachments.`);
    const roots = [req.cwd, ...this.d.config.promptRoots].map(r => resolve(r)), cap = { image: optMb(route, 'maxImageMb', 10), audio: optMb(route, 'maxAudioMb', 25) };
    const items: ResolvedAttachment[] = [];
    for (const given of req.attach) {
      const named = resolve(req.cwd, given), name = basename(named);
      if (!roots.some(r => named === r || named.startsWith(r + sep))) return refuse(`Attachment ${name} must be inside the job working folder or a folder listed in promptRoots.`);
      // The file is read from its real location, which has to be inside a root too, and its type is judged by the real file's name.
      const path = realOf(named);
      if (path === null) return refuse(`Attachment ${name} could not be read.`);
      if (!realInsideAny(path, roots) || realInside(path, this.d.dir)) return refuse(`Attachment ${name} must be inside the job working folder or a folder listed in promptRoots.`);
      let bytes: number;
      try { const st = statSync(path); if (!st.isFile()) return refuse(`Attachment ${name} is not a file.`); bytes = st.size; } catch { return refuse(`Attachment ${name} could not be read.`); }
      const kind = attachmentKind(path);
      if (!kind) return refuse(`Attachment ${name} is a type Augur does not send. It takes text, image and audio files.`);
      if (!kinds.includes(kind)) return refuse(`Route ${req.route} takes ${kinds.join(' and ')} attachments, not ${kind}.`);
      if (kind !== 'text' && bytes > cap[kind] * 1048576) return refuse(`Attachment ${name} is ${Math.ceil(bytes / 1048576)} MB and route ${req.route} takes ${kind} files up to ${cap[kind]} MB.`);
      if (kind === 'audio' && req.activity !== 'transcribe') return refuse('Audio attachments are for the transcribe activity.');
      items.push({ path, kind, bytes });
    }
    return { items };
  }

  /** Resolves a named conversation, or a refusal. A missing row is a new conversation. */
  private conversationPlan(req: JobRequest, adapter: Adapter): { rejected: Rejection } | {
    resume?: { id: string | null; fresh: boolean; name: string }; turn?: number; nativeId: string | null; fresh: boolean; existing: boolean;
  } {
    if (!req.conversation) return { nativeId: null, fresh: false, existing: false };
    const name = req.conversation;
    if (!adapter.capabilities.sessions) return { rejected: { code: 'bad_request', reason: `Adapter ${adapter.id} does not keep a conversation, so route ${req.route} cannot use one.` } };
    const existing = this.d.store.conversation(name);
    if (existing && existing.route !== req.route) return { rejected: { code: 'bad_request', reason: `Conversation ${name} is bound to route ${existing.route}.` } };
    const held = this.d.store.holdingConversation(name);
    if (held) return { rejected: { code: 'bad_request', reason: `Conversation ${name} is already running as job ${held}.` } };
    const turns = existing?.turns ?? 0;
    const fresh = turns === 0;
    if (!fresh && adapter.id === 'codex-exec' && existing && existing.tools !== req.tools) {
      return { rejected: { code: 'bad_request', reason: `Conversation ${name} was opened with the ${existing.tools} tool tier. A resumed Codex session keeps that tier, because resume cannot set the sandbox again.` } };
    }
    let nativeId: string | null = fresh ? null : existing?.nativeId ?? null;
    if (fresh && (adapter.id === 'grok-exec' || adapter.id === 'claude-exec')) nativeId = randomUUID();
    if (!fresh && !nativeId) return { rejected: { code: 'bad_request', reason: `Conversation ${name} has no session id to resume.` } };
    return { resume: { id: nativeId, fresh, name }, turn: turns + 1, nativeId, fresh, existing: !!existing };
  }

  /** Records a finished turn. A failed first turn drops its native id so the next call starts again. */
  private settleConversation(rec: JobRecord, completed: boolean, sessionId: string | null): void {
    const name = rec.conversation;
    if (!name) return;
    const row = this.d.store.conversation(name);
    if (!row) return;
    if (completed) {
      this.d.store.finishConversation(name, { nativeId: sessionId, cwd: rec.cwd, lastUsedAt: this.now() });
      return;
    }
    if (row.turns === 0) this.d.store.clearConversationId(name);
  }

  // ------------------------------------------------------------------ launch and watch

  private git(cwd: string, args: string[]): { ok: boolean; out: string } {
    const r = spawnSync('git', [...GIT, '-C', cwd, ...args], { encoding: 'utf8', windowsHide: true, maxBuffer: 256 * 1024 * 1024 });
    return { ok: r.status === 0, out: `${r.stdout ?? ''}${r.stderr ?? ''}`.trim() };
  }

  private workspaceGit(rec: JobRecord, ws: string, args: string[]): { ok: boolean; out: string } {
    const dir = this.jobDir(rec.id), env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.toUpperCase().startsWith('GIT_')));
    const r = spawnSync('git', [...GIT, '-c', 'core.fsmonitor=false', '-c', `core.hooksPath=${join(dir, 'workspace-hooks')}`,
      '-c', `core.attributesFile=${NULL_DEVICE}`, '-c', 'protocol.allow=never', `--git-dir=${join(dir, 'workspace.git')}`, `--work-tree=${ws}`, ...args],
    { cwd: ws, encoding: 'utf8', windowsHide: true, maxBuffer: 256 * 1024 * 1024,
      env: { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: NULL_DEVICE, GIT_ATTR_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' } });
    return { ok: r.status === 0, out: `${r.stdout ?? ''}${r.stderr ?? ''}`.trim() };
  }

  /** Copies the working directory into the adapter's own folder and records the starting tree, so what the job changed can be diffed later. */
  private prepareWorkspace(rec: JobRecord, ws: string): string | null {
    try {
      mkdirSync(dirname(ws), { recursive: true });
      cpSync(rec.cwd, ws, { recursive: true, dereference: false, verbatimSymlinks: true, filter: copyFilterWithCaps() });
      const removed = removeWorkspaceLinks(ws);
      if (removed) this.d.store.event(rec.id, 'workspace_links_removed', String(removed), this.now());
      mkdirSync(join(this.jobDir(rec.id), 'workspace-hooks'), { recursive: true });
    } catch (e) { return `copying the working directory failed: ${(e as Error).message}`; }
    if (!this.workspaceGit(rec, ws, ['init', '-q', `--template=${join(this.jobDir(rec.id), 'workspace-hooks')}`]).ok) return 'git could not record the starting tree';
    if (!this.workspaceGit(rec, ws, ['add', '-A', '--', '.', ':(exclude,icase)**/.git']).ok) return 'git could not record the starting tree';
    const tree = this.workspaceGit(rec, ws, ['write-tree']);
    if (!tree.ok) return 'git could not record the starting tree';
    writeFileSync(join(this.jobDir(rec.id), 'base-tree'), tree.out.split('\n').pop() ?? '');
    return null;
  }

  private workspacePatch(rec: JobRecord, patch: string): number | null {
    const ws = rec.workspace;
    let base: string;
    try { base = readFileSync(join(this.jobDir(rec.id), 'base-tree'), 'utf8').trim(); } catch { return null; }
    if (!ws || !base || !existsSync(ws)) return null;
    if (!this.workspaceGit(rec, ws, ['add', '-A', '--', '.', ':(exclude,icase)**/.git']).ok) return null;
    const names = this.workspaceGit(rec, ws, ['diff', '--cached', '--no-ext-diff', '--no-textconv', '--name-only', base]);
    if (!names.ok) return null;
    const files = names.out.split('\n').filter(Boolean).length;
    if (!files) return 0;
    // git writes the file itself: routing a diff through a text stream would strip the CR of CRLF lines and the patch would no longer apply.
    return this.workspaceGit(rec, ws, ['diff', '--cached', '--no-ext-diff', '--no-textconv', '--binary', `--output=${patch}`, base]).ok ? files : null;
  }

  private isCodingChild(rec: JobRecord): boolean {
    return !!rec.parentJobId && this.d.store.get(rec.parentJobId)?.adapter === CODING_ADAPTER;
  }

  private collectPatch(rec: JobRecord): boolean {
    if (!rec.workspace || (rec.tools === 'read' && this.isCodingChild(rec))) return true;
    const patch = join(this.jobDir(rec.id), 'changes.patch'), files = this.workspacePatch(rec, patch);
    if (files) this.d.store.setPatch(rec.id, patch, files);
    return files !== null;
  }

  private launch(id: string): void {
    const rec = this.d.store.get(id);
    if (!rec || rec.state !== 'queued') return;
    if (this.isCodingChild(rec) && this.d.store.get(rec.parentJobId!)?.state !== 'running') { this.cancel(id); return; }
    const dir = this.jobDir(id), route = this.d.routes()?.[rec.route];
    const file = readJobFile(join(dir, 'job.json'));
    const share = file && rec.adapter === openaiApi.id && file.args.includes('--share');
    if (share && (!route?.share || file.args[file.args.indexOf('--key-name') + 1] !== route.share.keyName)) {
      this.d.store.transition(id, 'failed', { reason: 'The share route changed before the job started.' }, this.now());
      if (file.smokeVersion !== undefined) this.cleanup(id);
      return;
    }
    const adapter = route?.share ? this.adapterFor(route) : this.d.adapters.get(rec.adapter);
    if (!adapter || !file) {
      if (this.d.store.transition(id, 'failed', { reason: 'job files missing at launch' }, this.now())) this.settleConversation(rec, false, null);
      if (file?.smokeVersion !== undefined) this.cleanup(id);
      return;
    }
    if (rec.workspace) {
      const problem = this.prepareWorkspace(rec, rec.workspace);
      if (problem) { if (this.d.store.transition(id, 'failed', { reason: problem }, this.now())) this.settleConversation(rec, false, null); this.cleanup(id); return; }
    }
    for (const f of file.files) {
      const target = f.inWorkspace && rec.workspace ? join(rec.workspace, f.name) : join(dir, f.name);
      try { mkdirSync(dirname(target), { recursive: true }); writeFileSync(target, f.content); } catch (e) {
        if (this.d.store.transition(id, 'failed', { reason: `could not write ${f.name}: ${(e as Error).message}` }, this.now())) this.settleConversation(rec, false, null);
        if (file.smokeVersion !== undefined) this.cleanup(id);
        return;
      }
    }
    const extra: Record<string, string> = { ...file.env, ...(rec.ledger?.stamp.sessionId ? { AUGUR_SESSION: rec.ledger.stamp.sessionId } : {}), ...(rec.ledger?.stamp.sessionTitle ? { AUGUR_SESSION_TITLE: rec.ledger.stamp.sessionTitle } : {}), AUGUR_JOB_ID: id, AUGUR_ROOT_JOB_ID: rec.rootJobId, AUGUR_CALLER: rec.caller.intent ?? 'interactive', AUGUR_IN_JOB: '1' };
    if (!route?.delegation) { delete extra.AUGUR_JOB_ID; delete extra.AUGUR_ROOT_JOB_ID; }
    const more = typeof route?.options?.envAllow === 'string' ? route.options.envAllow.split(',').map(n => n.trim()).filter(Boolean) : [];
    if (typeof route?.options?.apiKeyEnv === 'string') more.push(route.options.apiKeyEnv);
    const env = buildEnv([...adapter.envAllow, ...more], extra, this.d.env ?? process.env);
    let pid: number | undefined;
    try {
      const r = spawn(process.execPath, [this.runner, dir], { detached: true, windowsHide: true, stdio: 'ignore', env });
      r.on('error', () => { /* reported by the missing-runner check */ });
      r.unref(); pid = r.pid;
    } catch (e) {
      if (this.d.store.transition(id, 'failed', { reason: `runner could not start: ${(e as Error).message}` }, this.now())) this.settleConversation(rec, false, null);
      if (file.smokeVersion !== undefined) this.cleanup(id);
      return;
    }
    if (this.d.store.transition(id, 'running', { runnerPid: pid, startedAt: this.now() }, this.now())) {
      this.d.store.event(id, 'process_created', `runner ${pid}`, this.now());
      if (route && adapter.version) { try { this.d.store.setVersion(id, adapter.version(route)); } catch { /* version is informational */ } }
    }
  }

  tick(): void {
    if (this.d.config.proseAutoRun && !this.proseQueue.list('running').length && this.proseQueue.status().due) this.proseQueue.run(false, true, { kind: 'service', label: 'prose-queue' });
    const store = this.d.store;
    const policy = this.d.policy();
    if (policy) {
      const state = rank(policy, this.d.usage(), { activity: 'research', dataTier: 'public', gateState: this.gateRead(), surplusState: this.surplusRead() }, new Date(this.now()));
      this.gateKeep(state.gateState, state.surplus);
      if ((this.backlog.list('queued').length || this.backlog.list('awaiting-approval').length) && this.now() - this.lastBacklogEvaluation >= 5000) { this.lastBacklogEvaluation = this.now(); this.releaseDue(this.now()); }
    }
    for (const rec of store.active()) if (rec.adapter !== CODING_ADAPTER) this.watch(rec);
    const slots = new Slots(this.d.config.maxConcurrent, this.d.config.quickSlots, store.active().filter(r => r.adapter !== CODING_ADAPTER).map(r => this.isQuick(r.route)));
    if (slots.free <= 0) return;
    const gate = this.parallelGate();
    const scan = gate || this.d.config.quickSlots > 0;
    for (const id of store.queued(scan ? 256 : slots.free)) {
      if (slots.free <= 0) break;
      const rec = scan ? store.get(id) : null;
      const quick = rec ? this.isQuick(rec.route) : false;
      if (!slots.canTake(quick)) continue;
      if (gate && rec && !gate.admit(rec)) continue;
      slots.take(quick);
      this.launch(id);
    }
  }

  /** A route is quick when it calls a provider's API directly instead of running an agent or a browser chat. */
  private isQuick(route: string): boolean {
    const adapter = this.d.routes()?.[route]?.adapter;
    return !!adapter && QUICK_ADAPTERS.has(adapter);
  }

  /** Holds a job back while its route already runs `caps.<route>.parallel` jobs. Null when no cap sets a parallel limit. A launch counts at once, so jobs queued in one tick cannot overshoot. */
  private parallelGate(): { admit(rec: JobRecord): boolean } | null {
    const policy = this.d.policy(), routes = this.d.routes();
    if (!policy || !routes) return null;
    const caps = resolveBalance((policy as { balance?: unknown }).balance).caps;
    if (!Object.values(caps).some(c => (c.parallel ?? 0) > 0)) return null;
    // Labels that name the same provider and model id are one model: the count and the cap are kept per provider/id, never per label.
    const identity = (route: string): { key: string; limit: number } | null => {
      const model = routes[route]?.model;
      if (!model) return null;
      for (const [provider, p] of Object.entries(policy.providers)) {
        const entry = p.models[model];
        if (entry) return { key: `${provider}/${entry.id}`, limit: lookup(caps, { label: model, provider, id: entry.id, aliases: entry.aliases })?.parallel ?? 0 };
      }
      return null;
    };
    const running = new Map<string, number>();
    for (const r of this.d.store.active()) { const who = r.adapter === CODING_ADAPTER ? null : identity(r.route); if (who) running.set(who.key, (running.get(who.key) ?? 0) + 1); }
    return {
      admit: (rec: JobRecord): boolean => {
        const who = identity(rec.route);
        if (!who || !who.limit) return true;
        const n = running.get(who.key) ?? 0;
        if (n >= who.limit) return false;
        running.set(who.key, n + 1);
        return true;
      },
    };
  }

  private watch(rec: JobRecord): void {
    const store = this.d.store, dir = this.jobDir(rec.id), inner = store.internal(rec.id);
    if (!inner) return;
    const state = readJson<{ childPid: number; runnerPid: number }>(join(dir, 'state.json'));
    if (state && (inner.childPid !== state.childPid || inner.runnerPid !== state.runnerPid)) store.setPids(rec.id, { childPid: state.childPid ?? inner.childPid, runnerPid: state.runnerPid ?? inner.runnerPid });
    if (!this.outputSeen.has(rec.id)) {
      try { if (statSync(join(dir, 'stdout.log')).size > 0) { this.outputSeen.add(rec.id); store.event(rec.id, 'first_update', '', this.now()); } } catch { /* no output yet */ }
    }
    const result = readJson<RunnerResult>(join(dir, 'result.json'));
    if (result) { this.finalize(rec, result); return; }
    const codingWriter = rec.tools === 'write' && this.isCodingChild(rec);
    if (codingWriter) this.watchCodingTripwire(rec, dir);
    let age = Infinity;
    try { age = this.now() - statSync(join(dir, 'heartbeat')).mtimeMs; } catch { /* runner not started yet */ }
    const seen = age !== Infinity, since = this.now() - (rec.startedAt ?? rec.createdAt), pid = inner.runnerPid;
    const running = alive(pid);
    const gone = (!running && (seen ? age > 3000 : since > 8000)) || (seen && age > this.d.config.runnerStaleS * 1000 && !codingWriter);
    if (!gone) return;
    const child = state?.childPid ?? inner.childPid, orphan = alive(child);
    if (orphan) this.killTree(child as number);
    this.killFollowed(dir);
    // A scope can hold processes that outlived the child, so it is stopped whether or not the child is still there.
    const scope = readJobFile(join(dir, 'job.json'))?.scope;
    if (scope) spawnSync('systemctl', ['--user', 'kill', '--signal=SIGKILL', `${scope}.scope`], { stdio: 'ignore', timeout: 10000 });
    if (store.transition(rec.id, rec.state === 'cancel_requested' ? 'cancelled' : 'lost', { reason: `runner gone, child ${orphan ? 'orphaned and killed' : 'not running'}` }, this.now())) {
      this.settleConversation(rec, false, null);
      const item = this.backlog.list('running').find(row => row.result?.jobId === rec.id);
      if (item) this.backlog.update(item.id, rec.state === 'cancel_requested' ? 'cancelled' : 'failed', rec.state === 'cancel_requested' ? 'cancelled' : 'lost');
    }
    this.collectPatch(rec);
    this.cleanup(rec.id);
  }

  private watchCodingTripwire(rec: JobRecord, dir: string): void {
    if (this.codingTripwires.get(rec.id)?.alerted || rec.state !== 'running') return;
    if (this.checkCodingTripwire(rec, this.now(), 0)) return;
    const stdoutPath = join(dir, 'stdout.log'), stderrPath = join(dir, 'stderr.log');
    try {
      const size = (statSync(stdoutPath, { throwIfNoEntry: false })?.size ?? 0) + (statSync(stderrPath, { throwIfNoEntry: false })?.size ?? 0);
      if (!size || this.codingTripwires.get(rec.id)?.size === size) return;
      this.codingTripwires.set(rec.id, { size, alerted: false });
      const adapter = this.d.adapters.get(rec.adapter);
      if (!adapter?.capabilities.reportsUsage || adapter.transport !== 'exec') return;
      const usage = adapter.extract({ stdout: this.tail(stdoutPath, 4 * 1024 * 1024), stdoutPath, stderr: this.tail(stderrPath, 1024 * 1024), exitCode: null, jobDir: dir, workspace: rec.workspace }).usage;
      this.checkCodingTripwire(rec, this.now(), usage?.inputTokens ?? 0);
    } catch { /* The runner can still be writing the usage record. */ }
  }

  private checkCodingTripwire(rec: JobRecord, at: number, inputTokens: number): boolean {
    if (this.codingTripwires.get(rec.id)?.alerted) return true;
    const { codingInputTokens, codingWallMinutes } = this.d.config;
    const tokensExceeded = inputTokens > codingInputTokens;
    if (!tokensExceeded && at - (rec.startedAt ?? at) <= codingWallMinutes * 60000) return false;
    const summary = tokensExceeded ? `Coding job exceeded ${codingInputTokens} input tokens.` : `Coding job exceeded ${codingWallMinutes} minutes.`;
    this.d.store.ledger.alertLocal(rec.id, 'job.coding-tripwire', summary);
    this.codingTripwires.set(rec.id, { size: 0, alerted: true });
    return true;
  }

  private finalize(rec: JobRecord, res: RunnerResult): void {
    const store = this.d.store, inner = store.internal(rec.id), at = this.now(), dir = this.jobDir(rec.id);
    const adapter = this.d.adapters.get(rec.adapter) ?? (rec.adapter === openaiApi.id ? openaiApi : undefined);
    // submitTo ticks again while a retry is launched, and that tick may already have finalized this job.
    if (isTerminal(store.get(rec.id)?.state ?? rec.state)) return;
    if (this.adopted.delete(rec.id)) store.event(rec.id, 'reconciled', 'finished while the service was not watching', at);
    store.event(rec.id, 'process_exited', `exit ${res.exitCode}${res.killedBy ? ` after ${res.killedBy}` : ''}${res.endedAfterDone ? ' after the harness reported its turn complete, ending leftover processes' : ''}`, at);
    if (res.killedBy === 'cancel') store.event(rec.id, 'cancellation_acknowledged', '', at);
    const patchCollected = this.collectPatch(rec);

    let answer: string | null = null, failure: string | undefined, engineReason: string | undefined, failureCode: string | undefined, sessionId: string | null = null;
    let extraction: Extraction | undefined;
    const stderr = this.tail(join(dir, 'stderr.log'), 1024 * 1024);
    if (adapter) {
      const stdoutPath = join(dir, 'stdout.log');
      const x = extraction = adapter.extract({ stdout: this.tail(stdoutPath, 4 * 1024 * 1024), stdoutPath, stderr, exitCode: res.exitCode, jobDir: dir, workspace: rec.workspace });
      answer = x.answer?.trim() ? x.answer : null; engineReason = x.failureReason ? failureLine(x.failureReason) || undefined : undefined; failure = engineReason ?? x.failure; failureCode = x.failureCode; sessionId = x.sessionId?.trim() ? x.sessionId.trim() : null;
      if (answer) { writeFileSync(join(dir, 'answer.txt'), answer); store.setChars(rec.id, { answer: answer.length }); }
      if (x.notice) store.setWarnings(rec.id, [...(rec.warnings ?? []), x.notice]);
      if (failureCode === 'model_not_shared') {
        const args = readJobFile(join(dir, 'job.json'))?.args;
        const keyName = args?.[args.indexOf('--key-name') + 1];
        if (args?.includes('--share') && keyName) void this.d.syncShare?.(keyName);
      }
      if (x.served && Object.keys(x.served).length) store.setServed(rec.id, x.served);
      if (x.usage) { store.setUsage(rec.id, x.usage); store.event(rec.id, 'usage_recorded', `${x.usage.inputTokens} in, ${x.usage.outputTokens} out`, at); }
    }
    const codingChild = this.isCodingChild(rec);
    if (codingChild && rec.tools === 'write') this.checkCodingTripwire(rec, res.endedAt, extraction?.usage?.inputTokens ?? 0);
    const schema = readJson<Record<string, unknown>>(join(dir, 'output-schema.json'));
    if (schema) {
      const checked = validateSchemaAnswer(answer ?? '', schema);
      if (checked.warning) { store.setWarnings(rec.id, [...(rec.warnings ?? []), checked.warning]); store.event(rec.id, 'schema_warning', checked.warning, at); }
      if (answer && checked.answer !== answer) { answer = checked.answer; writeFileSync(join(dir, 'answer.txt'), answer); store.setChars(rec.id, { answer: answer.length }); }
    }
    const patch = { endedAt: res.endedAt, exitCode: res.exitCode };
    const expected = inner?.expectFile ? resolve(rec.workspace ?? rec.cwd, inner.expectFile) : null;
    let expectProblem: string | null = null;
    if (expected) {
      if (!existsSync(expected)) expectProblem = `expected file ${inner!.expectFile} is missing`;
      else if (statSync(expected).size === 0) expectProblem = `expected file ${inner!.expectFile} is empty`;
    }
    if (res.killedBy === 'cancel') store.transition(rec.id, 'cancelled', { ...patch, reason: 'cancelled' }, at);
    else if (res.killedBy === 'timeout') store.transition(rec.id, 'killed', { ...patch, reason: `stopped after ${inner?.timeoutS}s of inactivity` }, at);
    else if (res.spawnError) store.transition(rec.id, 'failed', { ...patch, reason: res.spawnError }, at);
    else if (res.exitCode !== 0) store.transition(rec.id, 'failed', { ...patch, reason: engineReason ?? failureLine(`exit ${res.exitCode}${res.stderrDetail ? `: ${res.stderrDetail}` : ''}`), ...(failureCode ? { failureCode } : {}) }, at);
    else if (!answer) store.transition(rec.id, 'failed', { ...patch, reason: failure ?? 'exited cleanly but produced no answer', ...(failureCode ? { failureCode } : {}) }, at);
    else if (failure) store.transition(rec.id, 'failed', { ...patch, reason: failure, ...(failureCode ? { failureCode } : {}) }, at);
    else if (codingChild && !patchCollected) store.transition(rec.id, 'failed', { ...patch, reason: 'The coding patch could not be recorded.' }, at);
    else if (expectProblem) store.transition(rec.id, 'artifact_validation_failed', { ...patch, reason: expectProblem }, at);
    else { if (expected) store.event(rec.id, 'artifact_validated', inner!.expectFile ?? '', at); store.transition(rec.id, 'completed', patch, at); }
    store.event(rec.id, 'finalized', '', this.now());
    const done = store.get(rec.id), model = this.d.routes()?.[rec.route]?.model ?? rec.route;
    const codingParent = codingChild && rec.parentJobId ? store.get(rec.parentJobId) : null;
    if (codingParent && isTerminal(codingParent.state)) this.codingUsage(codingParent);
    const backlogItem = this.backlog.list('running').find(item => item.result?.jobId === rec.id);
    if (backlogItem) this.backlog.update(backlogItem.id, done?.state === 'completed' ? 'done' : done?.state === 'cancelled' ? 'cancelled' : 'failed', done?.reason ?? done?.state ?? 'job ended');
    if (done?.state === 'completed' && model.includes('/')) {
      const balance = resolveBalance(this.d.policy()?.balance), premium = balance.gate.premium.includes(model), lower = balance.tiers[model] === 'light' && this.gateFallbackJobs.has(rec.id), provider = model.split('/')[0] as string;
      const accounting = account(done, model, this.d.rates?.() ?? {}, calibrateRoutes(store.list({ limit: 500 }))[done.route]);
      if (premium || lower) appendGate(this.d.home ?? augurHome(this.d.env), { at: new Date(at).toISOString(), kind: premium ? 'ran' : 'lower-ran', label: model, provider, caller: rec.caller.intent ?? 'interactive', gap: null, pickId: null, jobId: rec.id, cost: accounting.costUsd?.value ?? null, activity: rec.activity });
      if (premium && !rec.released) this.surplusSpend(provider, 1);
    }
    this.gateFallbackJobs.delete(rec.id);
    if (done && isTerminal(done.state)) this.settleConversation(done, done.state === 'completed', sessionId);
    if (done) this.d.decisions?.outcome(rec.id, model, done.state, done.reason, done.endedAt && done.startedAt ? done.endedAt - done.startedAt : null);
    this.resumeUnfinished(rec, sessionId);
    if (rec.conversation?.startsWith(RESUME_PREFIX) && done && isTerminal(done.state)) this.d.store.forgetConversation(rec.conversation);
    const file = readJobFile(join(dir, 'job.json'));
    if (file?.smokeVersion === undefined && !this.retryNetwork(rec, res, failure, answer, stderr)) this.retryFailed(rec, res, failure, answer, stderr);
    this.cleanup(rec.id, extraction);
  }

  /**
   * A job that a network outage interrupted runs again, as a new job linked to the first, on the same route after a wait that grows with each attempt, up to
   * runner.networkRetries times. A fallback route is no help when the whole connection is down, so this never moves the job. Returns true when a retry is
   * scheduled, so the failover that would otherwise run is skipped.
   */
  private retryNetwork(rec: JobRecord, res: RunnerResult, failure: string | undefined, answer: string | null, stderrTail: string): boolean {
    const max = this.d.config.runner.networkRetries;
    const held = this.submitted.get(rec.id), done = this.d.store.get(rec.id);
    // A conversation turn is bound to its session, so it is not run again here.
    if (max < 1 || !held || held.durable || held.req.conversation || !done || (done.state !== 'failed' && done.state !== 'killed')) return false;
    // Only a job stopped for inactivity needs the connection test: a harness that waits in silence while the network is down never prints an error.
    const offline = res.killedBy === 'timeout' && (this.d.offline ?? internetDown)();
    const verdict = classifyNetworkFailure({
      ...(res.spawnError ? { spawnError: res.spawnError } : {}), killedBy: res.killedBy, exitCode: res.exitCode,
      ...(failure ? { failure } : {}), stderrTail, tools: rec.tools, answer, changed: (done.patch?.files ?? 0) > 0, offline,
    });
    if (!verdict.retry) return false;
    const tries = held.netTries ?? 0, at = this.now();
    if (tries >= max) { this.d.store.event(rec.id, 'network_retry_exhausted', `network failure after ${tries} ${tries === 1 ? 'retry' : 'retries'} on ${rec.route}`, at); return false; }
    const attempt = tries + 1, wait = (this.d.networkBackoffS ?? networkBackoffS)(attempt);
    this.d.store.event(rec.id, 'network_retry_waiting', `network failure on ${rec.route}: retry ${attempt} of ${max} in ${wait}s`, at);
    if (held.coding) this.networkPending.add(rec.id);
    const timer = setTimeout(() => {
      this.networkPending.delete(rec.id);
      if (held.coding && this.codingShutdown.signal.aborted) return;
      const req = { ...held.req, allow: [...new Set([...(held.req.allow ?? []), 'unpicked' as const])] };
      const submitted = this.submitTo(req, { ...held, netTries: attempt });
      const now = this.now();
      if ('rejected' in submitted) { this.d.store.event(rec.id, 'network_retry_refused', submitted.rejected.reason, now); return; }
      this.d.store.linkRetry(rec.id, submitted.id);
      this.d.store.event(rec.id, 'network_retry', `${rec.route} again, retry ${attempt} of ${max}, as ${submitted.id}`, now);
      this.d.store.event(submitted.id, 'network_retry', `retry ${attempt} of ${max} after a network failure on ${rec.route}`, now);
    }, wait * 1000);
    timer.unref();
    return true;
  }

  /**
   * A Grok job that ends its turn without the file the request expects, usually after starting background work and stopping to wait for it, is resumed in
   * the same Grok session with a short note, up to MAX_RESUMES times. The resumed turn is a new job linked to the first, on the same route and with the same request.
   */
  private resumeUnfinished(rec: JobRecord, sessionId: string | null): void {
    const store = this.d.store, done = store.get(rec.id), held = this.submitted.get(rec.id);
    if (!done || done.state !== 'artifact_validation_failed' || !sessionId || !RESUMABLE.has(rec.adapter) || !held?.req.expectFile || held.durable || held.req.conversation) return;
    const resumes = held.resumes ?? 0;
    if (resumes >= MAX_RESUMES) return;
    const name = `${RESUME_PREFIX}${rec.id}`, at = this.now();
    if (!store.conversation(name)) store.insertConversation({ name, route: rec.route, adapter: rec.adapter, nativeId: sessionId, cwd: rec.cwd, tools: rec.tools, turns: 1, createdAt: at, lastUsedAt: at });
    const file = held.req.expectFile;
    const text = `Your last turn ended before the file ${file} was written, so the task is not finished. Carry on from where you stopped. If you started background work, wait for it with a command that blocks until it exits instead of ending your turn, then finish by writing ${file}.`;
    const submitted = this.submitTo({ ...held.req, prompt: { text }, conversation: name, persistPrompt: false, allow: ['unpicked'] }, { ...held, resumes: resumes + 1 });
    if ('rejected' in submitted) { store.forgetConversation(name); store.event(rec.id, 'resume_refused', submitted.rejected.reason, at); return; }
    store.linkRetry(rec.id, submitted.id);
    store.event(rec.id, 'resumed', `ended its turn without ${file}; resumed as ${submitted.id}`, at);
    store.event(submitted.id, 'resume', `turn ${resumes + 2} of the Grok session, because ${file} was missing`, at);
  }

  /** Submits the original request on the next fallback route when the failure can be retried. The failed job keeps its state. */
  private retryFailed(rec: JobRecord, res: RunnerResult, failure: string | undefined, answer: string | null, stderrTail: string): void {
    const route = this.d.routes()?.[rec.route], share = route?.share;
    if (!share && this.d.config.runner.failover !== 'on') return;
    const held = this.submitted.get(rec.id);
    if (!held) return;
    // A conversation is bound to its route, so a failed turn is not retried on a fallback.
    if (held.req.conversation) return;
    const done = this.d.store.get(rec.id);
    if (!done || (done.state !== 'failed' && done.state !== 'killed')) return;
    if (held.req.failover === false || held.hops.length >= MAX_HOPS) return;
    const fallbacks = share?.fallback ? [share.fallback] : route?.fallback;
    if (!fallbacks?.length) return;
    const code = done.failureCode ?? '';
    const verdict = share ? { retry: ['share_unreachable', 'share_server_error', 'gate_closed', 'share_unavailable'].includes(code), why: code } : classifyFailure({
      ...(res.spawnError ? { spawnError: res.spawnError } : {}), killedBy: res.killedBy, exitCode: res.exitCode,
      ...(failure ? { failure } : {}), stderrTail, tools: rec.tools, answer, changed: (done.patch?.files ?? 0) > 0,
    });
    if (!verdict.retry) return;
    if (verdict.why === 'provider limit' && isUsageLimit(`${failure ?? ''}\n${stderrTail}`)) this.holdRoute(rec, failure ?? stderrTail);
    for (const next of fallbacks) {
      if (next === rec.route || held.hops.includes(next)) continue;
      // A named claim for the share route cannot clear the destination's pick check.
      const request = { ...held.req, route: next, ...(share ? { named: false } : {}) };
      const submitted = this.submitTo(request, { req: share ? request : held.req, hops: [...held.hops, next], ...(held.coding ? { coding: held.coding } : {}) });
      if ('rejected' in submitted) {
        if (share) this.d.store.event(rec.id, 'failover_refused', `${next}: ${submitted.rejected.code}`, this.now());
        continue;
      }
      this.d.store.linkRetry(rec.id, submitted.id);
      const at = this.now();
      this.d.store.event(rec.id, 'failover_retry', `${rec.route} to ${next}: ${verdict.why}, as ${submitted.id}`, at);
      this.d.store.event(submitted.id, 'failover', `${rec.route} to ${next}: ${verdict.why}`, at);
      return;
    }
  }

  /**
   * Holds a route whose provider reported a spent allowance and moves its other waiting and running read jobs to the next fallback.
   * A job that may have written files, a conversation, and a job that opted out of failover stay where they are.
   */
  private holdRoute(from: JobRecord, why: string): void {
    const route = from.route, fresh = !this.limits.held(route), hold = this.limits.hold(route, why.trim().split('\n')[0] ?? 'usage limit');
    if (fresh) this.d.store.event(null, 'route_held', `${route} until ${new Date(hold.until).toISOString()}: ${hold.why}`, this.now());
    const fallbacks = this.d.routes()?.[route]?.fallback ?? [];
    for (const job of this.d.store.list({ running: true, limit: 500 })) {
      if (job.route !== route || job.id === from.id) continue;
      const held = this.submitted.get(job.id);
      if (!held || held.req.conversation || held.req.failover === false || held.hops.length >= MAX_HOPS || (job.tools !== 'read' && job.tools !== 'none')) continue;
      for (const next of fallbacks) {
        if (next === route || held.hops.includes(next) || this.limits.held(next)) continue;
        const moved = this.submitTo({ ...held.req, route: next }, { req: held.req, hops: [...held.hops, next], ...(held.coding ? { coding: held.coding } : {}) });
        if ('rejected' in moved) continue;
        const at = this.now();
        this.d.store.linkRetry(job.id, moved.id);
        this.d.store.event(job.id, 'failover_retry', `${route} to ${next}: held for a usage limit, as ${moved.id}`, at);
        this.d.store.event(moved.id, 'failover', `${route} to ${next}: held for a usage limit`, at);
        this.cancel(job.id);
        break;
      }
    }
  }

  /** The routes held for a usage limit, with when each hold ends. */
  heldRoutes(): Record<string, { since: number; until: number; why: string }> { return this.limits.list(); }

  /** Lifts a route's hold early. */
  releaseRoute(route: string): boolean { return this.limits.release(route); }

  private finishSmoke(job: JobRecord, version: number, extraction?: Extraction): SmokeResult {
    const failureReason = job.state === 'completed' ? smokeFileProblem(job.workspace ?? job.cwd) : `The job ended as ${job.state}. See job ${job.id} for details.`;
    const toolCalls = (extraction?.toolCalls ?? []).filter(name => typeof name === 'string' && name.length > 0 && name.length <= 256 && !/[\x00-\x1f\x7f]/.test(name) && !looksLikeSecretValue(name));
    const reported = extraction?.outputTokensReported === false ? null : extraction?.usage?.outputTokens ?? null;
    const outputTokens = reported !== null && Number.isSafeInteger(reported) && reported >= 0 ? reported : null;
    const result: SmokeResult = {
      route: job.route, model: job.served?.model ?? job.ledger?.model ?? null, jobId: job.id, version,
      status: failureReason === null ? 'pass' : 'fail', failureReason, toolCalls, outputTokens,
      wallTimeMs: Math.max(0, (job.endedAt ?? this.now()) - job.createdAt), overhead: smokeOverhead(toolCalls.length, outputTokens),
    };
    this.d.store.ledger.recordSmoke(result);
    rmSync(job.cwd, { recursive: true, force: true });
    if (job.workspace) rmSync(job.workspace, { recursive: true, force: true });
    return result;
  }

  private cleanup(id: string, extraction?: Extraction): void {
    this.outputSeen.delete(id);
    this.submitted.delete(id);
    this.codingTripwires.delete(id);
    const file = readJobFile(join(this.jobDir(id), 'job.json')), rec = this.d.store.get(id);
    try { unlinkSync(join(this.jobDir(id), 'browser-grant')); } catch { /* the job did not use the browser */ }
    if (file && !file.redact) return;
    if (file) atomicWrite(join(this.jobDir(id), 'job.json'), JSON.stringify({ ...file,
      args: file.args.map((a, i) => file.promptArgs.includes(i) ? '<prompt>' : a), files: file.files.map(f => ({ ...f, content: '' })),
    }));
    try { unlinkSync(join(this.jobDir(id), 'prompt.in')); } catch { /* already read by the runner */ }
    for (const f of file?.files ?? []) {
      try { unlinkSync(f.inWorkspace && rec?.workspace ? join(rec.workspace, f.name) : join(this.jobDir(id), f.name)); } catch { /* not written or already gone */ }
    }
    if (file?.smokeVersion !== undefined && rec && !this.d.store.ledger.smokeResult(id)) this.finishSmoke(rec, file.smokeVersion, extraction);
    if (rec?.workspace && this.isCodingChild(rec)) {
      try { rmSync(rec.workspace, { recursive: true, force: true }); } catch { /* Retention retries removal. */ }
    }
  }

  /** Ends what a runner that is gone had followed out of the job's process group, matching each pid to its recorded start time. */
  private killFollowed(dir: string): void {
    if (process.platform === 'win32') return;
    const list = readJson<Array<{ pid: number; started: string }>>(join(dir, 'descendants.json'));
    if (!Array.isArray(list)) return;
    for (const { pid, started } of list) {
      if (!Number.isInteger(pid) || pid <= 1 || typeof started !== 'string') continue;
      const r = spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
      if (r.status === 0 && String(r.stdout).trim() === started) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
    }
  }

  private killTree(pid: number): void {
    if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
    else { try { process.kill(-pid, 'SIGKILL'); } catch { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } } }
  }

  private tail(path: string, bytes: number): string {
    try {
      const size = statSync(path).size, start = Math.max(0, size - bytes), fd = openSync(path, 'r');
      try { const buf = Buffer.alloc(size - start); readSync(fd, buf, 0, buf.length, start); return buf.toString('utf8'); } finally { closeSync(fd); }
    } catch { return ''; }
  }

  /** Called once when the service starts: every job that was running is re-adopted from its files. */
  reconcile(): void {
    const store = this.d.store, active = store.active();
    store.event(null, 'daemon_started', `${active.length} running jobs to re-adopt`, this.now());
    for (const rec of active) {
      if (rec.adapter === CODING_ADAPTER) {
        this.codingUsage(rec);
        store.transition(rec.id, rec.state === 'cancel_requested' ? 'cancelled' : 'failed', { reason: 'The service restarted during the coding workflow.' }, this.now());
      } else this.adopted.add(rec.id);
    }
    this.tick();
    this.purge();
  }

  // ------------------------------------------------------------------ callers

  list(filter: Parameters<Store['list']>[0] = {}): JobRecord[] {
    return this.d.store.list(filter).map(rec => this.activity(rec));
  }

  status(id: string): JobRecord | null {
    const rec = this.d.store.get(id);
    return rec ? this.activity(rec) : null;
  }

  private activity(rec: JobRecord): JobRecord {
    if (isTerminal(rec.state)) { this.activityCache.delete(rec.id); return rec; }
    const now = this.now();
    let cached = this.activityCache.get(rec.id);
    if (!cached || now < cached.at || now - cached.at >= 3000) {
      const dir = this.jobDir(rec.id);
      let lastActivityAt = Math.max(rec.startedAt ?? rec.createdAt, this.d.store.lastEventAt(rec.id) ?? 0), heartbeatAt = -Infinity;
      const logs: Array<{ path: string; mtime: number; size: number }> = [];
      for (const stream of ['stdout', 'stderr']) {
        const path = join(dir, `${stream}.log`);
        try { const s = statSync(path); lastActivityAt = Math.max(lastActivityAt, s.mtimeMs); if (s.size) logs.push({ path, mtime: s.mtimeMs, size: s.size }); } catch { /* no output yet */ }
      }
      try { heartbeatAt = statSync(join(dir, 'heartbeat')).mtimeMs; } catch { /* runner not started yet */ }
      // The runner records when the job's process tree last worked, which covers a harness that prints nothing until it exits.
      try { lastActivityAt = Math.max(lastActivityAt, statSync(join(dir, 'active')).mtimeMs); } catch { /* no look yet */ }
      let activityLine = '';
      for (const log of logs.sort((a, b) => b.mtime - a.mtime)) {
        const lines = this.tail(log.path, 8192).split(/[\r\n]/);
        if (log.size > 8192) lines.shift();
        for (const line of lines.reverse()) {
          const clean = stripVTControlCharacters(line).trim();
          if (!clean) continue;
          if ((rec.adapter === 'codex-exec' && log.path.endsWith('stdout.log')) || /^[{[]/.test(clean)) {
            // Only output items carry display text; request and user events can carry the prompt.
            try {
              const event = JSON.parse(clean), item = event.item;
              if (item?.type === 'command_execution' && typeof item.command === 'string') activityLine = item.command;
              else if (item?.type === 'agent_message' && typeof item.text === 'string') activityLine = item.text;
            } catch { /* incomplete event */ }
          } else activityLine = clean;
          if (activityLine) break;
        }
        if (activityLine) break;
      }
      activityLine = stripVTControlCharacters(activityLine).replace(/[\x00-\x1f\x7f-\x9f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
      cached = { at: now, lastActivityAt, activityLine, heartbeatAt };
      if (this.activityCache.size >= 1000) this.activityCache.delete(this.activityCache.keys().next().value!);
      this.activityCache.set(rec.id, cached);
    }
    return { ...rec, lastActivityAt: cached.lastActivityAt, activityLine: cached.activityLine,
      stalled: now - cached.heartbeatAt <= this.d.config.runnerStaleS * 1000 && now - cached.lastActivityAt > this.d.config.stallMinutes * 60000 };
  }

  cancel(id: string): { ok: boolean; state: JobRecord['state'] } | null {
    const store = this.d.store, rec = store.get(id);
    if (!rec) return null;
    if (isTerminal(rec.state)) return { ok: false, state: rec.state };
    const at = this.now();
    if (rec.adapter === CODING_ADAPTER) {
      store.transition(id, 'cancel_requested', {}, at);
      const child = this.codingRuns.get(id);
      if (child && store.get(child)?.state !== 'cancel_requested') this.cancel(child);
      return { ok: true, state: 'cancel_requested' };
    }
    if (rec.state === 'queued' || rec.state === 'needs_approval') { if (store.transition(id, 'cancelled', { reason: 'cancelled before launch' }, at)) this.settleConversation(rec, false, null); this.cleanup(id); return { ok: true, state: 'cancelled' }; }
    store.event(id, 'cancellation_requested', '', at);
    writeFileSync(join(this.jobDir(id), 'cancel.request'), '1');
    store.transition(id, 'cancel_requested', {}, at);
    this.tick();
    return { ok: true, state: store.get(id)?.state ?? 'cancel_requested' };
  }

  logs(id: string, stream: 'stdout' | 'stderr' = 'stdout', offset = 0, limit = 65536): { text: string; next: number; done: boolean } | null {
    const rec = this.d.store.get(id);
    if (!rec) return null;
    const path = join(this.jobDir(id), `${stream}.log`);
    let size = 0; try { size = statSync(path).size; } catch { /* no output */ }
    const start = Math.min(Math.max(0, offset), size), len = Math.min(Math.max(1, limit), 1048576, size - start);
    let buf = Buffer.alloc(0);
    if (len > 0) { const fd = openSync(path, 'r'); try { buf = Buffer.alloc(len); readSync(fd, buf, 0, len, start); } finally { closeSync(fd); } }
    let end = buf.length;
    if (start + len < size) { // do not end inside a multi-byte character
      const byte = (n: number) => buf[n] ?? 0;
      let i = end; while (i > 0 && (byte(i - 1) & 0xc0) === 0x80) i--;
      if (i > 0 && byte(i - 1) >= 0xc0) end = i - 1;
    }
    return { text: buf.subarray(0, end).toString('utf8'), next: start + end, done: isTerminal(rec.state) && start + end >= size };
  }

  result(id: string): { job: JobRecord; answer: string | null } | null {
    const job = this.status(id);
    if (!job) return null;
    const p = join(this.jobDir(id), 'answer.txt');
    let answer: string | null = null;
    try { if (statSync(p).size <= 1048576) answer = readFileSync(p, 'utf8'); } catch { /* none written */ }
    return { job, answer };
  }

  /** Applies the patch a job left in its isolated workspace to the directory the job was started for. */
  apply(id: string, check = false): { ok: boolean; output: string } | null {
    const job = this.d.store.get(id);
    if (!job) return null;
    if (!job.patch) return { ok: false, output: 'This job left no patch.' };
    if (!existsSync(job.patch.path)) return { ok: false, output: 'The patch file has been removed.' };
    if (!existsSync(job.cwd)) return { ok: false, output: 'The working directory no longer exists.' };
    const parent = job.parentJobId ? this.d.store.get(job.parentJobId) : null;
    const snapshot = job.adapter === CODING_ADAPTER ? job : parent?.adapter === CODING_ADAPTER ? parent : null;
    const git = (args: string[]) => snapshot ? this.workspaceGit(snapshot, job.cwd, args) : this.git(job.cwd, args);
    const dry = git(['apply', '--check', job.patch.path]);
    if (!dry.ok || check) return { ok: dry.ok, output: dry.out || (dry.ok ? 'The patch applies cleanly.' : 'The patch does not apply.') };
    const run = git(['apply', job.patch.path]);
    if (run.ok) this.d.store.event(id, 'patch_applied', job.cwd, this.now());
    return { ok: run.ok, output: run.out || 'Applied.' };
  }

  conversations(): Conversation[] { return this.d.store.conversations(); }

  forgetConversation(name: string): { forgotten: boolean; reason?: string } {
    if (typeof name !== 'string' || !CONVERSATION_NAME.test(name)) return { forgotten: false, reason: 'A conversation name is 1 to 64 characters: letters, digits, dot, underscore or hyphen.' };
    const held = this.d.store.holdingConversation(name);
    if (held) return { forgotten: false, reason: `Conversation ${name} is already running as job ${held}.` };
    return this.d.store.forgetConversation(name) ? { forgotten: true } : { forgotten: false, reason: `No conversation named ${name}.` };
  }

  /** Removes the folders of jobs that ended before the retention window. Job records stay. */
  purge(): number {
    const cutoff = this.now() - this.d.config.retentionDays * 86400000;
    let n = 0;
    this.d.store.dropPicksBefore(this.now() - 86400000);
    for (const id of this.d.store.purgeable(cutoff)) {
      const rec = this.d.store.get(id);
      try {
        rmSync(this.jobDir(id), { recursive: true, force: true });
        if (rec?.workspace) rmSync(rec.workspace, { recursive: true, force: true });
        this.d.store.markPurged(id); n++;
      } catch { /* retried next time */ }
    }
    return n;
  }
}
