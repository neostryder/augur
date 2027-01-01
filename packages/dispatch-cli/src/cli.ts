// The `augur` command: the canonical caller of the dispatch service. Every command takes --json. Exit codes come from the protocol package.
import { createHash, X509Certificate } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ACTIVITIES, DATA_TIERS, OUTPUT_MODES, feedFor, fleetCatalog, fleetOf, fleetOffers, validResetDays } from '@augur/core';
import type { AliasRefreshResult } from '@augur/core';
import type { ActivityId, DataTier, EngineState, OutputMode, ProviderAdded, Snapshot } from '@augur/core';
import { ASK_TEXT, SHARE_BACKUP_NOTICE, stampFromEnv, validStamp, EXIT_CODES, JOB_RUNTIMES, MAX_SCHEMA_BYTES, TOOL_TIERS, validateRunOptions, describeCapabilities, describeFigure, exitCodeForState, isTerminal, renderReport, renderResets, renderResetStatus, seatLines } from '@augur/dispatch-protocol';
import type { Stamp, Conversation, Depth, JobRecord, JobRequest, ProseAddParams, ProseStatus, ResetAction, ToolTier } from '@augur/dispatch-protocol';
import { STATUS_TEXT, duration, isLive, servedText, statusLine } from '@augur/view-model';
import { SMOKE_EVAL_TIMEOUT_S, failureLine, ledgerDate, ledgerDetail, ledgerPage, ledgerQuery, ledgerTime, smokeResultLine } from '@augur/dispatch-protocol';
import { executionId, renderJobs, watchJobs } from './ledger.js';
import { bridge, stdioBridge } from './bridge.js';
import { SERVICE_VERSION, ServiceError, call, configLines, dataDir, disableLogin, enableLogin, ensureToken, loadConfig, loginState, rotateWebToken, setConfigValue, startViaLogin, webAddresses, webCertFingerprint } from '@augur/augurd';
import { appendPolicyEdits, augurHome, readAliasFlags, readAliasOffers, settleAliasOffer } from '@augur/augurd';
import { subagentHook } from './claude-hook.js';
import { KEY_HELP, keyCmd } from './key.js';
import { SERVICE_STOP_TEXT } from './keep-jobs.js';
import { LOGIN_HELP, loginCmd } from './signin.js';
import { GATEWAY_HELP, WEB_HELP, gatewayCmd, webCmd } from './web.js';
import { PROFILE_HELP, profileCmd } from './profile.js';
import { PROVIDER_HELP, providerCmd } from './provider.js';
import { SHARE_HELP, shareCmd } from './share.js';
import { installOf, realFetch, updateAdvice, updateScriptInstall, versionOf } from './update.js';

export interface Io { out(text: string): void; err(text: string): void; stdin(): string; env: NodeJS.ProcessEnv; cwd: string; /** A person is at the terminal: input and output are both attached to it. */ interactive?: boolean; stdoutTty?: boolean; columns?: number; signal?: AbortSignal; /** Reads one line with no echo, for a key typed at the terminal. */ readSecret?(prompt: string): Promise<string> }

export const JOBS_ACTIVITY_TEXT = {
  stalled: 'STALLED',
  help: 'augur jobs [counts] [--all] [--session <id>] [--origin <kind>] [--node <id>] [--kind <k>] [--state <s>] [--running] [--root <id>] [--route <name>] [--since <time>] [--until <time>] [--text <text>] [--limit <n>] [--page <cursor>] [--watch] [--refresh] [--json]  List ledger jobs; --running lists only live jobs',
  age: (at: number, now = Date.now()): string => {
    const s = Math.max(0, Math.floor((now - at) / 1000));
    return s < 60 ? `${s}s ago` : s < 3600 ? `${Math.floor(s / 60)}m ago` : s < 86400 ? `${Math.floor(s / 3600)}h ago` : `${Math.floor(s / 86400)}d ago`;
  },
};

export const REPLAY_TEXT = {
  help: 'augur replay <job> <route> [--json]   Run a finished job again on another route',
  jobHelp: "augur job <job>                       Show ledger metadata and chain",
  keepPromptHelp: "  --keep-prompt      Keep this job's prompt and input files, whatever the setting",
  usage: 'Give a job and a route, as in augur replay <job> <route> [--json].',
  link: (id: string) => `replay of ${id}`,
  rejected: (code: string, reason: string) => `Replay refused (${code}): ${reason}`,
  warning: (text: string) => `Warning: ${text}`,
};

const HELP = `augur                   at a terminal, opens the full-screen app
augur smoke <route> [--json]          Run a fixed write check in a temporary directory
augur code --data <tier> (--prompt <text> | --prompt-file <file|->) [--plan-route <route>] [--code-route <route>] [--review-route <route>] [--wait]
augur run <route> --prompt-file <file|-> | --prompt <text> [options]
  --activity <a>     required. One of: ${ACTIVITIES.join(', ')}
  --data <tier>      required. ${DATA_TIERS.join(' | ')}
  --tools <t>        ${TOOL_TIERS.join(' | ')} (default read)
  --runtime <mode>   ${JOB_RUNTIMES.join(' | ')}
  --output <o>       ${OUTPUT_MODES.join(' | ')} (default text_only)
  --cwd <dir>        working directory (default: current)
  --session <id>     session id; falls back to AUGUR_SESSION
  --session-title <t> session title; falls back to AUGUR_SESSION_TITLE
  --project <name>    Parent project name in browser approvals. Defaults to AUGUR_PROJECT.
  --origin <kind>    origin kind; falls back to AUGUR_ORIGIN or cli
  --summary <line>   one ASCII line, at most 120 characters; falls back to AUGUR_SUMMARY
  --name <text>      job name, at most 10 words and 80 ASCII characters; falls back to AUGUR_NAME
  --effort <level>   override the route's reasoning effort for this job (1-16 chars)
  --schema <file>    JSON Schema file the answer must match (max 64 KB)
  --expect-file <f>  file the job must leave in the working directory
  --timeout <s>      stop the job after <s> seconds of inactivity (1-86400)
  --named            the route was named for this task by the person
  --caller <kind>    interactive or automated (default: AUGUR_CALLER or interactive; inside a job always automated)
  --allow <checks>   skip checks, comma separated: unpicked, exhausted (each use is recorded with the job)
  --failover         allow configured fallback routes
  --pack <names>     charter packs, comma separated
  --no-charter       send the prompt with no charter
  --conversation <n> open or resume a named conversation (Grok and Codex routes)
  --attach <file>    send a file with the prompt: text, an image, or audio to transcribe. Repeat for more than one
  --urgent           the job is wanted now, so a local gateway gives it its normal priority instead of the low one background work gets
  --wait             wait for the job, following any retry, and print its result
${REPLAY_TEXT.keepPromptHelp}
${REPLAY_TEXT.help}
${REPLAY_TEXT.jobHelp}
${JOBS_ACTIVITY_TEXT.help}
augur nodes [--json]                  list node polling and reachability
augur conversations [--forget <name>]   list named conversations, or forget one
augur status                          one line: Claude's use, anything running hot, and the alert count (--waybar for a status bar's JSON)
augur status <job>
augur wait <job> [--timeout <s>]      reports the last job when the one named was retried
augur result <job>                    prints that job's answer, or the last retry's answer
augur logs <job> [--stderr] [--follow]
augur cancel <job>
augur apply <job> [--check]
augur pick (--task <description> | --activity <a> --data <tier>) [--depth routine|everyday|deep|core] [--named <model>] [--fit <model>=<0-1>,...] [--caller <kind>] [--best] [--snippet]   a route drawn by its odds; --best takes the top score, --snippet marks a one-sentence draft
augur pick-preview (--task <description> | --activity <a> --data <tier>) [--depth routine|everyday|deep|core] [--named <model>] [--fit <model>=<0-1>,...] [--caller <kind>] [--snippet]   every route's score and odds; no draw is made and nothing is recorded
augur pick-answer <pick id> --model <route> [--why <text>]     records the route a person chose for a proposed pick and clears that route for jobs
augur alias list | init | refresh [--label <label>] | accept <offer id> | reject <offer id> | set <label> --kind <llm|image|speech|embed> --pattern <glob>
augur roles | set <name> --activity <activity> --candidates <labels> [--caller-chooses] | remove <name>
augur ask "<question>" [--choice <text>]... [--timeout <seconds>]
    Ask the owner a question through askCommand and print the answer. --timeout defaults to 540 seconds.
augur pressure
augur resets [--provider <id>]   reset grants and week status
augur resets set <provider> <count>[@YYYY-MM-DD] [...]   replace manual grants
augur resets week on|off [provider]   plan a reset for the current week
augur resets margin <days> [provider]   set the reset week margin
augur resets history [--provider <id>] [--limit <n>]   reset events and summary
augur balance [--days <n>]            where each kind of work goes now, each provider's pace and boost, Copilot's spend and the last days' picks
augur gate status | report | record --kind approved --route <label> --scope this|task|session [--note <text>]
augur backlog add (--file <item.json> | --requester <name> --repo <path> --task <text> (--prompt <text> | --prompt-file <file>) --activity <a> --data <tier> --route <label> --cwd <dir> --tools <tier> --output <mode> [--deadline <date>])
  --prompt-file <file>  prompt text from a file; resolved from the current directory
  --deadline <date>     ISO deadline for the item
  --estimate <points>  points of the provider's weekly allowance, 0 to 100 (default 1)
augur backlog list [--status awaiting-approval|queued|running|done|failed|cancelled|expired]
augur backlog status                 counts, items that fit open window budgets, and next window expected
augur backlog run [--dry-run]         release eligible items; --dry-run only lists candidates
augur backlog drop <id>
augur backlog approve <id> [--yes]   show an agent-added item; with --yes, approve it
gate record logs an approval granted elsewhere; it grants no permission
augur label <pick or job id> --brief met|partly|missed [--note <text>]     record how a job's report met its brief, beside the pick in the decision log
augur label <grade id> --grade agree|high|low [--note <text>]     record whether a grade was right, too high or too low
augur grade <rubric> --task <text|@file> --candidate <text|@file> [--reference <text|@file>] [--tier <tier>]   score a candidate answer on each dimension of a rubric in ~/.augur/rubrics; the grade is recorded and its use follows the rubric's stakes
augur grade --report [<rubric>]       each rubric's labelled grades, agreement, and the mode it has earned
augur prose add (--file <item.json> | --requester <name> --repo <label> --target <path|new> --kind <kind> --surface <surface> --audience <text> --voice <name> [--fact <text>] [--context-file <file>] [--urgency normal|urgent] [--must-include <terms>] [--must-avoid <terms>] [--current-text <text>] [--data <tier>])
augur prose list [--status queued|awaiting-approval|running|drafted|failed]
augur prose status
augur prose run [--dry-run]
augur prose approve <id>
augur usage                             tokens and cost per route, each labelled reported, derived or imputed
augur note-prompt --session <id>     tell the service a person sent the message on standard input; it keeps only the models named
augur note-codex-choice --session <thread> --turn <id>  record the model label on standard input for this Codex turn
augur routes
augur models [accept <id> [--name <route>]]   Cogitator uses and offers; only the owner can accept
augur refresh                         read every provider's usage now
augur alerts [--since <time>] [--json]  list persisted job alert events
augur alerts dismiss <id>|--all        dismiss usage alerts
augur update [--force]                install the newest version, for a copy the macOS install script put in place
${KEY_HELP}
${LOGIN_HELP}
${WEB_HELP}
${GATEWAY_HELP}
${PROFILE_HELP}
${PROVIDER_HELP}
${SHARE_HELP}
augur claude status | install | remove <code|desktop>     add or take out Augur's part of Claude Code or Claude Desktop
augur claude hook subagent           the plugin's pick-before-subagent hook: reads Claude Code's hook JSON on standard input, adds a note, never blocks
augur test <route> [--wait]          send a fixed one-word prompt through a route to check it works
augur config [--json]                 the service's settings and what each is now
augur config set <setting> <value>    change one; a running service needs augur service stop then start to read it
${SERVICE_STOP_TEXT.help}
augur service enable | disable    start the service at each login (systemd on Linux, launchd on macOS), or stop that
Every command takes --json. Exit codes: 0 completed, 1 usage, 2 rejected, 3 needs approval, 4 failed, 5 artifact check failed, 6 cancelled, 7 lost, 124 wait timed out.`;

