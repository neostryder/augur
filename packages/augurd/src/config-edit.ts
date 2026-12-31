// Reading and changing the service's config.json one setting at a time, for `augur config`. Each setting has a type and a range, and a value that the
// loader would silently replace with its default is refused here instead, so a typo never looks like it worked.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { LEDGER_WEBHOOK_FORMAT, ledgerWebhookFormat } from '@augur/dispatch-protocol';
import { ALL_ADAPTERS } from './adapters/index.js';
import { DEFAULT_CONFIG, loadConfig, plainHost, gatewayAddress, accessTeam, webhookAddress } from './config.js';
import type { ServiceConfig } from './config.js';

export interface ConfigKey {
  key: string;
  label: string;
  help: string;
  kind: 'number' | 'bool' | 'choice' | 'list' | 'text' | 'command';
  choices?: string[];
  min?: number;
  max?: number;
  /** A setting that lowers what the service checks. The app never changes it; a person does, with the command or by editing the file. */
  weakens?: boolean;
  /** For a text setting: null when the value is fine, or what is wrong with it. */
  check?(text: string): string | null;
}

export const JOBS_ACTIVITY_TEXT = {
  label: 'Stall time (minutes)',
  help: 'Augur flags a live job as stalled after this many minutes with no output and no work from its processes (processor use, data moved, or new processes started), and never cancels it on its own. The default is 10 and the minimum is 1.',
};

