// One supervisor unit per job, started detached by the service and run with plain node. It owns the child's process tree,
// sends output to files (so a dead parent cannot break it) and leaves result.json when the child ends. Erasable TypeScript only.
import { spawn, spawnSync } from 'node:child_process';
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, renameSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { stripVTControlCharacters } from 'node:util';
import { lookEveryMs, parseJobAccounting, parsePsRows, sampleTree, wasActive, type TreeSample } from './job-activity.ts';

interface JobFile { command: string; args: string[]; cwd: string; stdin: 'prompt' | 'none'; timeoutS: number | null; jobhost: string | null; files?: { name: string; inWorkspace?: boolean; content: string }[]; promptArgs?: number[]; redact?: boolean;
  scope?: string | null; scopeEnv?: Record<string, string>; doneMarker?: string }

const dir = process.argv[2];
if (!dir) process.exit(64);
const job = JSON.parse(readFileSync(join(dir, 'job.json'), 'utf8')) as JobFile;
const atomic = (name: string, value: unknown) => { const tmp = join(dir, name + '.tmp'); writeFileSync(tmp, JSON.stringify(value)); renameSync(tmp, join(dir, name)); };

// The stored plan holds the command line, which for some harnesses carries the prompt. It is scrubbed before anything can fail, so a spawn error leaves no prompt behind.
if (job.redact) atomic('job.json', { ...job, args: job.args.map((a, i) => (job.promptArgs ?? []).includes(i) ? '<prompt>' : a),
  files: (job.files ?? []).map(f => ({ name: f.name, inWorkspace: f.inWorkspace, content: '' })) });

// A discarded prompt leaves disk before the child starts.
let prompt: string | null = null;
const promptFile = join(dir, 'prompt.in');
if (job.stdin === 'prompt' && existsSync(promptFile)) { prompt = readFileSync(promptFile, 'utf8'); if (job.redact !== false) { try { unlinkSync(promptFile); } catch { /* left for the service to remove */ } } }

const out = openSync(join(dir, 'stdout.log'), 'a'), err = openSync(join(dir, 'stderr.log'), 'a+');
const win = process.platform === 'win32';
const viaHost = win && job.jobhost && existsSync(job.jobhost);
// Without the Job Object launcher a Windows job could leave detached descendants behind, so it does not start.
if (win && !viaHost) { atomic('result.json', { exitCode: null, spawnError: 'The Windows job host was not found, so the job was not started.', killedBy: null, endedAt: Date.now() }); process.exit(0); }
// On Linux with systemd, the job runs in its own user scope: systemd-run starts the scope and then becomes the command, so the child's pid is the
// command's. Anything that leaves the process group stays in the scope, and stopping the scope ends it. Elsewhere the process group is the boundary.
// systemd-run gets the variables that reach the user's systemd, and env takes back out the ones the job was not given before it runs the command.
const scope = !win && job.scope ? job.scope : null;
const scopeEnv = { ...process.env, ...(job.scopeEnv ?? {}) };
const unset = Object.keys(job.scopeEnv ?? {}).filter(k => process.env[k] === undefined).flatMap(k => ['-u', k]);
const argv = viaHost ? [job.jobhost as string, job.command, ...job.args]
  : scope ? ['systemd-run', '--user', '--scope', '--quiet', '--collect', `--unit=${scope}`, '--', 'env', ...unset, job.command, ...job.args]
  : [job.command, ...job.args];
const stopScope = () => { if (scope) spawnSync('systemctl', ['--user', 'kill', '--signal=SIGKILL', `${scope}.scope`], { stdio: 'ignore', timeout: 10000, env: scopeEnv }); };
let killedBy: 'cancel' | 'timeout' | null = null;
let endedAfterDone = false;
const GRACE_MS = Number(process.env.AUGUR_DONE_GRACE_MS) || 15000;
let doneGrace: ReturnType<typeof setTimeout> | null = null;