interface Parsed { cmd: string[]; flags: Map<string, string | true>; /** Values of the flags that may be given more than once, in order. */ repeated: Map<string, string[]> }
const REPEATABLE = new Set(['attach', 'fact', 'must-include', 'must-avoid', 'choice']);
export function parse(argv: string[]): Parsed {
  const cmd: string[] = [], flags = new Map<string, string | true>(), repeated = new Map<string, string[]>(), boolean = new Set(['json', 'watch', 'refresh', 'running', 'wait', 'named', 'follow', 'stderr', 'help', 'if-idle', 'keep-jobs', 'keep-prompt', 'failover', 'no-failover', 'no-charter', 'urgent', 'waybar', 'all', 'force', 'stdin', 'dry-run', 'no-key', 'best', 'snippet', 'report', 'can-land-later', 'caller-chooses', 'untested', 'yes', 'enable', 'disable', 'purge', 'replace', 'clear']);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    if (a === '-') { cmd.push(a); continue; }
    if (a.startsWith('--')) {
      const eq = a.indexOf('='), name = a.slice(2, eq < 0 ? undefined : eq);
      if (eq >= 0) flags.set(name, a.slice(eq + 1));
      // `augur run --named` is a switch, but `augur pick --named <model>` names the model, so there it takes the next word.
      else if (boolean.has(name) && !(name === 'named' && (argv[0] === 'pick' || argv[0] === 'pick-preview'))) flags.set(name, true);
      else { const v = argv[++i]; if (v === undefined) throw new Error(`--${name} needs a value`); flags.set(name, v); }
      const last = flags.get(name);
      if (REPEATABLE.has(name) && typeof last === 'string') repeated.set(name, [...(repeated.get(name) ?? []), last]);
    } else cmd.push(a);
  }
  return { cmd, flags, repeated };
}