export const CONFIG_KEYS: readonly ConfigKey[] = [
  { key: 'stallMinutes', label: JOBS_ACTIVITY_TEXT.label, help: JOBS_ACTIVITY_TEXT.help, kind: 'number', min: 1, max: Number.MAX_SAFE_INTEGER },
  { key: 'aliasRefreshHours', label: 'Alias refresh interval', help: 'Refresh model series listings every 24 hours. 0 turns scheduled refresh off.', kind: 'number', min: 0, max: 8760 },
  { key: 'retentionDays', label: 'Keep finished jobs', help: "Logs and results stay on disk this many days after a job ends, 30 by default. The job's record stays.", kind: 'number', min: 0, max: 3650 },
  { key: 'persistPrompts', label: 'Keep prompts', help: "Keep each job's prompt and input files in its job folder until retention deletes the job. It is off by default, so they are deleted once the job starts unless that run uses --keep-prompt.", kind: 'bool' },
  { key: 'askCommand', label: 'Ask command', help: 'Program and arguments to run when a job asks you a question with augur ask. Leave empty to turn augur ask off. Put an argument that contains spaces in double quotes, and type backslashes as they are.', kind: 'command' },
  { key: 'runner.charterDir', label: 'Charter folder', help: "Folder of standing instructions put in front of every job's prompt. Empty uses the charter folder in the Augur home when there is one. With no folder, jobs get no charter.", kind: 'text' },
  { key: 'runner.ambient', label: 'Harness context', help: "keep, the default, leaves each harness's own instructions, tools and plugins on. trim turns them off for Codex and Copilot. A route's ambient option overrides this.", kind: 'choice', choices: ['keep', 'trim'] },
  { key: 'runner.failover', label: 'Retry on failure', help: "on runs a failed job again on its route's next fallback when a spawn error or a provider limit, including a used-up free allowance, stopped it, or when a read-only job timed out or lost its browser connection. off, the default, leaves the failure as it is.", kind: 'choice', choices: ['off', 'on'] },
  { key: 'runner.networkRetries', label: 'Network outage retries', help: "When a job fails because the network connection dropped, augurd runs the same request again on the same route, waiting 10, 20, 40, then 60 seconds before each retry, up to this many times. Jobs with `write` or `full` tools retry only if they left no answer and no recorded change. The default is 10, and 0 turns it off.", kind: 'number', min: 0, max: 50 },
  { key: 'proseBatchSize', label: 'Prose batch size', help: 'Maximum normal requests in one batch. 10 by default.', kind: 'number', min: 1, max: 1000 },
  { key: 'proseBatchHours', label: 'Prose batch age', help: 'Hours before a normal batch is due. 24 by default.', kind: 'number', min: 1, max: 720 },
  { key: 'proseRoute', label: 'Prose route', help: 'Route label used for prose batches. claude/opus by default.', kind: 'text', check: t => t.trim() ? null : 'proseRoute must not be empty.' },
  { key: 'proseAutoRun', label: 'Run prose batches automatically', help: 'Allows the service to start due prose batches. Off by default.', kind: 'bool' },
  { key: 'maxConcurrent', label: 'Jobs at once', help: 'How many jobs run together while the rest wait. 8 by default.', kind: 'number', min: 1, max: 64 },
  { key: 'quickSlots', label: 'Slots kept for quick jobs', help: 'Holds this many of the "Jobs at once" slots back from long jobs such as Codex runs and web chats so quick API jobs do not wait behind them (2 by default, 0 turns it off).', kind: 'number', min: 0, max: 63 },
  { key: 'maxDepth', label: 'Nesting depth', help: 'How many levels deep jobs may start jobs of their own. 2 by default.', kind: 'number', min: 0, max: 8 },
  { key: 'maxDescendants', label: 'Jobs one job can start', help: 'The most that one job, and the jobs it starts, can add up to. 16 by default.', kind: 'number', min: 0, max: 256 },
  { key: 'decision.backend', label: 'Task classifier', help: 'Answers the questions behind augur pick --task. Laya runs on your own machines, Jev is a hosted service that uses your key, and none turns it off.', kind: 'choice', choices: ['none', 'laya', 'jev'] },
  { key: 'decision.shadow', label: 'Compare with', help: 'Asks a second classifier the same questions and logs how it differs. Its answers are never used.', kind: 'choice', choices: ['none', 'laya', 'jev'] },
  { key: 'decision.gateway', label: 'Jev gateway address', help: 'When this is set, the Jev classifier asks this gateway instead of TypeSafe, so Augur needs no TypeSafe key of its own. Leave it empty to use your own key, and restart the service after you change it.', kind: 'text',
    check: t => (!t || gatewayAddress(t) ? null : 'decision.gateway is an http or https address, such as http://127.0.0.1:8020.') },
  { key: 'learn.recordTasks', label: 'Keep task text', help: 'Saves the text of each pick request, when its data tier allows, for training a classifier. Off by default.', kind: 'bool' },
  { key: 'adapters', label: 'Adapters', help: 'The adapters a route may use, separated by commas. codex-exec by default. The exec adapter runs any command a route names.', kind: 'list', choices: ALL_ADAPTERS.map(a => a.id) },
  { key: 'requirePick', label: 'Require a pick', help: 'Refuses a job unless its model was picked for the caller in the last hour. On by default.', kind: 'bool', weakens: true },
  { key: 'verifyNamed', label: 'Named-model claims', help: 'When a caller says a person named the model, `off` (the default) takes the caller\'s word, `record` runs the job and notes when the claim cannot be confirmed, and `enforce` refuses the job.', kind: 'choice', choices: ['off', 'record', 'enforce'], weakens: true },
  { key: 'web.enabled', label: 'Web app', help: "Serves Augur's web app from this service, so a browser on this computer or your network can open it. The link, with its sign-in token, comes from augur web. Off by default.", kind: 'bool', weakens: true },
  { key: 'web.host', label: 'Web app address', help: '127.0.0.1 by default, which only this computer can reach. 0.0.0.0 or the network address of this computer opens it to your network, where anyone who has the token can use Augur; serve HTTPS (web.tlsCert and web.tlsKey) or keep it behind a tunnel you trust.', kind: 'text', weakens: true,
    check: t => (plainHost(t) ? null : 'web.host is an IP address or a plain host name.') },
  { key: 'web.port', label: 'Web app port', help: '7420 by default.', kind: 'number', min: 1024, max: 65535 },
  { key: 'web.chatPort', label: 'Chat port', help: 'The chat listener is off at 0. Its port must differ from web.port.', kind: 'number', min: 0, max: 65535, weakens: true },
  { key: 'web.chatHost', label: 'Chat address', help: 'The chat listener binds to 0.0.0.0 by default.', kind: 'text', weakens: true, check: t => plainHost(t) ? null : 'web.chatHost is an IP address or a plain host name.' },
  { key: 'web.gatewayPort', label: 'Gateway port', help: 'The gateway listener port. Zero turns it off.', kind: 'number', min: 0, max: 65535, weakens: true },
  { key: 'web.gatewayHost', label: 'Gateway address', help: 'The gateway listener address. The default is loopback.', kind: 'text', weakens: true, check: t => plainHost(t) ? null : 'web.gatewayHost is an IP address or a plain host name.' },
  { key: 'web.accessTeam', label: 'Access team', help: 'The chat listener accepts verified logins from this Cloudflare Access team domain.', kind: 'text', weakens: true, check: t => !t || accessTeam(t) ? null : 'web.accessTeam is a team.cloudflareaccess.com domain.' },
  { key: 'web.accessAud', label: 'Access audience', help: 'The chat listener requires this Cloudflare Access application audience.', kind: 'text', weakens: true },
  { key: 'web.allowedHosts', label: 'Web app host names', help: 'Names besides this computer that requests may use, separated by commas, such as a DNS name or tunnel address that points here. Requests with any other host name are refused.', kind: 'text', weakens: true,
    check: t => (t.split(',').map(s => s.trim()).filter(Boolean).every(plainHost) ? null : 'web.allowedHosts is a comma-separated list of host names.') },
  { key: 'web.tlsCert', label: 'Web app certificate', help: 'Path of a PEM certificate chain. With web.tlsKey, the web app is served over HTTPS.', kind: 'text' },
  { key: 'web.tlsAuto', label: 'Web app self-signed HTTPS', help: 'Auto serves HTTPS with a certificate the service makes when the web app is open to the network, on serves it on this computer\'s own address too, and off keeps plain HTTP. Ignored when web.tlsCert and web.tlsKey are set.', kind: 'choice', choices: ['auto', 'on', 'off'] },
  { key: 'web.tlsKey', label: 'Web app key', help: 'Path of the PEM private key for web.tlsCert.', kind: 'text' },
  { key: 'ledgerAlerts.stalled', label: 'Stalled jobs', help: 'Send an alert when a job stalls.', kind: 'bool' },
  { key: 'ledgerAlerts.failed', label: 'Failed jobs', help: 'Send an alert when a job fails.', kind: 'bool' },
  { key: 'ledgerAlerts.overUsualTime', label: 'Jobs running longer than usual', help: 'Send an alert when a running job exceeds its route duration threshold.', kind: 'bool' },
  { key: 'ledgerAlerts.usualMultiple', label: 'Usual time multiple', help: 'The route median is multiplied by this number, with a one-minute floor.', kind: 'number', min: 1, max: 1000 },
  { key: 'ledgerAlerts.minSamples', label: 'Duration samples', help: 'Minimum completed jobs on the same node, kind, and route before duration alerts start.', kind: 'number', min: 1, max: 10000 },
  { key: 'ledgerAlerts.webhookUrl', label: 'Alert webhook URL', help: 'Optional HTTPS endpoint. Credentials, query strings, and fragments are refused.', kind: 'text', check: value => webhookAddress(value) ? null : 'The webhook needs an HTTPS URL without credentials, a query, or a fragment.' },
  { key: 'ledgerAlerts.webhookFormat', label: LEDGER_WEBHOOK_FORMAT.label, help: LEDGER_WEBHOOK_FORMAT.help, kind: 'choice', choices: LEDGER_WEBHOOK_FORMAT.options.map(([value]) => value) },
  { key: 'ledgerAlerts.webhookKeyName', label: 'Webhook key reference', help: 'Optional ledger-alerts.name secret-store reference used as a Bearer credential.', kind: 'text', check: value => !value || /^ledger-alerts\.[A-Za-z0-9_]+$/.test(value) ? null : 'The webhook key reference must have the form ledger-alerts.name.' },
];