// With no Job Object and no systemd scope, a descendant that starts its own process group or session would outlive its job. The runner looks at the
// process table once a second, remembers every descendant with its start time (so a reused pid is never mistaken for it), and ends them by pid on
// cancel, timeout and exit. A process that starts and detaches between two looks is missed, which is the gap a scope or a Job Object does not have.
const follow = !win && !scope;
const followed = new Map<number, string>();
const processTable = (): Array<{ pid: number; ppid: number; started: string }> => {
  const r = spawnSync('ps', ['-A', '-o', 'pid=,ppid=,lstart='], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
  if (r.status !== 0 || typeof r.stdout !== 'string') return [];
  return r.stdout.split('\n').flatMap(line => { const m = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line); return m ? [{ pid: Number(m[1]), ppid: Number(m[2]), started: m[3] as string }] : []; });
};
function lookAround(): void {
  if (!follow || child.pid === undefined) return;
  const rows = processTable();
  if (!rows.length) return;
  const known = new Set<number>([child.pid]);
  for (const [pid, started] of followed) if (rows.some(r => r.pid === pid && r.started === started)) known.add(pid);
  for (let grew = true; grew;) { grew = false; for (const r of rows) if (!known.has(r.pid) && known.has(r.ppid)) { known.add(r.pid); grew = true; } }
  let changed = false;
  for (const r of rows) if (known.has(r.pid) && r.pid !== child.pid && followed.get(r.pid) !== r.started) { followed.set(r.pid, r.started); changed = true; }
  if (changed) atomic('descendants.json', [...followed].map(([pid, started]) => ({ pid, started })));
}
function endFollowed(): void {
  if (!follow) return;
  const rows = processTable();
  for (const [pid, started] of followed) if (rows.some(r => r.pid === pid && r.started === started)) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
}

const accountingFile = join(dir, 'activity.txt');
// The job host reports the Job Object's totals for every job, so a stall flag can tell a silent job that works from one that is stuck.
const childEnv = viaHost ? { ...process.env, AUGUR_ACTIVITY_FILE: accountingFile } : process.env;
const child = spawn(argv[0] as string, argv.slice(1), {
  cwd: job.cwd, env: scope ? scopeEnv : childEnv, windowsHide: true, detached: !win,
  stdio: [job.stdin === 'prompt' ? 'pipe' : 'ignore', out, err],
  shell: win && !viaHost && /\.(cmd|bat)$/i.test(job.command),
});
child.on('error', e => { atomic('result.json', { exitCode: null, spawnError: e.message, killedBy, endedAt: Date.now() }); process.exit(0); });
if (child.pid === undefined) { /* the error handler reports it */ } else {
  atomic('state.json', { runnerPid: process.pid, childPid: child.pid, contained: !!viaHost || !!scope, startedAt: Date.now() });
  if (prompt !== null && child.stdin) { child.stdin.on('error', () => {}); child.stdin.end(prompt); }
}

const beat = () => { const now = new Date(); try { utimesSync(join(dir, 'heartbeat'), now, now); } catch { /* next beat */ } };
writeFileSync(join(dir, 'heartbeat'), 'hb');
const heartbeat = setInterval(beat, 1000);
const watcher = follow ? setInterval(lookAround, 1000) : null;

function endTree(): void {
  if (child.pid === undefined) return;
  lookAround();
  if (win) spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
  else { try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* gone */ } } }
  stopScope();
  endFollowed();
}
function killTree(why: 'cancel' | 'timeout'): void {
  if (killedBy || endedAfterDone || child.pid === undefined) return;
  killedBy = why;
  endTree();
}
const cancelPoll = setInterval(() => { if (existsSync(join(dir, 'cancel.request'))) killTree('cancel'); }, 300);