function resetAction(rest: string[], provider?: string): ResetAction {
  const [action, value, id, ...extra] = rest;
  if (!action) return { action: 'status', provider };
  if (action === 'set' && value && id) return { action, provider: value, entries: [id, ...extra] };
  if (action === 'week' && (value === 'on' || value === 'off') && !extra.length) return { action, provider: id, on: value === 'on' };
  if (action === 'margin' && value && !extra.length) {
    if (!/^\d+$/.test(value) || !validResetDays(Number(value))) throw new ServiceError('usage', 'Margin must be a nonnegative whole number of days.');
    return { action, provider: id, days: Number(value) };
  }
  throw new ServiceError('usage', 'Use augur resets set, week on or off, margin, or history.');
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const describe = (j: JobRecord) => `${j.id}  ${j.state.padEnd(26)} ${j.route.padEnd(12)} ${new Date(j.createdAt).toISOString().slice(0, 19)}Z${j.replayOf ? `  ${REPLAY_TEXT.link(j.replayOf)}` : ''}${servedText(j.served) ? `  on ${servedText(j.served)}` : ''}${j.startedAt && j.endedAt ? `  ${duration(j)}` : ''}${j.reason ? '  ' + j.reason : ''}${isLive(j.state) ? `${j.stalled ? `  ${JOBS_ACTIVITY_TEXT.stalled}` : ''}${j.lastActivityAt !== undefined ? `  ${JOBS_ACTIVITY_TEXT.age(j.lastActivityAt)}` : ''}${j.activityLine ? `  ${j.activityLine}` : ''}` : ''}`;

export async function main(argv: string[], io: Io): Promise<number> {
  let p: Parsed;
  try { p = parse(argv); } catch (e) { io.err(`${(e as Error).message}\n`); return EXIT_CODES.usage; }
  const json = p.flags.has('json'), [cmd, ...rest] = p.cmd;
  const opt = (n: string) => { const v = p.flags.get(n); return typeof v === 'string' ? v : undefined; };
  const say = (human: string, data: unknown) => io.out(json ? JSON.stringify(data) + '\n' : human + '\n');
  let stamp: Stamp;
  try { stamp = cliStamp(io, opt, cmd === 'run' || cmd === 'code' ? opt('name') : undefined); } catch (error) { io.err(`${(error as Error).message}\n`); return EXIT_CODES.usage; }
  const opts = { stamp, dir: dataDir(io.env), ...(io.env.AUGURD_PIPE ? { pipe: io.env.AUGURD_PIPE } : {}) };
  // With no command at a terminal, `augur` opens the full-screen app; piped or scripted, it prints the help.
  if (!cmd && !p.flags.size && io.interactive) {
    const { runTui } = await import('@augur/tui');
    await runTui({ launch: () => launchService(io.env, opts), opts, env: io.env, login: { state: loginState, enable: () => enableAtLogin(io), disable: disableLogin }, updateAdvice: updateAdvice(installOf(here()).kind), dispatch: { restart: () => restartService(io, opts) } });
    return EXIT_CODES.completed;
  }
  if (!cmd || p.flags.has('help')) { io.out(HELP + '\n'); return cmd ? EXIT_CODES.completed : EXIT_CODES.usage; }

  try {
    switch (cmd) {
      case 'run': return await run(rest, p, io, opts, say, opt, json);
      case 'code': return await code(rest, p, io, opts, say, opt, json);
      case 'smoke': {
        if (rest.length !== 1) { io.err('Use augur smoke <route> [--json].\n'); return EXIT_CODES.usage; }
        const route = need(rest[0], 'route'), parentId = io.env.AUGUR_JOB_ID;
        const result = await call('smoke', {
          route,
          caller: { kind: parentId ? 'job' : 'cli', session: stamp.sessionId, stamp, intent: runsInsideJob(io) ? 'automated' : 'interactive' },
          ...(parentId ? { parent: { jobId: parentId, rootJobId: io.env.AUGUR_ROOT_JOB_ID ?? parentId, depth: 0 } } : {}),
        }, { ...opts, timeoutMs: (SMOKE_EVAL_TIMEOUT_S + 30) * 1000 });
        say(smokeResultLine(result), result);
        return result.status === 'pass' ? EXIT_CODES.completed : result.status === 'not-runnable' ? EXIT_CODES.rejected : EXIT_CODES.failed;
      }
      case 'replay': {
        if (rest.length !== 2) { io.err(REPLAY_TEXT.usage + '\n'); return EXIT_CODES.usage; }
        const parentId = io.env.AUGUR_JOB_ID;
        const res = await call('replay', { job: await executionId(rest[0]!, opts), route: rest[1]!,
          caller: { stamp: opts.stamp, kind: parentId ? 'job' : 'cli', intent: runsInsideJob(io) || io.env.AUGUR_CALLER === 'automated' ? 'automated' : 'interactive',
            ...(parentId ? { label: parentId } : {}), ...(stamp.sessionId ? { session: stamp.sessionId } : {}), ...(io.interactive ? { interactive: true } : {}) },
          ...(parentId ? { parent: { jobId: parentId, rootJobId: io.env.AUGUR_ROOT_JOB_ID ?? parentId, depth: 0 } } : {}),
        }, opts);
        if ('rejected' in res) { io.err(REPLAY_TEXT.rejected(res.rejected.code, res.rejected.reason) + '\n'); if (json) io.out(JSON.stringify(res) + '\n'); return EXIT_CODES.rejected; }
        for (const warning of res.warnings) io.err(REPLAY_TEXT.warning(warning) + '\n');
        say(res.id, res); return EXIT_CODES.completed;
      }
      case 'backlog': return await backlogCmd(rest, p, io, opts, say, opt);
      case 'jobs': {
        if (rest.length && (rest[0] !== 'counts' || rest.length > 1)) throw new Error('Use augur jobs or augur jobs counts.');
        const now = Date.now();
        const filters = { all: p.flags.has('all'), session: opt('session'), origin: opt('origin'), node: opt('node'),
          kind: opt('kind')?.split(','), state: opt('state')?.split(','), running: p.flags.has('running'), root: opt('root'), route: opt('route'),
          from: opt('since'), until: opt('until'), text: opt('text'), limit: opt('limit') === undefined ? 25 : Number(opt('limit')), page: opt('page') };
        const query = ledgerQuery(filters, stamp.sessionId, now);
        if (p.flags.has('refresh')) await call('ledger_refresh', undefined, opts);
        if (rest[0] === 'counts') {
          const counts = await call('ledger_counts', query, opts);
          say(Object.entries(counts).map(([state, n]) => `${state}: ${n}`).join('\n'), counts); return 0;
        }
        const width = io.columns ?? Number(io.env.COLUMNS || process.stdout.columns || 160);
        if (p.flags.has('watch')) { await watchJobs(query, { out: io.out, err: io.err, width, signal: io.signal, tty: io.interactive, page: p => ledgerPage(p, filters, now) }, opts, json); return 0; }
        const [page, counts] = await Promise.all([call('ledger_list', query, opts), call('ledger_counts', query, opts)]);
        const result = ledgerPage(page, filters, now);
        say(renderJobs(result, counts, width), { ...result, counts }); return 0;
      }
      case 'nodes': {
        const nodes = await call('ledger_nodes', undefined, opts);
        say(nodes.map(n => `${n.node}  last poll ${ledgerDate(n.lastSeenAt)}  cursor ${n.cursor}  ${n.unreachableSince !== null ? 'unreachable' : n.lastSeenAt === null ? 'unknown' : 'reachable'}  unreachable since ${ledgerDate(n.unreachableSince)}${n.gap ? `\n  History gap since ${ledgerDate(n.gap.at)}` : ''}`).join('\n') || 'No registered nodes.', nodes); return 0;
      }
      case 'conversations': return await conversationsCmd(p, io, opts, say, opt, json);
      case 'job': {
        const chain = await call('ledger_get', { id: need(rest[0], 'job id') }, opts);
        if (!chain) { io.err('No such job.\n'); return EXIT_CODES.usage; }
        const history = chain.job.kind === 'augur-job' ? (await call('events', { id: chain.job.localId }, opts)).map(({ at, kind }) => ({ at, kind })) : [];
        say(`${ledgerDetail(chain)}${history.length ? `\nHistory:\n${history.map(e => `${ledgerDate(e.at)}  ${e.kind}`).join('\n')}` : ''}`, { ...chain, history }); return 0;
      }
      case 'status': {
        if (!rest[0]) return await statusCmd(p.flags.has('waybar'), io, opts, say);
        const j = await call('status', { id: need(rest[0], 'job id') }, opts);
        if (!j) { io.err('No such job.\n'); return EXIT_CODES.usage; }
        say(describe(j), j); return 0;
      }
      case 'wait': return (await waitFor(await executionId(need(rest[0], 'job id'), opts), opt('timeout') ? Number(opt('timeout')) : null, io, opts, json)).code;
      case 'result': {
        const r = await resultChain(await executionId(need(rest[0], 'job id'), opts), opts);
        if (!r) { io.err('No such job.\n'); return EXIT_CODES.usage; }
        const body = r.chain.length > 1 ? { job: r.job, answer: r.answer, chain: r.chain, retriedAs: r.job.id } : { job: r.job, answer: r.answer };
        const reason = ['failed', 'artifact_validation_failed', 'killed', 'lost'].includes(r.job.state) && r.job.reason ? failureLine(r.job.reason) : null;
        say(`${r.lines.length ? r.lines.join('\n') + '\n' : ''}${reason ? `Reason: ${reason}\n` : ''}${r.answer ?? ''}`, body);
        return isTerminal(r.job.state) ? exitCodeForState(r.job.state) : EXIT_CODES.wait_timeout;
      }
      case 'logs': return await logs(await executionId(need(rest[0], 'job id'), opts), p.flags.has('stderr') ? 'stderr' : 'stdout', p.flags.has('follow'), io, opts);
      case 'ask': {
        const question = rest.join(' ').trim(), wait = Number(opt('timeout') ?? '540'), job = io.env.AUGUR_ASK_JOB;
        if (!question || !(wait >= 0)) { io.err(ASK_TEXT.usage + '\n'); return EXIT_CODES.usage; }
        const request = { question, choices: p.repeated.get('choice') ?? [], ...(job ? { job } : {}) };
        for (const until = Date.now() + wait * 1000; ;) {
          const r = await call('ask', request, opts);
          if (r.state === 'answered') { say(r.answer, r); return EXIT_CODES.completed; }
          if (r.state === 'failed') { io.err(r.reason + '\n'); return EXIT_CODES.failed; }
          if (r.state === 'off') { io.err(ASK_TEXT.off(join(opts.dir, 'config.json')) + '\n'); return EXIT_CODES.usage; }
          if (Date.now() >= until) { say(ASK_TEXT.stillWaiting, r); return EXIT_CODES.wait_timeout; }
          await sleep(Math.min(2000, Math.max(100, until - Date.now())));
        }
      }
      case 'cancel': {
        const r = await call('cancel', { id: await executionId(need(rest[0], 'job id'), opts) }, opts);
        if (!r) { io.err('No such job.\n'); return EXIT_CODES.usage; }
        say(r.ok ? `Cancel requested (${r.state}).` : `Already ${r.state}.`, r); return 0;
      }
      case 'apply': {
        const r = await call('apply', { id: await executionId(need(rest[0], 'job id'), opts), check: p.flags.has('check') }, opts);
        if (!r) { io.err('No such job.\n'); return EXIT_CODES.usage; }
        say(r.output, r); return r.ok ? 0 : EXIT_CODES.failed;
      }
      case 'note-prompt': {
        const session = opt('session') ?? io.env.CLAUDE_CODE_SESSION_ID;
        if (!session) { io.err('Give --session, or run inside a session that sets CLAUDE_CODE_SESSION_ID.' + String.fromCharCode(10)); return EXIT_CODES.usage; }
        const r = await call('human_prompt', { session, text: io.stdin() }, opts);
        if ('error' in r) { io.err(r.error + String.fromCharCode(10)); return EXIT_CODES.failed; }
        say(r.models.join(', ') || 'No models named.', r); return 0;
      }
      case 'note-codex-choice': {
        const r = await call('human_codex_choice', { session: opt('session') ?? '', turn: opt('turn') ?? '', model: io.stdin().trim() }, opts);
        if ('error' in r) { io.err(r.error + String.fromCharCode(10)); return EXIT_CODES.failed; }
        say(r.models.join(', ') || 'No models named.', r); return 0;
      }
      case 'grade': {
        if (p.flags.has('report')) {
          const r = await call('grade_report', rest[0] ? { rubric: rest[0] } : undefined, opts);
          if ('error' in r) { io.err(r.error + String.fromCharCode(10)); return EXIT_CODES.failed; }
          const lines = r.rubrics.map(x => `${x.rubric} v${x.version} (${x.stakes} stakes): ${x.mode}; ${x.grades} graded, ${x.labeled} labelled, ${x.agreeShare === null ? 'no agreement yet' : Math.round(x.agreeShare * 100) + '% agree'} (${x.high} too high, ${x.low} too low)${x.next ? `; next: ${x.next}` : ''}`);
          say([...lines, ...r.problems.map(x => `Cannot use: ${x}`)].join(String.fromCharCode(10)) || 'No rubrics in ~/.augur/rubrics.', r); return 0;
        }
        const text = (name: string, required: boolean) => {
          const v = opt(name);
          if (v === undefined) { if (required) throw new ServiceError('usage', `Give --${name}.`); return undefined; }
          if (!v.startsWith('@')) return v;
          try { return readFileSync(resolve(io.cwd, v.slice(1)), 'utf8'); } catch { throw new ServiceError('usage', `Cannot read ${v.slice(1)}.`); }
        };
        const tier = opt('tier');
        if (tier !== undefined && !DATA_TIERS.includes(tier as DataTier)) { io.err(`--tier is one of ${DATA_TIERS.join(', ')}.
`); return EXIT_CODES.usage; }
        const reference = text('reference', false);
        const r = await call('grade', { rubric: need(rest[0], 'rubric'), task: text('task', true) as string, candidate: text('candidate', true) as string, ...(reference ? { reference } : {}), ...(tier ? { tier: tier as DataTier } : {}) }, opts);
        if ('error' in r) { io.err(r.error + String.fromCharCode(10)); return EXIT_CODES.failed; }
        const dims = Object.entries(r.dims).map(([k, d]) => `  ${k.padEnd(20)} ${d.score.toFixed(2)}${d.spread > 0.2 ? `  (orders differ by ${d.spread.toFixed(2)})` : ''}`);
        say([`Grade ${r.id}: overall ${r.overall.toFixed(2)} on ${r.rubric} v${r.version} (${r.tier} tier, ${r.backend}). Mode ${r.mode}${r.verdict ? `, verdict ${r.verdict}` : ''}${r.audit ? ', flagged for a spot check' : ''}.`, ...dims].join(String.fromCharCode(10)), r); return 0;
      }
      case 'prose': {
        const action = rest[0];
        if (action === 'add') {
          let item: unknown;
          if (opt('file')) { try { item = JSON.parse(readFileSync(resolve(io.cwd, opt('file') as string), 'utf8')); } catch { throw new ServiceError('usage', 'Cannot read prose item JSON.'); } }
          else { const facts = p.repeated.get('fact') ?? (opt('fact') ? [opt('fact') as string] : []); let context: Record<string, unknown> = {}; if (opt('context-file')) { try { context = { before: readFileSync(resolve(io.cwd, opt('context-file') as string), 'utf8') }; } catch { throw new ServiceError('usage', 'Cannot read prose context file.'); } } const dataTier = opt('data'); if (dataTier && !DATA_TIERS.includes(dataTier as DataTier)) throw new ServiceError('usage', `--data is one of ${DATA_TIERS.join(', ')}.`); item = { requester: opt('requester'), repo: opt('repo'), target: opt('target'), kind: opt('kind'), surface: opt('surface'), audience: opt('audience'), voice: opt('voice'), urgency: opt('urgency'), currentText: opt('current-text'), dataTier, mustInclude: p.repeated.get('must-include') ?? (opt('must-include') ? [opt('must-include') as string] : []), mustAvoid: p.repeated.get('must-avoid') ?? (opt('must-avoid') ? [opt('must-avoid') as string] : []), facts: facts.map(text => ({ text, source: 'CLI request' })), context }; }
          const r = await call('prose_add', item as ProseAddParams, opts); if ('error' in (r as object)) { io.err(`${(r as { error: string }).error}\n`); return EXIT_CODES.usage; }
          say(`Added prose item ${(r as { id: string }).id}.`, r); return 0;
        }
        if (action === 'list') { const filter = opt('status'); if (filter && !['queued', 'awaiting-approval', 'running', 'drafted', 'failed'].includes(filter)) throw new ServiceError('usage', 'Unknown prose status filter.'); const r = await call('prose_list', filter ? { status: filter as ProseStatus } : undefined, opts); say((r as Array<{ id: string; status: string; repo: string; target: string }>).map(x => `${x.id}  ${x.status}  ${x.repo}  ${x.target}`).join('\n') || 'No prose items.', r); return 0; }
        if (action === 'status') { const r = await call('prose_status', undefined, opts); const x = r as { counts: Record<string, number>; oldestAgeMs: number | null; due: boolean }; say(`${Object.entries(x.counts).map(([k, v]) => `${k}: ${v}`).join(', ')}; oldest ${x.oldestAgeMs === null ? 'none' : `${Math.floor(x.oldestAgeMs / 3600000)}h`}; ${x.due ? 'run due' : 'not due'}.`, r); return 0; }
        if (action === 'run') { const r = await call('prose_run', { dryRun: p.flags.has('dry-run'), caller: { stamp: opts.stamp, kind: 'cli', label: 'prose-queue', ...(io.interactive ? { interactive: true } : {}) } }, opts); const x = r as { started?: boolean; batchId?: string; reason?: string }; say(x.started ? `Started prose batch ${x.batchId ?? ''}.` : x.reason ?? 'No prose batch started.', r); return 0; }
        if (action === 'approve') { const r = await call('prose_approve', { id: need(rest[1], 'prose item id') }, opts); if ('error' in (r as object)) { io.err(`${(r as { error: string }).error}\n`); return EXIT_CODES.usage; } say(`Approved ${(r as { id: string }).id}.`, r); return 0; }
        throw new ServiceError('usage', 'Use augur prose add, list, status, run or approve.');
      }
      case 'pick': return await pickCmd(io, opts, say, opt, n => p.flags.has(n));
      case 'alias': return await aliasCmd(rest, io, opts, opt, p.flags.has('untested'), say, json);
      case 'roles': return await rolesCmd(rest, io, opt, say, json, n => p.flags.has(n));
      case 'pick-preview': return await pickCmd(io, opts, say, opt, n => p.flags.has(n), true);
      case 'resets': {
        if (rest[0] === 'history' || (!rest.length && opt('limit') !== undefined)) {
          if (rest.length > 1) throw new ServiceError('usage', 'Use augur resets history [--provider <id>] [--limit <n>].');
          const limit = opt('limit') === undefined ? undefined : Number(opt('limit'));
          if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) throw new ServiceError('usage', 'Limit must be a positive integer.');
          const r = await call('resets', { provider: opt('provider'), limit }, opts);
          say(renderResets(r).join('\n'), r); return 0;
        }
        const r = await call('reset_plan', resetAction(rest, opt('provider')), opts);
        say(renderResetStatus(r), r); return 0;
      }
      case 'balance': {
        const r = await call('balance', opt('days') ? { days: Number(opt('days')) } : undefined, opts);
        if ('error' in r) { io.err(r.error + String.fromCharCode(10)); return EXIT_CODES.failed; }
        say(renderReport(r).join(String.fromCharCode(10)), r); return 0;
      }
      case 'gate': {
        if (rest[0] === 'status') {
          const r = await call('gate_status', undefined, opts);
          if ('error' in r) { io.err(r.error + String.fromCharCode(10)); return EXIT_CODES.failed; }
          say([...r.providers.map(x => `${x.provider}: ${x.state}, ${x.gap === null ? 'no weekly window' : `${x.gap} points behind pace`}${x.window ? `; ${x.window}` : ''}; gated ${x.labels.join(', ')}${x.lastApproval ? `; approved ${x.lastApproval}` : ''}`), ...(r.backlog?.awaiting.length ? [`${r.backlog.awaiting.length} premium ${r.backlog.awaiting.length === 1 ? 'task waits' : 'tasks wait'} for your approval: ${r.backlog.awaiting.map(x => x.id).join(', ')}`] : [])].join(String.fromCharCode(10)) || 'No premium gates.', r); return 0;
        }
        if (rest[0] === 'report') {
          const r = await call('gate_report', undefined, opts);
          if ('error' in r) { io.err(r.error + String.fromCharCode(10)); return EXIT_CODES.failed; }
          say(JSON.stringify(r, null, 2), r); return 0;
        }
        if (rest[0] === 'record') {
          const r = await call('gate_record', { kind: opt('kind') ?? '', route: opt('route') ?? '', scope: opt('scope') ?? '', ...(opt('note') ? { note: opt('note') as string } : {}) }, opts);
          if ('error' in r) { io.err(r.error + String.fromCharCode(10)); return EXIT_CODES.usage; }
          say(`Recorded an approval already granted elsewhere for ${opt('route')} (${opt('scope')}); this does not grant permission.`, r); return 0;
        }
        io.err('Use augur gate status, report or record.' + String.fromCharCode(10)); return EXIT_CODES.usage;
      }
      case 'label': {
        if (opt('grade')) {
          const r = await call('grade_label', { id: need(rest[0], 'grade id'), label: opt('grade') as 'agree', ...(opt('note') ? { note: opt('note') as string } : {}) }, opts);
          if ('error' in r) { io.err(r.error + String.fromCharCode(10)); return EXIT_CODES.failed; }
          say(`Recorded: the grade was ${opt('grade')}. Rubric ${r.rubric} is in ${r.mode} mode.`, r); return 0;
        }
        const result = opt('brief');
        if (result !== 'met' && result !== 'partly' && result !== 'missed') { io.err('Give --brief met, partly or missed.' + String.fromCharCode(10)); return EXIT_CODES.usage; }
        const r = await call('label', { id: need(rest[0], 'pick or job id'), result, ...(opt('note') ? { note: opt('note') as string } : {}) }, opts);
        if ('error' in r) { io.err(r.error + String.fromCharCode(10)); return EXIT_CODES.failed; }
        say(`Recorded: the brief was ${result} for pick ${r.pick}${r.job ? `, job ${r.job}` : ''}.`, r); return 0;
      }
      case 'pick-answer': {
        const r = await call('pick_answer', { id: need(rest[0], 'pick id'), model: need(opt('model'), '--model'), ...(opt('why') ? { why: opt('why') as string } : {}) }, opts);
        if ('error' in r) { io.err(r.error + String.fromCharCode(10)); return EXIT_CODES.failed; }
        say(`Recorded: ${r.agreed ? 'the proposal stood' : 'the person chose another route'} for ${r.key}. ${r.agreedOf} of the last ${r.n} answers for it agreed.`, r); return 0;
      }
      case 'pressure': {
        const r = await call('pressure', undefined, opts);
        if (!r) { io.err('Pressure needs policy.json and usage.json.\n'); return EXIT_CODES.failed; }
        say(Object.entries(r.factors).map(([m, f]) => `${m.padEnd(22)} factor ${f.toFixed(2)}`).join('\n') + `\nscarcity ${r.scarcity}`, r); return 0;
      }
      case 'usage': {
        const r = await call('accounting', { limit: opt('limit') ? Number(opt('limit')) : 20 }, opts);
        const rows = Object.entries(r.routes).map(([route, x]) => {
          const t = x.totals, cost = t.costJobs ? `$${t.costUsd.toFixed(t.costUsd < 0.01 ? 5 : 4)} over ${t.costJobs} of ${t.jobs} jobs (${t.byProvenance.reported} reported, ${t.byProvenance.derived} derived, ${t.byProvenance.imputed} imputed)`
            : r.ratedModels.includes(x.model ?? '') ? 'no cost yet' : 'no rate set';
          const b = x.budget, budget = !b ? '' : `; budget per ${b.per}: ${[b.jobs.limit !== null ? `${b.jobs.used} of ${b.jobs.limit} jobs` : '', b.usd.limit !== null ? `$${b.usd.used.toFixed(2)} of $${b.usd.limit}${b.usdUnchecked ? ' (cost unknown)' : ''}` : ''].filter(Boolean).join(', ')}`;
          return `${route.padEnd(14)} ${t.inputTokens.toLocaleString('en-US')} in, ${t.outputTokens.toLocaleString('en-US')} out, ${cost}${budget}`;
        });
        const jobs = r.jobs.map(j => `${j.id}  ${j.route.padEnd(12)} in ${describeFigure(j.accounted.inputTokens, 'tokens')}, out ${describeFigure(j.accounted.outputTokens, 'tokens')}, cost ${describeFigure(j.accounted.costUsd, 'usd')}`);
        const recent = jobs.length ? ['', 'Recent jobs', ...jobs] : [];
        say((rows.length ? [...rows, ...recent] : ['No jobs yet.']).join('\n'), r); return 0;
      }
      case 'update': return await updateCmd(p.flags.has('force'), io, opts, say);
      case 'refresh': {
        await engineCall('refresh', [true], io, { ...opts, timeoutMs: 120_000 });
        say(STATUS_TEXT.refreshed, { ok: true });
        return 0;
      }
      case 'alerts': {
        if (rest[0] === 'dismiss') return await alertsCmd(rest, p.flags.has('all'), io, opts, say);
        const since = opt('since') === undefined ? null : ledgerTime(opt('since')!);
        const alerts = (await call('ledger_alerts', undefined, opts)).filter(a => since === null || a.at >= since);
        say(alerts.map(a => `${ledgerDate(a.at)}  ${a.type}  ${a.jobId}  ${a.summary}`).join('\n') || 'No job alert events.', alerts); return 0;
      }
      case 'profile': return await profileCmd(rest, { dryRun: p.flags.has('dry-run') }, { err: io.err, env: io.env, cwd: io.cwd }, say, new Date(), { addProvider: i => engineCall('addProvider', [i], io, opts) as Promise<ProviderAdded> });
      case 'provider': return await providerCmd(rest, { text: new Map([...p.flags].filter((e): e is [string, string] => typeof e[1] === 'string')), stdin: p.flags.has('stdin'), noKey: p.flags.has('no-key'), dryRun: p.flags.has('dry-run') },
        { ...io, out: io.out }, say, { addProvider: i => engineCall('addProvider', [i], io, opts) as Promise<ProviderAdded>, setProviderKey: (pv, field, value) => engineCall('setProviderKey', [pv, field, value], io, opts).then(() => undefined) });
      case 'share': {
        if (runsInsideJob(io)) throw new ServiceError('usage', 'Share commands are for the owner terminal.');
        return await shareCmd(rest, p.flags, io, say, async input => {
          const shareOpts = { ...opts, timeoutMs: 120000 };
          try { return await call('share', input, shareOpts); }
          catch (error) {
            if (input.action !== 'join' || !(error instanceof ServiceError) || !['no_token', 'unreachable'].includes(error.code)) throw error;
            if (!await launchService(io.env, opts)) throw error;
            return call('share', input, shareOpts);
          }
        });
      }
      case 'key': return await keyCmd(rest, { ...(opt('env') ? { env: opt('env') as string } : {}), stdin: p.flags.has('stdin') }, io, say);
      case 'login': case 'logout': return await loginCmd(rest, { stdin: p.flags.has('stdin') }, io, say, { call: (m, a) => engineCall(m, a, io, opts), sleep, now: () => Date.now() }, cmd === 'logout');
      case 'gateway': return await gatewayCmd(rest, p.flags, opts.dir, io, say);
      case 'web': {
        const settings = loadConfig(opts.dir).web;
        return webCmd(rest, say, { settings, dir: opts.dir, flags: p.flags, token: () => ensureToken(opts.dir, 'web-token'), rotate: () => rotateWebToken(opts.dir), addresses: () => webAddresses(settings), fingerprint: () => { if (settings.tlsCert && settings.tlsKey) { try { return new X509Certificate(readFileSync(settings.tlsCert)).fingerprint256; } catch { return null; } } return webCertFingerprint(opts.dir); } }, io.err);
      }
      case 'claude': return await claudeCmd(rest, io, opts, say);
      case 'routes': { const r = await call('routes', undefined, opts); say(r.map(x => `${x.name.padEnd(14)} ${x.model.padEnd(16)} ${x.adapter}   ${describeCapabilities(x.capabilities)}${x.problem ? `   cannot run: ${x.problem}` : ''}`).join('\n') || 'No routes.', r); return 0; }
      case 'models': return await modelsCmd(rest, io, opts, opt, say);
      case 'test': return await testCmd(need(rest[0], 'route'), p, io, opts, say, json);
      case 'config': {
        if (rest[0] === 'set') {
          // An empty value is a value: it turns askCommand off and clears a text setting.
          const r = setConfigValue(opts.dir, need(rest[1], 'setting'), rest[2] ?? need(rest[2], 'value'));
          if (!r.ok) { io.err(r.error + '\n'); return EXIT_CODES.usage; }
          say(`${rest[1]} is now ${r.value}. A running service reads it when it next starts.`, { setting: rest[1], value: r.value }); return 0;
        }
        const lines = configLines(opts.dir);
        say(lines.map(l => `${l.key.padEnd(20)} ${l.value.padEnd(24)} ${l.value === l.default ? '' : `(default ${l.default}) `}${l.weakens ? '[lowers checks] ' : ''}${l.label}`).join('\n'), lines); return 0;
      }
      case 'service': return await service(rest[0], io, opts, json, p.flags.has('if-idle'), p.flags.has('wait'), opt('timeout') ? Number(opt('timeout')) : 0, p.flags.has('keep-jobs'));
      // The window app's link to the engine; it runs until the app closes its input.
      case 'bridge': return await bridge(stdioBridge(io.env), opts, opt('app-exe'));
      default: io.err(`Unknown command ${cmd}.\n${HELP}\n`); return EXIT_CODES.usage;
    }
  } catch (e) {
    if (e instanceof ServiceError) { io.err(`${e.message}\n`); return e.code === 'usage' ? EXIT_CODES.usage : EXIT_CODES.failed; }
    io.err(`${(e as Error).message}\n`); return EXIT_CODES.usage;
  }
}