const path = (dir: string) => join(dir, 'config.json');

function readRaw(dir: string): Record<string, unknown> {
  if (!existsSync(path(dir))) return {};
  try { const v = JSON.parse(readFileSync(path(dir), 'utf8')) as unknown; return typeof v === 'object' && v !== null && !Array.isArray(v) ? v as Record<string, unknown> : {}; } catch { return {}; }
}

/** A program and its arguments as one line: quotes group an argument with spaces, and backslashes are ordinary characters, so Windows paths need no doubling. A line that opens with [ is read as a JSON list, for an argument that itself holds a quote. */
export function parseCommand(text: string): string[] | null {
  const t = text.trim();
  if (t.startsWith('[')) {
    try {
      const v = JSON.parse(t) as unknown;
      return Array.isArray(v) && v.every(a => typeof a === 'string' && a !== '') ? v as string[] : null;
    } catch { return null; }
  }
  const args: string[] = [];
  let arg = '', quoted = false, open = false;
  for (const c of t) {
    if (c === '"') { quoted = !quoted; open = true; }
    else if (!quoted && /\s/.test(c)) { if (open) args.push(arg); arg = ''; open = false; }
    else { arg += c; open = true; }
  }
  if (open) args.push(arg);
  return quoted || args.some(a => a === '') ? null : args;
}

