// Hands one job to a Grok Bot routine. The grokbot-webhook adapter runs this script as the job. Plain node, erasable TypeScript only.
// The task arrives on standard input and is posted to the routine's webhook, signed with the signing secret, which is never sent or printed.
// The webhook answers as soon as a run starts, so the script then waits for the routine to write result.json into the job's result folder.
// Standard output is one JSON object: { answer, notice?, failure? }. A job that never produced a result exits non-zero with a short message on standard error.

import { createHmac } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { missingKeyMessage, resolveApiKey } from './api-key.ts';

const args = process.argv.slice(2);
const opt = (name: string): string | undefined => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const url = opt('--webhook-url'), root = opt('--result-root'), jobId = opt('--job-id'), mode = opt('--mode') ?? 'read', repo = opt('--repo');
const timeoutS = Number(opt('--timeout-s') ?? '3600');
const approvalWaitS = Number(opt('--approval-wait-s') ?? '86400');
if (!url || !root || !jobId) { console.error('missing --webhook-url, --result-root or --job-id'); process.exit(64); }

// Shorter waits exist only for the tests, so they are honored only for a loopback webhook.
const loopback = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?\//.test(url);
if (!loopback && !url.startsWith('https://')) { console.error('the webhook URL must start with https://'); process.exit(64); }
const waitMs = (name: string, fallback: number): number => loopback && opt(name) ? Number(opt(name)) : fallback;
const POLL_MS = waitMs('--poll-ms', 5000), BEAT_MS = 30000, RETRY_UNIT_MS = waitMs('--retry-ms', 1000);

const source = { keyName: opt('--key-name'), keyEnv: opt('--key-env'), keyFile: opt('--key-file'), fileOnly: args.includes('--key-file-only') };
const key = resolveApiKey(source)?.trim();
if (!key) { console.error(missingKeyMessage(source)); process.exit(65); }

let task = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) task += chunk;
if (!task.trim()) { console.error('the prompt is empty'); process.exit(64); }

const resultDir = join(root, jobId);
try { mkdirSync(resultDir, { recursive: true }); } catch (e) { console.error(`the result folder could not be made: ${(e as Error).message}. Check that resultRoot exists and that Augur can write to it.`); process.exit(73); }
const body = Buffer.from(JSON.stringify({ job_id: jobId, task: task.trim(), mode, result_dir: resultDir, requested_by: 'augur', ...(repo ? { repo } : {}) }), 'utf8');

const sleep = (ms: number): Promise<void> => new Promise(done => setTimeout(done, ms));
const causeText = (e: unknown): string => { const err = e as { message?: string; cause?: { code?: string } }; return `${err.message ?? ''} ${err.cause?.code ?? ''}`; };
const neverConnected = (e: unknown): boolean => /econnrefused|enotfound|eai_again|enetunreach|ehostunreach|enetdown|und_err_connect_timeout/i.test(causeText(e));

// A request that never connected, or that was answered with 408, 429, or a server error, is sent again: up to 10 requests, waiting 2, 4, 8, 16, 32, then 60 seconds.
// A request that left and got no answer may have started a run, so it is never sent again.
const POST_TRIES = 10, POST_WAIT_MAX = 60;
for (let tries = 1; ; tries++) {
  const t = Math.floor(Date.now() / 1000);
  const signature = createHmac('sha256', key).update(`${t}.`).update(body).digest('hex');
  let status = 0;
  try {
    const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-augur-signature': `t=${t},v1=${signature}` }, body, redirect: 'manual', signal: AbortSignal.timeout(60000) });
    status = res.status;
    await res.arrayBuffer().catch(() => undefined);
  } catch (e) {
    if (!neverConnected(e)) { console.error('The request to Grok Bot was sent, but no answer came back, so a run may already have started. It was not sent again. Check the routine in Grok Bot before running the job again.'); process.exit(66); }
    if (tries >= POST_TRIES) { console.error(`request failed: ${causeText(e)}`); process.exit(66); }
  }
  if (status === 200) break;
  if (status === 401 || status === 403) { console.error(`Grok Bot refused the request (HTTP ${status}). The key saved for this route does not match the routine's signing secret. Save the current secret with \`augur key set <route>\`, or update the environment variable if the route reads its key from one.`); process.exit(2); }
  if (status && !(status === 408 || status === 429 || status >= 500)) { console.error(`Grok Bot did not start a run (HTTP ${status}). Check the webhook URL and that the routine is on.`); process.exit(2); }
  if (status && tries >= POST_TRIES) { console.error(`Grok Bot did not start a run (HTTP ${status}), and the retries are used up. The routine may be paused or at its hourly run limit. Check it in Grok Bot, then run the job again.`); process.exit(2); }
  await sleep(Math.min(POST_WAIT_MAX, 2 ** tries) * RETRY_UNIT_MS);
}