// A completed turn can leave servers holding the harness open, so its final event starts a grace period before the tree ends.
const doneOut = job.doneMarker ? openSync(join(dir, 'stdout.log'), 'r') : null;
const doneBuffer = Buffer.alloc(65536), doneDecoder = new StringDecoder('utf8');
let doneOffset = 0, doneCarry = '';
const donePoll = job.doneMarker ? setInterval(() => {
  if (doneOut === null || doneGrace || killedBy || endedAfterDone) return;
  try {
    for (;;) {
      const count = readSync(doneOut, doneBuffer, 0, doneBuffer.length, doneOffset);
      if (!count) break;
      doneOffset += count;
      const lines = (doneCarry + doneDecoder.write(doneBuffer.subarray(0, count))).split('\n');
      doneCarry = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.includes(job.doneMarker!)) continue;
        try { if (JSON.parse(line.trim())?.type !== job.doneMarker) continue; } catch { continue; }
        clearInterval(donePoll!);
        doneGrace = setTimeout(() => {
          if (killedBy || child.exitCode !== null || child.signalCode !== null) return;
          endedAfterDone = true;
          endTree();
        }, GRACE_MS);
        return;
      }
    }
  } catch { /* the next look retries the unread bytes */ }
}, 1000) : null;
// The timeout is an inactivity limit, never a wall-clock one: a job that is working is left alone however long it takes. A job is working while it writes
// output, uses CPU or I/O in its process tree, or starts new processes. When the process table cannot be read, the job counts as working.
// Every job is looked at, with or without a limit, and the time it last worked goes to the `active` file, which the service reads for the stall flag.
// A harness that prints nothing until it exits (Grok) would otherwise look stalled after the stall time on every run.
// On Windows the job host reports the Job Object's totals to a file once a second; elsewhere the runner reads the process table.
const readTree = (): Promise<TreeSample | null> => new Promise(resolve => {
  if (win) {
    try { resolve(Date.now() - statSync(accountingFile).mtimeMs < 10000 ? parseJobAccounting(readFileSync(accountingFile, 'utf8')) : null); } catch { resolve(null); }
    return;
  }
  const p = spawn('ps', ['-A', '-o', 'pid=,ppid=,time='], { stdio: ['ignore', 'pipe', 'ignore'] });
  let text = '';
  const giveUp = setTimeout(() => { try { p.kill(); } catch { /* gone */ } resolve(null); }, 20000);
  p.stdout.on('data', d => { text += String(d); });
  p.on('error', () => { clearTimeout(giveUp); resolve(null); });
  p.on('close', () => { clearTimeout(giveUp); const rows = parsePsRows(text); resolve(rows.length && child.pid !== undefined ? sampleTree(rows, child.pid) : null); });
});
const logTime = () => ['stdout.log', 'stderr.log'].reduce((t, f) => { try { return Math.max(t, statSync(join(dir, f)).mtimeMs); } catch { return t; } }, 0);
const activeFile = join(dir, 'active');
const markActive = (at: number) => { try { writeFileSync(activeFile, 'a'); utimesSync(activeFile, at / 1000, at / 1000); } catch { /* the next look writes it */ } };
let lastActive = Date.now(), marked = 0, before: TreeSample | null = null, beforeAt = 0, looking = false;
const lookForWork = async () => {
  if (looking || killedBy || child.pid === undefined) return;
  looking = true;
  try {
    const after = await readTree(), now = Date.now();
    lastActive = Math.max(lastActive, logTime());
    if (!after || !before || wasActive(before, after, now - beforeAt)) lastActive = now;
    if (after) { before = after; beforeAt = now; }
    if (lastActive > marked) { markActive(lastActive); marked = lastActive; }
    if (job.timeoutS && now - lastActive > job.timeoutS * 1000) killTree('timeout');
  } finally { looking = false; }
};
const timer = setInterval(() => { void lookForWork(); }, lookEveryMs(job.timeoutS ?? 60));

function stderrDetail(): string | undefined {
  const clean = (text: string) => stripVTControlCharacters(text).replace(/[\t\v\f]/g, ' ').replace(/[\x00-\x1f\x7f-\x9f]/g, '').trim();
  try {
    const size = fstatSync(err).size, offset = Math.max(0, size - 1024 * 1024);
    const bytes = Buffer.alloc(size - offset);
    const tail = bytes.toString('utf8', 0, readSync(err, bytes, 0, bytes.length, offset));
    const lines = tail.split(/\r\n?|\n/);
    if (offset) lines.shift();
    const line = lines.map(clean).findLast(Boolean);
    if (!line) return;
    // The runner still has the job input after the launch files have been scrubbed.
    const inputs = [prompt ?? '', ...(job.promptArgs ?? []).map(i => job.args[i] ?? ''), ...(job.files ?? []).map(f => f.content)];
    for (const input of inputs) for (const part of input.split(/\r\n?|\n/).map(clean)) {
      if (!part) continue;
      const prefix = part.slice(0, 32);
      if (line.includes(prefix) || line.includes(JSON.stringify(prefix).slice(1, -1)) || part.includes(line)) return;
    }
    return line.replace(/\b(?:bearer +[\w.+/~=-]+|sk-[\w-]+)|[A-Za-z0-9+/_-]{32,}={0,2}/gi, '[redacted]').slice(0, 300);
  } catch { /* A missing diagnostic must not delay completion. */ }
}

child.on('exit', (code, signal) => {
  clearInterval(heartbeat); clearInterval(cancelPoll); if (watcher) clearInterval(watcher); clearInterval(timer);
  if (donePoll) clearInterval(donePoll); if (doneGrace) clearTimeout(doneGrace); if (doneOut !== null) closeSync(doneOut);
  // Whatever the job left running ends with it, as the job host's Job Object does on Windows: the rest of its process group, and its scope.
  if (!win && child.pid !== undefined) {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { /* the group is already empty */ }
    stopScope();
    endFollowed();
  }
  const endedAt = Date.now(), detail = code !== 0 && !killedBy && !endedAfterDone ? stderrDetail() : undefined;
  try { closeSync(out); closeSync(err); } catch { /* already closed */ }
  atomic('result.json', { exitCode: endedAfterDone ? 0 : code, signal, killedBy, endedAt, ...(endedAfterDone ? { endedAfterDone: true } : {}), ...(detail ? { stderrDetail: detail } : {}) });
  process.exit(0);
});