/** The line that parseCommand reads back as the same list. */
export function showCommand(args: readonly string[]): string {
  if (args.some(a => a.includes('"')) || args[0]?.startsWith('[')) return JSON.stringify(args);
  return args.map(a => /\s/.test(a) ? `"${a}"` : a).join(' ');
}

function valueOf(config: ServiceConfig, key: string): string {
  if (key.startsWith('ledgerAlerts.')) return String(config.ledgerAlerts[key.slice(13) as keyof ServiceConfig['ledgerAlerts']]);
  switch (key) {
    case 'aliasRefreshHours': return String(config.aliasRefreshHours);
    case 'askCommand': return showCommand(config.askCommand);
    case 'decision.backend': return config.decision.backend;
    case 'decision.shadow': return config.decision.shadow ?? 'none';
    case 'decision.gateway': return config.decision.gateway ?? '';
    case 'learn.recordTasks': return String(config.learn.recordTasks);
    case 'runner.charterDir': return config.runner.charterDir;
    case 'runner.ambient': return config.runner.ambient;
    case 'runner.failover': return config.runner.failover;
    case 'runner.networkRetries': return String(config.runner.networkRetries);
    case 'adapters': return config.adapters.join(',');
    case 'web.enabled': return String(config.web.enabled);
    case 'web.host': return config.web.host;
    case 'web.port': return String(config.web.port);
    case 'web.chatPort': return String(config.web.chatPort);
    case 'web.chatHost': return config.web.chatHost;
    case 'web.gatewayPort': return String(config.web.gatewayPort ?? 0);
    case 'web.gatewayHost': return config.web.gatewayHost ?? '127.0.0.1';
    case 'web.accessTeam': return config.web.accessTeam;
    case 'web.accessAud': return config.web.accessAud;
    case 'web.allowedHosts': return config.web.allowedHosts.join(',');
    case 'web.tlsCert': return config.web.tlsCert;
    case 'web.tlsKey': return config.web.tlsKey;
    case 'web.tlsAuto': return config.web.tlsAuto;
    default: return String((config as unknown as Record<string, unknown>)[key]);
  }
}

function defaultOf(key: string): string { return valueOf(DEFAULT_CONFIG, key); }

export interface ConfigLine { key: string; label: string; help: string; kind: ConfigKey['kind']; choices?: string[]; min?: number; max?: number; weakens: boolean; value: string; default: string }

/** Every setting with its current value, from the file as the service would read it. */
export function configLines(dir: string): ConfigLine[] {
  const config = loadConfig(dir);
  return CONFIG_KEYS.map(k => ({ ...k, weakens: k.weakens === true, value: valueOf(config, k.key), default: defaultOf(k.key) }));
}

export type SetResult = { ok: true; value: string } | { ok: false; error: string };