type Say = (human: string, data: unknown) => void;

/** The folder this command's own files sit in. */
const here = (): string => dirname(fileURLToPath(import.meta.url));

async function updateCmd(force: boolean, io: Io, opts: Opts, say: Say): Promise<number> {
  const install = installOf(here());
  const current = versionOf(install.dir) ?? SERVICE_VERSION;
  const r = await updateScriptInstall(install, {
    current, platform: process.platform, env: io.env, ...realFetch,
    afterSwap: (dir) => afterUpdate(dir, io, opts),
  }, force);
  if (r.ok) say(r.message, r); else io.err(r.message + '\n');
  return r.ok ? 0 : EXIT_CODES.failed;
}

/** Moves the login entry to the new version, or stops an idle service so the next start uses it. A busy service keeps running the old one. */
async function afterUpdate(newDir: string, io: Io, opts: Opts): Promise<string> {
  const run = (args: string[]) => spawnSync(join(newDir, 'augur'), args, { encoding: 'utf8', env: io.env });
  const login = loginState();
  if (login.supported && login.enabled) return run(['service', 'enable']).status === 0 ? 'The service runs the new version.' : 'Run augur service enable to move the start at login to the new version.';
  const running = await call('ping', undefined, { ...opts, timeoutMs: 1000 }).then(() => true, () => false);
  if (!running) return '';
  return run(['service', 'stop', '--if-idle']).status === 0 ? 'The service starts the new version the next time it is needed.' : 'Jobs are still running, so the service keeps the old version until you run augur service stop and start it again.';
}

/** Returns null when no service is running. It does not start one, because a status bar polls this. */
async function engineState(opts: Opts): Promise<EngineState | null> {
  try { return (await call('engine_state', undefined, opts)).state as EngineState; }
  catch (e) { if (e instanceof ServiceError && (e.code === 'unreachable' || e.code === 'no_token')) return null; throw e; }
}

/** A command that changes the engine. The service is started first when it is not running. */
async function engineCall(method: string, args: unknown[], io: Io, opts: Opts): Promise<unknown> {
  const up = await call('ping', undefined, { ...opts, timeoutMs: 1000 }).then(() => true, () => false);
  if (!up && !await launchService(io.env, opts)) throw new Error('The service did not start. See service.log in its data folder.');
  try { return await call('engine_call', { method, args }, opts); }
  catch (e) {
    // A service started before an update does not know the newer commands.
    if (/^Unknown engine command/.test((e as Error).message)) throw new Error(`The running service is older than this command and does not know ${method}. Run augur service stop, then try again; the service starts its new version on the next call.`);
    throw e;
  }
}

async function statusCmd(waybar: boolean, io: Io, opts: Opts, say: Say): Promise<number> {
  const s = await engineState(opts);
  if (!s) {
    if (waybar) { io.out(JSON.stringify({ text: 'Augur off', tooltip: STATUS_TEXT.noService, class: 'off' }) + '\n'); return 0; }
    io.err(STATUS_TEXT.noService + '\n'); return EXIT_CODES.failed;
  }
  const line = statusLine(s.config, s.snapshot, feedFor(s.feed, 'augur'), Date.now());
  if (waybar) io.out(JSON.stringify({ text: line.text, tooltip: line.tooltip, class: line.level }) + '\n');
  else say(line.text, line);
  return 0;
}