interface Result { job_id?: unknown; status?: unknown; summary?: unknown; branch?: unknown; pr_urls?: unknown }
function readResult(): Result | null {
  try {
    const value = JSON.parse(readFileSync(join(resultDir, 'result.json'), 'utf8').replace(/^\uFEFF/, '')) as unknown;
    return typeof value === 'object' && value !== null ? value as Result : null;
  } catch { return null; }
}
const REPORT_MAX = 1024 * 1024;
function readReport(): string {
  const path = join(resultDir, 'result.md');
  try {
    const fd = openSync(path, 'r');
    try {
      const bytes = Buffer.alloc(Math.min(statSync(path).size, REPORT_MAX));
      return bytes.toString('utf8', 0, readSync(fd, bytes, 0, bytes.length, 0)).replace(/^\uFEFF/, '').trim();
    } finally { closeSync(fd); }
  } catch { return ''; }
}

// The routine marks a job needs_approval before it asks the owner, and replaces the file after the answer, so that status is not the end of the job.
const started = Date.now();
let beat = started, deadline = started + timeoutS * 1000, askedAt = 0, latest: Result | null = null;
console.error('Grok Bot started a run. Waiting for its result.');
for (;;) {
  const next = readResult();
  if (next) {
    latest = next;
    if (next.job_id !== jobId || next.status !== 'needs_approval') break;
    if (!askedAt) { askedAt = beat = Date.now(); deadline = askedAt + approvalWaitS * 1000; console.error('Grok Bot is waiting for your approval. Answer the message it sent you.'); }
  }
  if (Date.now() >= deadline) {
    if (askedAt) break;
    console.error(`Grok Bot wrote no result within ${Math.round(timeoutS / 60)} minutes. Its run may still be going. Look for the result in ${resultDir} before running the job again, or raise timeoutS for longer jobs.`); process.exit(5);
  }
  await sleep(POLL_MS);
  if (Date.now() - beat >= BEAT_MS) {
    beat = Date.now();
    console.error(askedAt ? `still waiting for your approval (${Math.round((beat - askedAt) / 60000)} min)` : `still waiting for Grok Bot (${Math.round((beat - started) / 60000)} min)`);
  }
}
const result = latest as Result;

if (result.job_id !== jobId) { console.error(`the result in ${resultDir} is for another job. Check that the routine writes to the result_dir it was sent and copies job_id unchanged.`); process.exit(68); }
const summary = typeof result.summary === 'string' ? result.summary.trim() : '';
const links = Array.isArray(result.pr_urls) ? result.pr_urls.filter((u): u is string => typeof u === 'string' && !!u) : [];
const branch = typeof result.branch === 'string' ? result.branch : '';
const report = readReport() || summary;
const extra = [...links.filter(u => !report.includes(u)).map(u => `Pull request: ${u}`), ...(branch && !report.includes(branch) ? [`Branch: ${branch}`] : [])];
const answer = [report, ...extra].filter(Boolean).join('\n\n');
const UNANSWERED = 'Grok Bot asked for your approval, and no answer came while Augur was waiting. The step has not been done. Augur has stopped watching this job, so if you approve the step later in Grok Bot, look for the outcome in the job\'s result folder.';
if (result.status === 'done') process.stdout.write(JSON.stringify({ answer }));
else if (result.status === 'needs_approval') process.stdout.write(JSON.stringify({ answer: `${UNANSWERED}\n${resultDir}\n\n${answer}`.trim(), notice: UNANSWERED }));
// The failure line is fixed text. Words from the remote report could be read as a network fault, which would run the job a second time.
else if (result.status === 'failed') process.stdout.write(JSON.stringify({ answer: answer || null, failure: `Grok Bot reported that the job failed. Read its report in ${resultDir}.` }));
else { console.error(`the result in ${resultDir} has no status Augur knows. The routine must set status to done, failed, or needs_approval.`); process.exit(68); }