/** Checks a value against a setting's type and range, and returns it as it is stored. */
export function parseValue(k: ConfigKey, text: string): { ok: true; stored: unknown; shown: string } | { ok: false; error: string } {
  const t = text.trim();
  if (k.kind === 'number') {
    const n = Number(t);
    if (t === '' || !Number.isInteger(n) || n < (k.min ?? 0) || n > (k.max ?? Number.MAX_SAFE_INTEGER)) return { ok: false, error: `${k.key} is a whole number from ${k.min} to ${k.max}.` };
    if ((k.key === 'web.chatPort' || k.key === 'web.gatewayPort') && n !== 0 && n < 1024) return { ok: false, error: `${k.key} is 0 or a whole number from 1024 to 65535.` };
    return { ok: true, stored: n, shown: String(n) };
  }
  if (k.kind === 'bool') {
    if (t !== 'true' && t !== 'false') return { ok: false, error: `${k.key} is true or false.` };
    return { ok: true, stored: t === 'true', shown: t };
  }
  if (k.kind === 'choice') {
    const value = (k.key === 'ledgerAlerts.webhookFormat' ? ledgerWebhookFormat(t) : null) ?? t;
    if (!(k.choices ?? []).includes(value)) return { ok: false, error: `${k.key} is one of ${(k.choices ?? []).join(', ')}.` };
    return { ok: true, stored: value, shown: value };
  }
  if (k.kind === 'text') { const problem = k.check?.(t) ?? null; return problem ? { ok: false, error: problem } : { ok: true, stored: t, shown: t }; }
  if (k.kind === 'command') {
    const args = parseCommand(t);
    return args ? { ok: true, stored: args, shown: showCommand(args) } : { ok: false, error: `${k.key} is a program and its arguments, with quotes around any that hold a space.` };
  }
  const items = t.split(',').map(s => s.trim()).filter(Boolean);
  const unknown = items.filter(i => !(k.choices ?? []).includes(i));
  if (!items.length || unknown.length) return { ok: false, error: `${k.key} is a comma-separated list from ${(k.choices ?? []).join(', ')}${unknown.length ? `; not known: ${unknown.join(', ')}` : ''}.` };
  return { ok: true, stored: [...new Set(items)], shown: [...new Set(items)].join(',') };
}

/** Writes one setting into config.json, keeping every other key, and returns what the service will read for it. The service reads the file at start, so a running service needs a restart. */
export function setConfigValue(dir: string, key: string, text: string): SetResult {
  const k = CONFIG_KEYS.find(x => x.key === key);
  if (!k) return { ok: false, error: `Unknown setting ${key}. Run augur config to see them.` };
  const parsed = parseValue(k, text);
  if (!parsed.ok) return parsed;
  const current = loadConfig(dir).web;
  if ((key === 'web.chatPort' && parsed.stored !== 0 && parsed.stored === current.port) || (key === 'web.port' && parsed.stored === current.chatPort)) return { ok: false, error: 'The chat port must differ from web.port.' };
  if (parsed.stored !== 0 && ((key === 'web.gatewayPort' && (parsed.stored === current.port || parsed.stored === current.chatPort)) || ((key === 'web.port' || key === 'web.chatPort') && parsed.stored === current.gatewayPort))) return { ok: false, error: 'The gateway port must differ from web.port and web.chatPort.' };
  const raw = readRaw(dir);
  const [head, tail] = key.split('.') as [string, string | undefined];
  if (tail) {
    const inner = typeof raw[head] === 'object' && raw[head] !== null && !Array.isArray(raw[head]) ? { ...(raw[head] as Record<string, unknown>) } : {};
    inner[tail] = key === 'decision.shadow' && parsed.stored === 'none' ? null : parsed.stored;
    raw[head] = inner;
  } else raw[head] = parsed.stored;
  mkdirSync(dir, { recursive: true });
  const tmp = `${path(dir)}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(raw, null, 2) + '\n');
  renameSync(tmp, path(dir));
  return { ok: true, value: valueOf(loadConfig(dir), key) };
}