async function alertsCmd(rest: string[], all: boolean, io: Io, opts: Opts, say: Say): Promise<number> {
  const s = await engineState(opts);
  if (!s) { io.err(STATUS_TEXT.noService + '\n'); return EXIT_CODES.failed; }
  const list = [...feedFor(s.feed, 'augur')].sort((a, b) => b.raisedAt.localeCompare(a.raisedAt));
  if (rest[0] !== 'dismiss') {
    say(list.map(a => `${a.id.padEnd(28)} ${a.severity.padEnd(5)} ${a.title}`).join('\n') || STATUS_TEXT.noAlerts, list); return 0;
  }
  const ids = all ? list.map(a => a.id) : list.filter(a => a.id === rest[1]).map(a => a.id);
  if (!all) need(rest[1], 'alert id');
  if (!ids.length) { io.err(STATUS_TEXT.dismissNone + '\n'); return EXIT_CODES.usage; }
  await engineCall('dismiss', [ids], io, opts);
  say(STATUS_TEXT.dismissed(ids.length), { dismissed: ids }); return 0;
}

async function claudeCmd(rest: string[], io: Io, opts: Opts, say: Say): Promise<number> {
  const [action, target] = rest;
  if (action === 'hook' && target === 'subagent') {
    // Claude Code reads this command's output as JSON, so nothing else is ever printed and the exit code is always 0.
    io.out(await subagentHook(io.stdin(), io.env, {
      balance: async () => { const r = await call('balance', undefined, opts); return 'error' in r ? null : { stance: r.claude.stance, lean: r.claude.lean }; },
      pick: async (task, session) => { const r = await call('pick', { task, fits: {}, ...(session ? { session } : {}) }, opts); return 'error' in r ? null : { pick: r.pick, reason: r.reason, routes: r.pick ? r.routes[r.pick] ?? [] : [] }; },
    }));
    return EXIT_CODES.completed;
  }
  if (action === 'status') {
    const c = (await engineState(opts))?.claude ?? null;
    if (!c) { io.err(STATUS_TEXT.noService + '\n'); return EXIT_CODES.failed; }
    say(`Claude Code: ${c.code ? `installed (version ${c.code})` : 'not installed'}\nClaude Desktop: ${c.desktopPossible ? (c.desktop ? 'installed' : 'not installed') : 'not found on this computer'}`, c); return 0;
  }
  if ((action !== 'install' && action !== 'remove') || (target !== 'code' && target !== 'desktop')) { io.err('Use augur claude status, or augur claude install|remove code|desktop.\n'); return EXIT_CODES.usage; }
  await engineCall('setClaude', [target, action === 'install'], io, opts);
  const s = await engineState(opts);
  if (s?.claudeError) { io.err(s.claudeError + '\n'); return EXIT_CODES.failed; }
  say(`Claude ${target === 'code' ? 'Code' : 'Desktop'}: ${action === 'install' ? 'installed' : 'removed'}.`, { target, installed: action === 'install' }); return 0;
}

function need(v: string | undefined, what: string): string { if (!v) throw new Error(`Missing ${what}.`); return v; }

function readOwnerPolicy(home = augurHome()): Record<string, unknown> | null {
  try { const value: unknown = JSON.parse(readFileSync(join(home, 'policy.json'), 'utf8')); return typeof value === 'object' && value !== null ? value as Record<string, unknown> : null; } catch { return null; }
}

async function modelsCmd(rest: string[], io: Io, opts: Opts, opt: (n: string) => string | undefined, say: Say): Promise<number> {
  if (rest[0] === 'accept') {
    if (runsInsideJob(io)) { io.err('Only the owner can accept a Cogitator offer.\n'); return EXIT_CODES.rejected; }
    const id = need(rest[1], 'Cogitator id'), name = opt('name') ?? `cogitator-${id.toLowerCase().replace(/[^a-z0-9_-]/g, '-')}`;
    const result = await call('fleet_accept', { id, name }, opts);
    say(result.text, result); return result.ok ? EXIT_CODES.completed : EXIT_CODES.rejected;
  }
  if (rest.length && rest[0] !== 'list') { io.err('Use augur models or augur models accept <id> [--name <route>].\n'); return EXIT_CODES.usage; }
  const home = augurHome(io.env), policy = readOwnerPolicy(home);
  let snapshot: Snapshot | null = null;
  try { snapshot = JSON.parse(readFileSync(join(home, 'usage.json'), 'utf8')) as Snapshot; } catch { /* no reading yet */ }
  const reading = fleetOf(snapshot);
  if (!reading) { say('No Cogitator fleet reading. Enable Cogitator in Settings and refresh.', { cogitator: [], offers: [] }); return EXIT_CODES.completed; }
  const routes = await call('routes', undefined, opts);
  const providers = policy?.providers as Record<string, { models?: Record<string, { id: string }> }> | undefined;
  const models = Object.entries(providers?.cogitator?.models ?? {}).map(([label, model]) => ({ label, id: model.id }));
  const catalog = fleetCatalog(reading.fleet), offers = fleetOffers(reading.fleet, models, routes.map(route => route.model));
  const lines = catalog.map(entry => `${entry.label} (${entry.role ? 'role' : 'model'}): ${(entry.uses ?? []).join(', ') || 'uses unknown'}${entry.chain ? `; chain: ${entry.chain.join(' -> ')}` : ''}; ${entry.strengths ?? 'strengths unknown'} ${entry.limits ?? 'limits unknown'}`);
  say([`Cogitator fleet read ${reading.fetchedAt}${reading.stale ? ' (stale)' : ''}:`, ...lines, ...offers.map(offer => `Offer: ${offer.id}. Accept with augur models accept ${offer.id}; new entries require confirmation in Model rules.`)].join('\n'), { cogitator: catalog, offers, fetchedAt: reading.fetchedAt, stale: reading.stale });
  return EXIT_CODES.completed;
}

function ownerEdit(field: string, provider: string, model: string, value: unknown, home = augurHome()): void {
  const at = new Date().toISOString();
  const id = `${at}-${process.pid}-${Math.random().toString(16).slice(2)}`;
  appendPolicyEdits(JSON.stringify({ id, at, by: 'augur owner', provider, model, field, value }) + '\n', home);
}

async function aliasCmd(rest: string[], io: Io, opts: Opts, opt: (n: string) => string | undefined, untested: boolean, say: (h: string, d: unknown) => void, json: boolean): Promise<number> {
  const home = augurHome(io.env), action = rest[0], policy = readOwnerPolicy(home);
  const providers = policy && typeof policy.providers === 'object' && policy.providers !== null ? policy.providers as Record<string, Record<string, unknown>> : {};
  const models = Object.entries(providers).flatMap(([provider, p]) => Object.entries((p.models ?? {}) as Record<string, Record<string, unknown>>).map(([label, model]) => ({ provider, label, model })));
  if (action === 'list') {
    const state = (() => { try { return JSON.parse(readFileSync(join(home, 'alias-refresh.json'), 'utf8')) as Record<string, unknown>; } catch { return {}; } })();
    const offers = readAliasOffers(home), flags = readAliasFlags(home);
    const rows = models.filter(x => x.model.series).map(x => ({ label: x.label, provider: x.provider, id: x.model.id, series: x.model.series, refresh: state[x.label] ?? null, offer: offers.find(o => o.label === x.label) ?? null, flag: flags.find(f => f.label === x.label) ?? null }));
    say(rows.map(x => `${x.label}  ${JSON.stringify(x.series)}  ${String(x.id)}  refresh=${JSON.stringify(x.refresh)}  offer=${JSON.stringify(x.offer)}  flag=${JSON.stringify(x.flag)}`).join('\n') || 'No aliases.', { aliases: rows }); return 0;
  }
  if (action === 'init') {
    const rows = models.map(x => ({ label: x.label, kind: 'llm', pattern: String(x.model.id ?? '').replace(/\d+(?:\.\d+)*/g, '*') }));
    say(rows.map(x => `${x.label} --kind ${x.kind} --pattern ${x.pattern}`).join('\n') || 'No models.', { proposed: rows, written: false }); return 0;
  }
  if (action === 'set') {
    const label = need(rest[1], 'label'), found = models.filter(x => x.label === label);
    const kind = opt('kind'), pattern = opt('pattern');
    if (found.length !== 1 || !['llm', 'image', 'speech', 'embed'].includes(kind ?? '') || !pattern || pattern.length > 200 || !/^[A-Za-z0-9._/:*?-]+$/.test(pattern)) { io.err('Give an existing label, --kind llm|image|speech|embed, and a glob --pattern using letters, digits, dot, dash, underscore, slash, colon, * and ?.\n'); return EXIT_CODES.usage; }
    ownerEdit('series', found[0]!.provider, label, { kind, pattern }, home);
    say(`Series edit for ${label} is waiting for owner acceptance.`, { label, kind, pattern, status: 'needs-owner' }); return 0;
  }
  if (action === 'refresh') {
    const result = await call('alias_refresh', { ...(opt('label') ? { label: opt('label') } : {}) }, opts) as AliasRefreshResult;
    say(`Alias refresh completed: ${result.offers.length} offer(s), ${result.flags.length} embedding flag(s).${result.noListing.length ? ` No listing: ${result.noListing.join(', ')}.` : ''}`, result); return 0;
  }
  if (action === 'accept' || action === 'reject') {
    const result = settleAliasOffer(home, need(rest[1], 'offer id'), action === 'accept', new Date(), dataDir(io.env), untested);
    if (!result.ok) { io.err(result.error + '\n'); return EXIT_CODES.failed; }
    say(action === 'accept' ? `Alias offer queued for the app: ${result.offer.label}; it applies within a minute.${result.warnings?.length ? ` ${result.warnings.join('. ')}.` : ''}` : `Alias offer rejected: ${result.offer.label}.`, result); return 0;
  }
  io.err('Use augur alias list, init, refresh, accept <offer id>, reject <offer id>, or set <label> --kind <kind> --pattern <glob>.\n'); return EXIT_CODES.usage;
}

async function rolesCmd(rest: string[], io: Io, opt: (n: string) => string | undefined, say: (h: string, d: unknown) => void, json: boolean, flag: (n: string) => boolean): Promise<number> {
  const home = augurHome(io.env), action = rest[0], policy = readOwnerPolicy(home), roles = policy && typeof policy.roles === 'object' && policy.roles !== null ? policy.roles as Record<string, Record<string, unknown>> : {};
  if (!action) {
    const rows = Object.entries(roles).map(([name, role]) => ({ name, activity: role.activity, callerChooses: role.callerChooses, candidates: ((role.candidates as string[]) ?? []).map(label => {
      const model = Object.values((policy?.providers ?? {}) as Record<string, Record<string, unknown>>).map(p => (p.models as Record<string, Record<string, unknown>>)[label]).find(Boolean);
      return { label, tier: model?.dataTier ?? 'unknown', pause: model?.pause ?? null, askFirst: model?.askFirst === true };
    }) }));
    say(rows.map(r => `${r.name} (${String(r.activity)}): ${JSON.stringify(r.candidates)}${r.callerChooses ? ' caller chooses' : ''}`).join('\n') || 'No roles.', { roles: rows }); return 0;
  }
  if (action === 'set') {
    const name = need(rest[1], 'role name'), activity = opt('activity'), candidates = (opt('candidates') ?? '').split(',').map(x => x.trim()).filter(Boolean);
    if (!activity || !ACTIVITIES.includes(activity as ActivityId) || !candidates.length) { io.err('Give --activity and comma-separated --candidates labels.\n'); return EXIT_CODES.usage; }
    ownerEdit('role', '', name, { activity, candidates, callerChooses: flag('caller-chooses') }, home);
    say(`Role edit for ${name} is waiting for owner acceptance.`, { name, activity, candidates, callerChooses: flag('caller-chooses'), status: 'needs-owner' }); return 0;
  }
  if (action === 'remove') {
    const name = need(rest[1], 'role name');
    ownerEdit('role', '', name, null, home);
    say(`Role removal for ${name} is waiting for owner acceptance.`, { name, status: 'needs-owner' }); return 0;
  }
  io.err('Use augur roles, set <name>, or remove <name>.\n'); return EXIT_CODES.usage;
}

