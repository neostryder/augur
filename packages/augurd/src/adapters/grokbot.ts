import { basename, isAbsolute } from 'node:path';
import type { Adapter, AdapterCapabilities, ExtractInput, Extraction, JobRequest, LaunchPlan, PlanContext, RouteConfig } from '@augur/dispatch-protocol';
import { routeSecretName, tierNote } from '@augur/dispatch-protocol';
import { scriptPath } from '../paths.js';
import { keyFileOnly, keyFilePath } from '../secrets.js';
import { optNum, optStr } from './util.js';

const SCRIPT = scriptPath(import.meta.url, 'grokbot-call');
const CAPS: AdapterCapabilities = { permissionRequests: false, sessions: false, reportsUsage: false, sandboxed: false, isolatesWorkspace: false, enforcesReadOnly: false };
const APPROVAL = 'Some steps need the owner\'s approval: a merge, a deploy, sending a message, spending money, or deleting something. When you reach one, keep the job open and leave that step undone until the owner says yes. First write result.json into result_dir with status needs_approval and a summary of what is waiting. Then ask the owner by text message or a notification service, name the step, and wait for the reply. After a yes, do the step, finish the job, and replace result.json with status done or failed. After a no, leave the step undone, finish the rest, say so in result.md, and set the status to done.';
const HOW_TO_REACH = 'The owner\'s note on how to reach them:';
const MODES = { none: 'read', read: 'read', write: 'edit', full: 'pr' } as const;

/**
 * Posts a task to a Grok Bot routine over its webhook. The routine runs on its own, and its report comes back as files in a folder both sides can reach.
 * Route options: `webhookUrl`, `resultRoot`, `keySource` (`store`, the default, or `env`), `apiKeyEnv`, `timeoutS`, `approvalNote`, `approvalWaitS`.
 */
export const grokBotWebhook: Adapter = {
  id: 'grokbot-webhook', charterEngine: null, transport: 'api', capabilities: CAPS, envAllow: [],
  validate(route: RouteConfig) {
    const o = route.options;
    const url = optStr(o, 'webhookUrl');
    if (!url) return 'route option webhookUrl is required';
    if (!/^https:\/\/[^/\s]+\/\S*$/.test(url) && !/^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?\/\S*$/.test(url)) return 'webhookUrl must start with https://';
    const root = optStr(o, 'resultRoot');
    if (!root) return 'route option resultRoot is required';
    if (!isAbsolute(root)) return 'resultRoot must be a full folder path';
    const source = optStr(o, 'keySource') ?? 'store';
    if (source !== 'env' && source !== 'store') return 'keySource must be env or store';
    if (source === 'env' && !optStr(o, 'apiKeyEnv')) return 'route option apiKeyEnv (the environment variable that holds the key) is required';
    const timeout = o?.timeoutS;
    if (timeout !== undefined && !(typeof timeout === 'number' && timeout > 0)) return 'timeoutS must be a number above zero';
    const wait = o?.approvalWaitS;
    if (wait !== undefined && !(typeof wait === 'number' && wait > 0)) return 'approvalWaitS must be a number above zero';
    return null;
  },
  plan(request: JobRequest, route: RouteConfig, ctx: PlanContext): LaunchPlan {
    if (request.output === 'patch_only') throw new Error('a Grok Bot route cannot return a patch, because its work happens outside Augur. Use text_only or write_files.');
    if (ctx.attachments?.length) throw new Error('a Grok Bot route takes no attachments. Name the files in the task instead.');
    const o = route.options, fromEnv = optStr(o, 'keySource') === 'env';
    const argv = [SCRIPT, '--webhook-url', optStr(o, 'webhookUrl') as string, '--result-root', optStr(o, 'resultRoot') as string,
      '--job-id', basename(ctx.jobDir), '--mode', MODES[request.tools], '--repo', basename(request.cwd), '--timeout-s', String(optNum(o, 'timeoutS') ?? 3600),
      '--approval-wait-s', String(optNum(o, 'approvalWaitS') ?? 86400),
      ...(fromEnv ? ['--key-env', optStr(o, 'apiKeyEnv') as string]
        : ['--key-name', routeSecretName(request.route), '--key-file', keyFilePath(), ...(keyFileOnly() ? ['--key-file-only'] : [])])];
    const note = optStr(o, 'approvalNote');
    const approval = note ? `${APPROVAL}\n${HOW_TO_REACH} ${note}` : APPROVAL;
    const prompt = tierNote(request.tools, `Working folder: ${request.cwd}\n\n${ctx.prompt}\n\n${approval}`);
    return { command: process.execPath, args: argv, cwd: request.cwd, env: {}, stdin: prompt };
  },
  extract(input: ExtractInput): Extraction {
    type Out = { answer?: string | null; notice?: string; failure?: string };
    let out: Out | null;
    try { out = JSON.parse(input.stdout) as Out; } catch { out = null; }
    if (!out) return { answer: null, usage: null, failure: input.stderr.trim().split('\n').pop() || 'the Grok Bot job returned no result. Check the routine in Grok Bot before running the job again.' };
    return { answer: out.answer?.trim() || null, usage: null, ...(out.notice ? { notice: out.notice } : {}), ...(out.failure ? { failure: out.failure } : {}) };
  },
};