async function conversationsCmd(p: Parsed, io: Io, opts: Opts, say: (h: string, d: unknown) => void, opt: (n: string) => string | undefined, json: boolean): Promise<number> {
  const name = opt('forget');
  if (name) {
    const r = await call('forget_conversation', { name }, opts);
    if (!r.forgotten) { io.err(`${r.reason ?? `No conversation named ${name}.`}\n`); if (json) io.out(JSON.stringify(r) + '\n'); return EXIT_CODES.usage; }
    say(`Forgot conversation ${name}.`, r); return 0;
  }
  const list = await call('conversations', undefined, opts);
  say(list.map(conversationLine).join('\n') || 'No conversations.', list); return 0;
}

const conversationLine = (c: Conversation) => `${c.name}  ${c.route}  ${c.adapter}  ${c.turns}  ${new Date(c.lastUsedAt).toISOString().slice(0, 19)}Z`;
function cliStamp(io: Io, opt: (name: string) => string | undefined, name: string | undefined): Stamp {
  const stamp = stampFromEnv({ AUGUR_SESSION: opt('session') ?? io.env.AUGUR_SESSION ?? io.env.CLAUDE_CODE_SESSION_ID, AUGUR_SESSION_TITLE: opt('session-title') ?? io.env.AUGUR_SESSION_TITLE,
    AUGUR_ORIGIN: opt('origin') ?? io.env.AUGUR_ORIGIN, AUGUR_SUMMARY: opt('summary') ?? io.env.AUGUR_SUMMARY, AUGUR_NAME: name ?? io.env.AUGUR_NAME }, 'cli');
  const result = { ...stamp, originLabel: 'augur', host: hostname(), pid: process.pid, parentPid: process.ppid };
  if (!validStamp(result)) throw new ServiceError('usage', 'The job stamp is invalid.');
  return result;
}

type Opts = { dir: string; pipe?: string; timeoutMs?: number; stamp?: Stamp };

/** Best effort: a job's environment carries markers the service wrote. A process that clears them still holds the owner token, which is outside this trust model. */
function runsInsideJob(io: Io): boolean { return !!io.env.AUGUR_IN_JOB || !!io.env.AUGUR_JOB_ID || io.env.AUGUR_CALLER === 'automated'; }

async function backlogCmd(rest: string[], p: Parsed, io: Io, opts: Opts, say: (h: string, d: unknown) => void, opt: (n: string) => string | undefined): Promise<number> {
  const action = rest[0];
  // Best effort: a process that clears its environment still holds the owner token, which is outside this trust model.
  const insideJob = runsInsideJob(io);
  if (insideJob && (action === 'run' || action === 'drop' || action === 'approve')) { io.err(`augur backlog ${action} is for the owner's own terminal, not for a job.
`); return EXIT_CODES.usage; }
  if (action === 'add') {
    let item: unknown;
    if (opt('file')) {
      try { item = JSON.parse(readFileSync(resolve(io.cwd, opt('file') as string), 'utf8')); } catch { io.err('The backlog item file could not be read as JSON.\n'); return EXIT_CODES.usage; }
    } else {
      const required = ['requester', 'repo', 'task', 'activity', 'data', 'route', 'cwd', 'tools', 'output'];
      const missing = required.filter(k => opt(k) === undefined);
      if ((!opt('prompt') && !opt('prompt-file')) || (opt('prompt') && opt('prompt-file')) || missing.length) { io.err(`Give ${missing.map(k => `--${k}`).join(', ')}${missing.length ? ' and ' : ''}exactly one of --prompt and --prompt-file.\n`); return EXIT_CODES.usage; }
      let prompt: { text?: string; file?: string };
      if (opt('prompt-file')) prompt = { file: resolve(io.cwd, opt('prompt-file') as string) }; else prompt = { text: opt('prompt') as string };
      item = Object.fromEntries([...required.map(k => [k, k === 'cwd' ? resolve(io.cwd, opt(k) as string) : opt(k)]), ['prompt', prompt], ...(opt('estimate') ? [['estimate', Number(opt('estimate'))]] : []), ...(opt('deadline') ? [['deadline', opt('deadline')]] : [])]);
    }
    const r = await call('backlog_add', { item }, insideJob ? { ...opts, role: 'agent' } : opts);
    if ('error' in (r as object)) { io.err(`${(r as { error: string }).error}\n`); return EXIT_CODES.usage; }
    say(`Added backlog item ${(r as { id: string }).id}${insideJob ? ' as agent; it awaits owner approval' : ''}.`, r); return 0;
  }
  if (action === 'list') {
    const r = await call('backlog_list', opt('status') ? { status: opt('status') } : undefined, opts);
    say((r as Array<Record<string, unknown>>).map(backlogLine).join('\n') || 'No backlog items.', r); return 0;
  }
  if (action === 'status') {
    const r = await call('backlog_status', undefined, opts);
    const status = r as { counts: unknown; items: Array<Record<string, unknown>>; fitting: unknown; nextWindow: unknown };
    say(`${JSON.stringify(status.counts)}\n${status.items.map(backlogLine).join('\n') || 'No backlog items.'}\nFitting: ${JSON.stringify(status.fitting)}\nNext window: ${JSON.stringify(status.nextWindow)}`, r as unknown); return 0;
  }
  if (action === 'run') {
    const r = await call('backlog_run', { dryRun: p.flags.has('dry-run') }, opts);
    const x = r as { candidates: string[]; released: string[]; wouldExpire?: string[]; wouldFail?: Array<{ id: string; reason: string }>; wouldHold?: Array<{ id: string; reason: string }> };
    say(p.flags.has('dry-run') ? `Would release: ${x.candidates.join(', ') || 'none'}. Would hold: ${x.wouldHold?.map(row => `${row.id} (${row.reason})`).join(', ') || 'none'}. Would expire: ${x.wouldExpire?.join(', ') || 'none'}. Would fail: ${x.wouldFail?.map(row => `${row.id} (${row.reason})`).join(', ') || 'none'}.` : `Released: ${x.released.join(', ') || 'none'}.`, r); return 0;
  }
  if (action === 'drop') {
    const r = await call('backlog_drop', { id: need(rest[1], 'backlog item id') }, opts);
    say((r as { dropped: boolean }).dropped ? `Dropped ${rest[1]}.` : `No backlog item ${rest[1]}.`, r); return (r as { dropped: boolean }).dropped ? 0 : EXIT_CODES.usage;
  }
  if (action === 'approve') {
    const before = await call('backlog_list', undefined, opts) as Array<Record<string, unknown>>;
    const pending = before.find(x => x.id === rest[1]);
    if (!p.flags.has('yes')) {
      if (!pending) { io.err(`No backlog item ${rest[1]}.\n`); return EXIT_CODES.usage; }
      const text = (pending.prompt as { text?: string } | undefined)?.text;
      say(`${backlogLine(pending)}${text === undefined ? '' : `\nPrompt text: ${text.length > 600 ? `${text.slice(0, 600)}... (${text.length} chars)` : text}`}\nRun again with --yes to approve.`, pending); return 0;
    }
    const r = await call('backlog_approve', { id: need(rest[1], 'backlog item id') }, opts);
    if ('error' in (r as object)) { io.err(`${(r as { error: string }).error}\n`); return EXIT_CODES.usage; }
    say(`Approved backlog item:\n${backlogLine(r as Record<string, unknown>)}`, r); return 0;
  }
  io.err('Use augur backlog add, list, status, run, approve or drop.\n'); return EXIT_CODES.usage;
}

function backlogLine(x: Record<string, unknown>): string {
  const prompt = x.prompt as { file?: string; text?: string } | undefined;
  const source = prompt?.file ? `file ${prompt.file}` : `inline ${prompt?.text?.length ?? 0} chars`;
  const log = Array.isArray(x.statusLog) ? (x.statusLog as Array<{ at?: string; status?: string; note?: string }>).slice(-5).map(row => `${row.at ?? ''} ${row.status ?? ''} ${row.note ?? ''}`).join(' | ') : '';
  return `${x.id}  ${x.author}  ${x.status}  ${x.route}  activity=${x.activity} requester=${x.requester} repo=${x.repo}  data=${x.data} tools=${x.tools} output=${x.output} cwd=${x.cwd} prompt=${source} estimate=${x.estimate ?? 1} deadline=${x.deadline ?? 'none'}  ${x.task}${log ? `\nStatus log: ${log}` : ''}`;
}

function promptText(io: Io, opt: (n: string) => string | undefined): string | null {
  const pf = opt('prompt-file'), text = opt('prompt');
  if ((pf === undefined) === (text === undefined)) { io.err('Give the prompt with --prompt <text> or --prompt-file <file|->.\n'); return null; }
  // The CLI is the person's own process, so it reads the prompt file itself and sends the text. The service reads a prompt file only from inside the job's folder.
  if (pf === undefined) return text as string;
  if (pf === '-') return io.stdin();
  try { return readFileSync(resolve(io.cwd, pf), 'utf8'); } catch { io.err(`The prompt file ${pf} could not be read.\n`); return null; }
}

async function code(rest: string[], p: Parsed, io: Io, opts: Opts, say: (h: string, d: unknown) => void, opt: (n: string) => string | undefined, json: boolean): Promise<number> {
  const dataTier = opt('data') as DataTier, intent = runsInsideJob(io) ? 'automated' : opt('caller') ?? io.env.AUGUR_CALLER ?? 'interactive';
  if (rest.length || !DATA_TIERS.includes(dataTier) || (intent !== 'interactive' && intent !== 'automated')) {
    io.err('Use augur code --data <public|internal|sensitive|regulated> --prompt <text> or --prompt-file <file|->.\n');
    return EXIT_CODES.usage;
  }
  const prompt = promptText(io, opt);
  if (prompt === null) return EXIT_CODES.usage;
  const routes = Object.fromEntries(['plan', 'code', 'review'].flatMap(stage => {
    const route = opt(`${stage}-route`);
    return route === undefined ? [] : [[stage, route]];
  }));
  const parentId = io.env.AUGUR_JOB_ID;
  const res = await call('code', { prompt, dataTier, cwd: resolve(io.cwd, opt('cwd') ?? '.'), stamp: opts.stamp,
    ...(Object.keys(routes).length ? { routes } : {}),
    caller: { kind: parentId ? 'job' : 'cli', intent, session: opts.stamp?.sessionId },
    ...(parentId ? { parent: { jobId: parentId, rootJobId: io.env.AUGUR_ROOT_JOB_ID ?? parentId, depth: 0 } } : {}) }, opts);
  if ('rejected' in res) { io.err(`Rejected (${res.rejected.code}): ${res.rejected.reason}\n`); if (json) io.out(JSON.stringify(res) + '\n'); return EXIT_CODES.rejected; }
  if (!p.flags.has('wait')) { say(res.id, res); return EXIT_CODES.completed; }
  const w = await waitFor(res.id, null, io, opts, json, true);
  if (w.code === EXIT_CODES.wait_timeout || w.code === EXIT_CODES.usage) return w.code;
  const result = await call('result', { id: res.id }, opts);
  if (result) {
    if (!json && result.job.reason) io.err(failureLine(result.job.reason) + '\n');
    say([`Coding workflow ${res.id}: ${result.job.state}.`, result.answer, result.job.patch ? `Run augur apply ${res.id} to apply the reviewed patch.` : null].filter(Boolean).join('\n'), result);
  }
  return w.code;
}

async function run(rest: string[], p: Parsed, io: Io, opts: Opts, say: (h: string, d: unknown) => void, opt: (n: string) => string | undefined, json: boolean): Promise<number> {
  if (p.flags.has('released')) { io.err('--released is set only by the service runner.\n'); return EXIT_CODES.usage; }
  const route = need(rest[0], 'route'), text = promptText(io, opt);
  if (text === null) return EXIT_CODES.usage;
  // What the work is and how sensitive its data is decide which models may see it, so neither has a default. Tools and output default to the least authority.
  if (opt('activity') === undefined || opt('data') === undefined) { io.err('Give --activity and --data. The data tier decides which models may see the task, so it is never assumed.\n'); return EXIT_CODES.usage; }
  const pick = <T extends string>(name: string, list: readonly T[], d: T): T | null => { const v = (opt(name) ?? d) as T; return list.includes(v) ? v : null; };
  const activity = pick('activity', ACTIVITIES, 'research'), dataTier = pick('data', DATA_TIERS, 'regulated'), tools = pick('tools', TOOL_TIERS, 'read'), output = pick('output', OUTPUT_MODES, 'text_only');
  if (!activity || !dataTier || !tools || !output) { io.err('One of --activity, --data, --tools or --output is not a known value.\n'); return EXIT_CODES.usage; }
  const runtime = opt('runtime') === undefined ? undefined : pick('runtime', JOB_RUNTIMES, 'harnessed');
  if (runtime === null) { io.err('Choose harnessed or bare for --runtime.\n'); return EXIT_CODES.usage; }
  const effort = opt('effort');
  let schema: Record<string, unknown> | undefined;
  if (opt('schema') !== undefined) {
    try {
      const bytes = readFileSync(resolve(io.cwd, opt('schema') as string));
      if (bytes.length > MAX_SCHEMA_BYTES) throw new Error('Schema is larger than 64 KB. Use a smaller schema.');
      schema = JSON.parse(bytes.toString('utf8')) as Record<string, unknown>;
    } catch (e) { io.err(`Could not read the schema file as JSON: ${(e as Error).message}. Check the file path and make sure the file holds valid JSON.\n`); return EXIT_CODES.usage; }
  }
  const badOptions = validateRunOptions({ effort, schema });
  if (badOptions) { io.err(`${badOptions}\n`); return EXIT_CODES.usage; }
  const parentId = io.env.AUGUR_JOB_ID;
  const allow = (opt('allow') ?? '').split(',').map(x => x.trim()).filter(Boolean) as Array<'unpicked' | 'exhausted'>;
  if (allow.some(x => x !== 'unpicked' && x !== 'exhausted')) { io.err('--allow takes unpicked, exhausted, or both.\n'); return EXIT_CODES.usage; }
  const packs = opt('pack')?.split(',').map(s => s.trim()).filter(Boolean);
  // An attachment path is relative to where the person is standing, so it is made absolute here.
  const attach = (p.repeated.get('attach') ?? []).map(f => resolve(io.cwd, f));
  const caller = runsInsideJob(io) ? 'automated' : opt('caller') ?? io.env.AUGUR_CALLER ?? 'interactive';
  if (caller !== 'interactive' && caller !== 'automated') { io.err('--caller is interactive or automated.\n'); return EXIT_CODES.usage; }
  if (runsInsideJob(io) && allow.includes('unpicked')) { io.err('--allow unpicked is for the owner\'s own terminal, not for a job.\n'); return EXIT_CODES.usage; }
  const project = opt('project') ?? io.env.AUGUR_PROJECT;
  const scheduleKey = io.env.AUGUR_BROWSER_SCHEDULE_KEY;
  const scheduleName = io.env.AUGUR_BROWSER_SCHEDULE_NAME?.trim();
  const scopedBrowser = scheduleKey !== undefined || scheduleName !== undefined;
  if (scopedBrowser && (io.env.AUGUR_IN_JOB || parentId || caller !== 'automated' ||
      !scheduleName || !/^[\x20-\x7e]{1,80}$/.test(scheduleName) || !scheduleKey || !/^[a-f0-9]{64}$/i.test(scheduleKey))) {
    io.err('Invalid scheduled browser settings. Set both AUGUR_BROWSER_SCHEDULE_NAME and AUGUR_BROWSER_SCHEDULE_KEY, use a key of 64 hex characters, and pass them only to a top-level augur run with --caller automated.\n');
    return EXIT_CODES.usage;
  }
  const browserSchedule = scopedBrowser ? {
    name: scheduleName!,
    proof: createHash('sha256').update(Buffer.from(scheduleKey!, 'hex')).digest('hex'),
  } : undefined;
  const req: JobRequest = {
    stamp: opts.stamp,
    ...(browserSchedule ? { browserSchedule } : {}),
    route, activity: activity as ActivityId, dataTier: dataTier as DataTier, tools: tools as ToolTier, output: output as OutputMode, cwd: resolve(io.cwd, opt('cwd') ?? '.'),
    ...(runtime ? { runtime } : {}),
    prompt: { text }, ...(effort !== undefined ? { effort } : {}), ...(schema !== undefined ? { schema } : {}),
    ...(p.flags.has('keep-prompt') ? { persistPrompt: true } : {}),
    ...(opt('expect-file') ? { expectFile: opt('expect-file') as string } : {}), ...(opt('timeout') ? { timeoutS: Number(opt('timeout')) } : {}),
    ...(p.flags.has('named') ? { named: true } : {}), ...(attach.length ? { attach } : {}), ...(p.flags.has('urgent') ? { urgent: true } : {}),
    caller: { kind: parentId ? 'job' : 'cli', intent: caller, ...(project ? { project } : {}), ...(parentId ? { label: parentId } : {}), ...((opts.stamp?.sessionId ?? io.env.CLAUDE_CODE_SESSION_ID) ? { session: opts.stamp?.sessionId ?? io.env.CLAUDE_CODE_SESSION_ID } : {}), ...(io.interactive ? { interactive: true } : {}) },
    ...(allow.length ? { allow } : {}), ...(p.flags.has('no-failover') ? { failover: false } : p.flags.has('failover') ? { failover: true } : {}),
    ...(packs?.length ? { packs } : {}), ...(p.flags.has('no-charter') ? { noCharter: true } : {}), ...(opt('conversation') ? { conversation: opt('conversation') } : {}),
    ...(parentId ? { parent: { jobId: parentId, rootJobId: io.env.AUGUR_ROOT_JOB_ID ?? parentId, depth: 0 } } : {}),
  };
  const res = await call('submit', req, opts);
  if ('rejected' in res) { io.err(`Rejected (${res.rejected.code}): ${res.rejected.reason}\n`); if (json) io.out(JSON.stringify(res) + '\n'); return EXIT_CODES.rejected; }
  for (const w of res.warnings) io.err(`Warning: ${w}\n`);
  if (!p.flags.has('wait')) { say(res.id, res); return EXIT_CODES.completed; }
  const w = await waitFor(res.id, null, io, opts, json, true, req.timeoutS ? req.timeoutS + 60 : null);
  if (w.code === EXIT_CODES.wait_timeout || w.code === EXIT_CODES.usage) return w.code;
  const r = await call('result', { id: w.id }, opts);
  if (r && !json) {
    if (r.job.reason && r.job.state === 'failed') io.err(failureLine(r.job.reason) + '\n');
    if (r.job.warnings?.includes(SHARE_BACKUP_NOTICE)) io.err(SHARE_BACKUP_NOTICE + '\n');
  }
  if (r) io.out(json ? JSON.stringify(w.chain.length > 1 ? { ...r, chain: w.chain, retriedAs: w.id } : r) + '\n' : (r.answer ?? '') + (r.answer?.endsWith('\n') ? '' : '\n'));
  return w.code;
}

/**
 * Sends one fixed prompt through a route, from an empty folder, as public read-only text. It answers whether the route can run at all: the harness starts,
 * the model answers, and the rules allow this model to do so. It skips the pick check, since nobody chose this model for a task.
 */
async function testCmd(route: string, p: Parsed, io: Io, opts: Opts, say: (h: string, d: unknown) => void, json: boolean): Promise<number> {
  const base = {
    route, dataTier: 'public' as const, tools: 'read' as const, output: 'text_only' as const, cwd: mkdtempSync(join(tmpdir(), 'augur-route-test-')), timeoutS: 120,
    prompt: { text: 'Reply with the single word ok and nothing else.' }, caller: { kind: 'cli' as const, label: 'route test' }, allow: ['unpicked' as const],
  };
  // The rules decide what a model may do, so the test uses the first activity they allow it. A refusal costs nothing, since no job starts.
  let res: Awaited<ReturnType<typeof call<'submit'>>> | null = null;
  for (const activity of ACTIVITIES) {
    res = await call('submit', { ...base, activity }, opts);
    if (!('rejected' in res) || res.rejected.code !== 'activity_not_permitted') break;
  }
  if (!res) return EXIT_CODES.failed;
  if ('rejected' in res) { io.err(`Rejected (${res.rejected.code}): ${res.rejected.reason}\n`); if (json) io.out(JSON.stringify(res) + '\n'); return EXIT_CODES.rejected; }
  if (!p.flags.has('wait')) { say(res.id, res); return EXIT_CODES.completed; }
  const w = await waitFor(res.id, 180, io, opts, json, true);
  if (w.code === EXIT_CODES.wait_timeout || w.code === EXIT_CODES.usage) return w.code;
  const r = await call('result', { id: w.id }, opts);
  if (r) io.out(json ? JSON.stringify(w.chain.length > 1 ? { ...r, chain: w.chain, retriedAs: w.id } : r) + '\n' : (r.answer ?? '') + '\n');
  return w.code;
}

async function pickCmd(io: Io, opts: Opts, say: (h: string, d: unknown) => void, opt: (n: string) => string | undefined, flag: (n: string) => boolean, preview = false): Promise<number> {
  const activity = opt('activity'), dataTier = opt('data'), task = opt('task');
  const okA = !activity || ACTIVITIES.includes(activity as ActivityId), okD = !dataTier || DATA_TIERS.includes(dataTier as DataTier);
  if (!okA || !okD || (!task && (!activity || !dataTier))) { io.err('Give --task, or both --activity and --data, each one of the known values.' + String.fromCharCode(10)); return EXIT_CODES.usage; }
  const depth = opt('depth');
  if (depth && !['routine', 'everyday', 'deep', 'core'].includes(depth)) { io.err('--depth is routine, everyday, deep, or core.' + String.fromCharCode(10)); return EXIT_CODES.usage; }
  const fits: Record<string, number> = {};
  for (const part of (opt('fit') ?? '').split(',').filter(Boolean)) {
    const [model, v] = part.split('='), n = Number(v);
    if (!model || !Number.isFinite(n) || n < 0 || n > 1) { io.err('--fit takes model=number pairs with each number from 0 to 1.' + String.fromCharCode(10)); return EXIT_CODES.usage; }
    fits[model] = n;
  }
  const caller = runsInsideJob(io) ? 'automated' : opt('caller') ?? io.env.AUGUR_CALLER ?? 'interactive';
  if (caller !== 'interactive' && caller !== 'automated') { io.err('--caller is interactive or automated.' + String.fromCharCode(10)); return EXIT_CODES.usage; }
  const role = opt('role'), model = opt('model'), named = role && model ? opt('named') : model ?? opt('named');
  const r = await call('pick', { caller, ...(activity ? { activity: activity as ActivityId } : {}), ...(dataTier ? { dataTier: dataTier as DataTier } : {}), ...(task ? { task } : {}),
    ...(role ? { role } : {}), ...(role && model ? { choice: model } : {}), ...(named ? { named } : {}), ...(depth ? { depth: depth as Depth } : {}), fits, ...(flag('best') ? { best: true } : {}), ...(flag('snippet') ? { snippet: true } : {}), ...(preview ? { preview: true } : {}), ...((opts.stamp?.sessionId ?? io.env.CLAUDE_CODE_SESSION_ID) ? { session: opts.stamp?.sessionId ?? io.env.CLAUDE_CODE_SESSION_ID } : {}) }, opts);
  if ('error' in r) { io.err(r.error + String.fromCharCode(10)); return EXIT_CODES.failed; }
  const lines = r.ranking.map(x => `  ${x.model.padEnd(22)} ${x.score.toFixed(2)}   fit ${x.fit.toFixed(2)} x ${x.level} ${x.weight.toFixed(2)} x usage ${x.usage.toFixed(2)}   odds ${Math.round((x.odds ?? 0) * 100)}%   routes ${(r.routes[x.model] ?? []).join(', ') || 'none'}`);
  for (const b of r.blocked) lines.push(`  ${b.model.padEnd(22)} --     ${b.why}`);
  const nl = String.fromCharCode(10);
  const note = preview ? `${nl}preview: no draw made` : '';
  const ask = r.proposal && r.proposal.mode !== 'auto' ? `${nl}Proposal ${r.pickId ?? ''}: ${r.proposal.reason}. No job can run on this pick yet. Ask the person which route to use, then record it with augur pick-answer <pick id> --model <route>.` : '';
  const callerChoice = role && !model && !named ? `This role is caller-chosen. Choose one with --model from: ${r.ranking.map(x => x.model).join(', ') || 'no permitted candidates'}.` : '';
  say(r.pick ? `Pick: ${r.pick}   (${r.activity}, ${r.dataTier} data; scarcity ${r.scarcity}${r.decision ? `; ${r.decision.backend}` : ''})${note}${ask}${nl}${[r.reason, ...seatLines(r.seats)].join(nl)}${nl}${lines.join(nl)}` : callerChoice || `No model is permitted ${r.activity} on ${r.dataTier} data.${note}${nl}${lines.join(nl)}`, r);
  return r.pick ? 0 : EXIT_CODES.rejected;
}

async function readWithRetry<T>(read: (opts: Opts) => Promise<T>, io: Io, opts: Opts, deadline = Infinity): Promise<T | undefined> {
  let backoff = 1000, retrying = false;
  for (;;) {
    try {
      const result = await read({ ...opts, timeoutMs: Math.max(1, Math.min(opts.timeoutMs ?? 10000, deadline - Date.now())) });
      if (retrying) io.err('The service is back.\n');
      return result;
    } catch (e) {
      if (!(e instanceof Error) || !['unreachable', 'closed', 'timeout', 'ENOENT', 'ECONNREFUSED', 'ECONNRESET', 'EPIPE', 'ERR_STREAM_PREMATURE_CLOSE', 'ERR_SOCKET_CLOSED'].includes((e as NodeJS.ErrnoException).code ?? '')) throw e;
      if (!retrying) { io.err('The service is unavailable. This command will retry.\n'); retrying = true; }
      if (Date.now() >= deadline) return undefined;
      await sleep(Math.min(backoff, deadline - Date.now()));
      if (Date.now() >= deadline) return undefined;
      backoff = Math.min(backoff * 2, 5000);
    }
  }
}

/** `downS` limits how long one outage of the service is waited out, for a wait that has no deadline of its own. */
async function waitFor(id: string, timeoutS: number | null, io: Io, opts: Opts, json: boolean, quiet = false, downS: number | null = null): Promise<{ code: number; id: string; chain: string[] }> {
  const deadline = timeoutS === null ? Infinity : Date.now() + timeoutS * 1000;
  const chain = [id];
  let current = id;
  const status = (id: string) => readWithRetry(o => call('status', { id }, o), io, opts, downS === null ? deadline : Date.now() + downS * 1000);
  const serviceTimeout = () => {
    io.err(`The service stayed down until the wait timed out after ${downS ?? timeoutS}s.\n`);
    return { code: EXIT_CODES.wait_timeout, id: current, chain };
  };
  for (;;) {
    const j = await status(current);
    if (j === undefined) return serviceTimeout();
    if (!j) { io.err('No such job.\n'); return { code: EXIT_CODES.usage, id: current, chain }; }
    if (isTerminal(j.state) && j.retriedAs && !chain.includes(j.retriedAs) && chain.length < 8) {
      const next = await status(j.retriedAs);
      if (next === undefined) return serviceTimeout();
      if (next) {
        if (!json) io.out(`retried on ${next.route} as ${next.id}\n`);
        chain.push(next.id);
        current = next.id;
        continue;
      }
    }
    if (isTerminal(j.state) || j.state === 'needs_approval') {
      if (!quiet) io.out(json ? JSON.stringify(chain.length > 1 ? { ...j, chain } : j) + '\n' : describe(j) + '\n');
      return { code: exitCodeForState(j.state), id: current, chain };
    }
    if (Date.now() >= deadline) { if (!quiet) io.err(`Still ${j.state} after ${timeoutS}s.\n`); return { code: EXIT_CODES.wait_timeout, id: current, chain }; }
    await sleep(Math.min(500, deadline - Date.now()));
  }
}

/** The job named, or the last one that replaced it once each earlier job has finished. */
async function resultChain(id: string, opts: Opts): Promise<{ job: JobRecord; answer: string | null; chain: string[]; lines: string[] } | null> {
  const chain = [id];
  const lines: string[] = [];
  const first = await call('result', { id }, opts);
  if (!first) return null;
  let job = first.job, answer = first.answer;
  for (;;) {
    const nextId = isTerminal(job.state) ? job.retriedAs : undefined;
    if (!nextId || chain.includes(nextId) || chain.length >= 8) break;
    const next = await call('result', { id: nextId }, opts);
    if (!next) break;
    lines.push(`retried on ${next.job.route} as ${next.job.id}`);
    chain.push(next.job.id);
    job = next.job;
    answer = next.answer;
  }
  return { job, answer, chain, lines };
}

async function logs(id: string, stream: 'stdout' | 'stderr', follow: boolean, io: Io, opts: Opts): Promise<number> {
  let offset = 0;
  for (;;) {
    const read = (o: Opts) => call('logs', { id, stream, offset, limit: 262144 }, o);
    const page = await (follow ? readWithRetry(read, io, opts) : read(opts));
    if (!page) { io.err('No such job.\n'); return EXIT_CODES.usage; }
    if (page.text) io.out(page.text);
    offset = page.next;
    if (!follow || page.done) return 0;
    if (!page.text) await sleep(500);
  }
}

/** Starts the service and waits up to 15 seconds for it to answer. Resolves to its ping answer, or null when it did not come up. */
export async function launchService(env: NodeJS.ProcessEnv, opts: Opts): Promise<{ pid: number; version: number; startedAt: number } | null> {
  // With a login entry, systemd or launchd starts it and owns it. A service pointed at other folders is always started here.
  const own = !env.AUGURD_DATA && !env.AUGURD_PIPE && await startViaLogin();
  if (!own) {
    // A packaged install has augurd.mjs beside this file; a source checkout runs the service from its package.
    const here = dirname(fileURLToPath(import.meta.url)), bundled = join(here, 'augurd.mjs'), pkg = join(here, '..', '..', 'augurd');
    const child = existsSync(bundled)
      ? spawn(process.execPath, [bundled], { cwd: here, detached: true, windowsHide: true, stdio: 'ignore', env })
      : spawn(process.execPath, ['--import', 'tsx', join(pkg, 'src', 'main.ts')], { cwd: pkg, detached: true, windowsHide: true, stdio: 'ignore', env });
    child.unref();
  }
  for (let i = 0; i < 60; i++) { await sleep(250); try { return await call('ping', undefined, { ...opts, timeoutMs: 1000 }); } catch { /* not up yet */ } }
  return null;
}

const NOT_INSTALLED = 'augur service enable works from an installed copy of Augur, where augurd.mjs sits next to this command.';

/** Sets the service to start at login, for `augur service enable` and the switch in the terminal app. */
async function enableAtLogin(io: Io): Promise<{ ok: boolean; message: string }> {
  // The entry runs the packaged runtime on the packaged service, so a source checkout has nothing to point it at.
  const script = join(dirname(fileURLToPath(import.meta.url)), 'augurd.mjs');
  if (!existsSync(script)) return { ok: false, message: NOT_INSTALLED };
  return enableLogin({ node: process.execPath, script, path: io.env.PATH ?? '' });
}

/** Stops the service, waits for it to let go of its socket, and starts it again, for the Restart button on the terminal app's service screen. */
async function restartService(io: Io, opts: Opts): Promise<string> {
  const quiet: Io = { ...io, out: () => {}, err: () => {} };
  await service('stop', quiet, opts, false);
  for (let i = 0; i < 20; i++) {
    try { await call('ping', undefined, { ...opts, timeoutMs: 500 }); } catch { break; }
    await sleep(250);
  }
  const up = await call('ping', undefined, { ...opts, timeoutMs: 1000 }).then(() => true, () => false);
  if (!up && !await launchService(io.env, opts)) throw new Error('The service did not start again. See service.log in its data folder.');
  return 'Restarted. Jobs that were running kept going.';
}

async function service(action: string | undefined, io: Io, opts: Opts, json: boolean, ifIdle = false, wait = false, timeoutS = 0, keepJobs = false): Promise<number> {
  const say = (text: string, data: unknown) => io.out(json ? JSON.stringify(data) + '\n' : text + '\n');
  if (action === 'status') {
    const login = loginState(), atLogin = !login.supported ? '.' : login.enabled ? ', and starts at login.' : '. To start it at login, run augur service enable.';
    try { const r = await call('ping', undefined, { ...opts, timeoutMs: 2000 }); say(`augurd is running (pid ${r.pid})${atLogin}`, { running: true, ...r, login }); return 0; }
    catch { say(`augurd is not running${login.supported && login.enabled ? ', but it is set to start at login.' : atLogin}`, { running: false, login }); return EXIT_CODES.failed; }
  }
  if (action === 'enable' || action === 'disable') {
    const r = action === 'disable' ? await disableLogin() : await enableAtLogin(io);
    if (r.message === NOT_INSTALLED) { io.err(r.message + '\n'); return EXIT_CODES.failed; }
    say(r.message, r); return r.ok ? 0 : EXIT_CODES.failed;
  }
  if (action === 'start') {
    try { await call('ping', undefined, { ...opts, timeoutMs: 2000 }); say('augurd is already running.', { running: true }); return 0; } catch { /* start it */ }
    const r = await launchService(io.env, opts);
    if (r) { say(`augurd started (pid ${r.pid}).`, { running: true, ...r }); return 0; }
    io.err('augurd did not come up. See service.log in its data folder.\n'); return EXIT_CODES.failed;
  }
  if (action === 'stop') {
    if (keepJobs && (ifIdle || wait)) { io.err(SERVICE_STOP_TEXT.conflict + '\n'); return EXIT_CODES.usage; }
    let servicePid: number | undefined, stopping = false;
    try {
      const r = await call('ping', undefined, { ...opts, timeoutMs: 2000 });
      servicePid = r.pid;
      if (wait) {
        // Names what is holding the service, then waits for those jobs to end. A job that ends during the wait drops off the list.
        const deadline = timeoutS > 0 ? Date.now() + timeoutS * 1000 : Infinity;
        let noted = 0;
        for (;;) {
          const busy = (await call('list', { limit: 500 }, opts)).filter(j => !isTerminal(j.state));
          if (!busy.length) break;
          const lines = busy.map(j => `  ${j.id}  ${j.route}  ${j.activity}  started ${new Date(j.startedAt ?? j.createdAt).toISOString()}  by ${j.caller?.kind ?? 'unknown'}`);
          if (Date.now() >= deadline) { say(`Still waiting on ${busy.length} job${busy.length === 1 ? '' : 's'} after ${timeoutS}s. The service was left running:\n${lines.join('\n')}`, { stopping: false, running: busy.length, jobs: busy.map(j => j.id) }); return EXIT_CODES.wait_timeout; }
          if (Date.now() - noted >= 30_000) { io.err(`Waiting for ${busy.length} job${busy.length === 1 ? '' : 's'} to finish before stopping augurd:\n${lines.join('\n')}\n`); noted = Date.now(); }
          await sleep(5000);
        }
      }
      if (ifIdle) {
        const busy = (await call('list', { limit: 500 }, opts)).filter(j => !isTerminal(j.state));
        if (busy.length) { say(`${busy.length} job${busy.length === 1 ? ' is' : 's are'} still running. The service was left running.`, { stopping: false, running: busy.length }); return EXIT_CODES.failed; }
      }
      if (process.platform === 'win32') {
        const killed = spawnSync('taskkill', ['/PID', String(r.pid), '/F'], { windowsHide: true, stdio: 'ignore' });
        if (keepJobs && (killed.error || killed.status !== 0)) throw new Error(SERVICE_STOP_TEXT.stopFailed);
      } else process.kill(r.pid);
      stopping = true;
    } catch (e) { if (keepJobs && servicePid !== undefined) throw e; }
    if (stopping) say('Stopping augurd. Running jobs and MCP servers keep going.', { stopping: true });
    else say('augurd is not running.', { running: false });
    return 0;
  }
  io.err('Use: augur service status | start | stop | enable | disable\n'); return EXIT_CODES.usage;
}
