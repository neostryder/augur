import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isIP } from 'node:net';
import { fileURLToPath } from 'node:url';
import type { LearnSettings } from './decisions.js';
import { ledgerWebhookFormat, type LedgerAlertSettings, type LedgerWebhookFormat } from '@augur/dispatch-protocol';

export interface DecisionSettings {
  /** Who answers the typed questions behind `augur pick --task`: Laya servers, Jev with the person's own key, or nobody. */
  backend: 'laya' | 'jev' | 'none';
  servers?: Array<{ name: string; url: string }>;
  /** A second backend asked the same questions and only compared with the first. */
  shadow?: 'laya' | 'jev' | null;
  /** Address of a Jev gateway for the Jev backend to ask in place of TypeSafe. Empty means ask TypeSafe with the person's own key. */
  gateway?: string;
}

export interface RunnerSettings {
  /** Folder of charter files. Empty uses the charter folder in the Augur home when that folder exists. */
  charterDir: string;
  /** `keep` leaves each harness's ambient context on. `trim` turns it off where the harness has a switch. */
  ambient: 'keep' | 'trim';
  /** `off` leaves a job that failed after it started. `on` retries it on the route's fallback list when the failure can be retried. */
  failover: 'off' | 'on';
  /** How many times a job that a network outage interrupted runs again on its own route. 0 turns it off. */
  networkRetries: number;
}

/** auto makes the self-signed certificate on a network bind only, on always makes it, off never does. */
export type TlsAuto = 'auto' | 'on' | 'off';

export interface WebSettings {
  /** Serve the web app from the service. Off by default: nothing listens on the network until the owner turns it on. */
  enabled: boolean;
  /** The address to listen on. Loopback by default, so only this computer can connect; 0.0.0.0 or a LAN address opens it to the network. */
  host: string;
  port: number;
  chatPort: number;
  chatHost: string;
  gatewayPort?: number;
  gatewayHost?: string;
  accessTeam: string;
  accessAud: string;
  /** Host names besides this computer's own that a request may use, for a name that points here (a DNS name or a tunnel). */
  allowedHosts: string[];
  /** A certificate and key (PEM files) to serve HTTPS with. Without them the web app is plain HTTP. */
  tlsCert: string;
  tlsKey: string;
  /** Make and keep a self-signed certificate in the service's data folder and serve HTTPS with it. Ignored when tlsCert and tlsKey are set. */
  tlsAuto: TlsAuto;
}

export interface ServiceConfig {
  ledgerAlerts: Omit<LedgerAlertSettings, 'webhookFormat'> & { webhookFormat: LedgerWebhookFormat };
  ledgerNodes?: Array<{ node: string; url: string; keyName?: string }>;
  /** Days a finished job's folder (logs and results) is kept. Job records stay. */
  retentionDays: number;
  aliasRefreshHours: number;
  /** Keep the prompt of each job in its folder. Off by default. */
  persistPrompts: boolean;
  /** Program and arguments that put a running job's question to the owner and print the answer. Empty turns `augur ask` off. */
  askCommand: string[];
  /** Charter folder and whether a harness's own instructions stay on. */
  runner: RunnerSettings;
  maxConcurrent: number;
  /** Slots that only quick jobs (direct API calls) may take, so they never wait behind a full set of long runs. */
  quickSlots: number;
  codingInputTokens: number;
  codingWallMinutes: number;
  maxDepth: number;
  maxDescendants: number;
  proseBatchSize: number;
  proseBatchHours: number;
  proseRoute: string;
  proseAutoRun: boolean;
  /** Path of the Job Object launcher. Windows uses it to contain every process a job starts. */
  jobhostPath: string | null;
  /** Adapters that may be used. The generic `exec` adapter runs any command a route names, so it is off unless listed here. */
  adapters: string[];
  /** Refuse a job whose model was not picked for its caller within the last hour, unless the caller says the person named it. */
  requirePick: boolean;
  /** Folders besides a job's own working folder that a prompt file may come from. */
  promptRoots: string[];
  /** What to do with a caller's claim that a person named the model: `off` takes it as true, `record` takes it and notes when it cannot be confirmed, `enforce` refuses the job. */
  verifyNamed: 'off' | 'record' | 'enforce';
  decision: DecisionSettings;
  learn: LearnSettings;
  /** Seconds after which a runner with no heartbeat counts as gone. */
  runnerStaleS: number;
  stallMinutes: number;
  /** Run the usage engine (provider readings, alerts, phone sync) in the service. The window app and the terminal app show it. AUGURD_ENGINE=0 or 1 overrides it for one start. */
  engine: boolean;
  web: WebSettings;
}

export const DEFAULT_CONFIG: ServiceConfig = { retentionDays: 30, aliasRefreshHours: 24, persistPrompts: false, maxConcurrent: 8, quickSlots: 2, maxDepth: 2, maxDescendants: 16, proseBatchSize: 10, proseBatchHours: 24, proseRoute: 'claude/opus', proseAutoRun: false,
  codingInputTokens: 2000000, codingWallMinutes: 15,
  ledgerAlerts: { stalled: true, failed: true, overUsualTime: true, usualMultiple: 3, minSamples: 8, webhookUrl: '', webhookFormat: 'augur', webhookKeyName: '' },
  jobhostPath: null, adapters: ['codex-exec'], requirePick: true, promptRoots: [], verifyNamed: 'off', decision: { backend: 'none' }, learn: { recordTasks: false }, runnerStaleS: 20, stallMinutes: 10, engine: true, askCommand: [],
  web: { enabled: false, host: '127.0.0.1', port: 7420, chatPort: 0, chatHost: '0.0.0.0', gatewayPort: 0, gatewayHost: '127.0.0.1', accessTeam: '', accessAud: '', allowedHosts: [], tlsCert: '', tlsKey: '', tlsAuto: 'auto' },
  runner: { charterDir: '', ambient: 'keep', failover: 'off', networkRetries: 10 } };

/** The launcher built by `pnpm build:jobhost` sits beside the package's sources, and a packaged install places it next to the service. */
export function defaultJobhost(): string | null {
  if (process.platform !== 'win32') return null;
  const here = dirname(fileURLToPath(import.meta.url));
  for (const p of [join(here, '..', 'native', 'bin', 'jobhost.exe'), join(here, 'jobhost.exe')]) if (existsSync(p)) return p;
  return null;
}

const num = (v: unknown, d: number, min: number, max: number) => typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max ? v : d;

function runnerSettings(v: unknown): RunnerSettings {
  const d = (typeof v === 'object' && v !== null && !Array.isArray(v) ? v : {}) as Record<string, unknown>;
  return {
    charterDir: typeof d.charterDir === 'string' ? d.charterDir.trim() : '',
    ambient: d.ambient === 'trim' ? 'trim' : 'keep',
    failover: d.failover === 'on' ? 'on' : 'off',
    networkRetries: num(d.networkRetries, 10, 0, 50),
  };
}

/** A gateway address is an http or https URL with a host. The loader and the settings editor share this. */
export function gatewayAddress(v: string): boolean {
  try { const u = new URL(v); return (u.protocol === 'http:' || u.protocol === 'https:') && !!u.hostname; } catch { return false; }
}

export function webhookAddress(value: string): boolean {
  if (!value) return true;
  try { const url = new URL(value); return url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash; }
  catch { return false; }
}

function decisionSettings(v: unknown): DecisionSettings {
  const d = (typeof v === 'object' && v !== null ? v : {}) as Record<string, unknown>;
  const kind = (x: unknown) => (x === 'laya' || x === 'jev' ? x : null);
  const servers = Array.isArray(d.servers) ? d.servers.filter((s): s is { name: string; url: string } => typeof s?.name === 'string' && typeof s?.url === 'string') : undefined;
  const gateway = typeof d.gateway === 'string' ? d.gateway.trim() : '';
  return { backend: kind(d.backend) ?? 'none', ...(servers?.length ? { servers } : {}), shadow: kind(d.shadow), ...(gatewayAddress(gateway) ? { gateway } : {}) };
}

/** A bind address: an IP literal, or a plain host name. The loader and the settings editor share this, so a typo is refused instead of silently replaced. */
export function plainHost(v: string): boolean {
  return isIP(v) !== 0 || /^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/.test(v);
}

export const accessTeam = (v: string): boolean => /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.cloudflareaccess\.com$/i.test(v);

function webSettings(v: unknown): WebSettings {
  const d = (typeof v === 'object' && v !== null && !Array.isArray(v) ? v : {}) as Record<string, unknown>, c = DEFAULT_CONFIG.web;
  const names = (x: unknown) => (Array.isArray(x) ? x : typeof x === 'string' ? x.split(',') : []).map(h => String(h).trim().toLowerCase()).filter(h => h && plainHost(h));
  const port = num(d.port, c.port, 1024, 65535);
  const chatPort = Number.isInteger(d.chatPort) && d.chatPort !== port ? num(d.chatPort, 0, 1024, 65535) : 0;
  return {
    enabled: d.enabled === true,
    host: typeof d.host === 'string' && plainHost(d.host.trim()) ? d.host.trim() : c.host,
    port,
    chatPort,
    chatHost: typeof d.chatHost === 'string' && plainHost(d.chatHost.trim()) ? d.chatHost.trim() : c.chatHost,
    gatewayPort: Number.isInteger(d.gatewayPort) && d.gatewayPort !== port && d.gatewayPort !== chatPort ? num(d.gatewayPort, 0, 1024, 65535) : 0,
    gatewayHost: typeof d.gatewayHost === 'string' && plainHost(d.gatewayHost.trim()) ? d.gatewayHost.trim() : c.gatewayHost,
    accessTeam: typeof d.accessTeam === 'string' && accessTeam(d.accessTeam.trim()) ? d.accessTeam.trim().toLowerCase() : '',
    accessAud: typeof d.accessAud === 'string' ? d.accessAud.trim() : '',
    allowedHosts: names(d.allowedHosts),
    tlsCert: typeof d.tlsCert === 'string' ? d.tlsCert.trim() : '',
    tlsKey: typeof d.tlsKey === 'string' ? d.tlsKey.trim() : '',
    tlsAuto: d.tlsAuto === 'on' || d.tlsAuto === true ? 'on' : d.tlsAuto === 'off' || d.tlsAuto === false ? 'off' : 'auto',
  };
}

export function loadConfig(dir: string): ServiceConfig {
  const path = join(dir, 'config.json');
  let raw: Record<string, unknown> = {};
  if (existsSync(path)) { try { raw = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>; } catch { raw = {}; } }
  const c = DEFAULT_CONFIG;
  const alerts = (typeof raw.ledgerAlerts === 'object' && raw.ledgerAlerts !== null ? raw.ledgerAlerts : {}) as Record<string, unknown>;
  return {
    ledgerAlerts: {
      stalled: alerts.stalled !== false, failed: alerts.failed !== false, overUsualTime: alerts.overUsualTime !== false,
      usualMultiple: Number.isInteger(alerts.usualMultiple) ? num(alerts.usualMultiple, c.ledgerAlerts.usualMultiple, 1, 1000) : c.ledgerAlerts.usualMultiple,
      minSamples: Number.isInteger(alerts.minSamples) ? num(alerts.minSamples, c.ledgerAlerts.minSamples, 1, 10000) : c.ledgerAlerts.minSamples,
      webhookUrl: typeof alerts.webhookUrl === 'string' && webhookAddress(alerts.webhookUrl) ? alerts.webhookUrl : '',
      webhookFormat: ledgerWebhookFormat(alerts.webhookFormat) ?? DEFAULT_CONFIG.ledgerAlerts.webhookFormat,
      webhookKeyName: typeof alerts.webhookKeyName === 'string' && (!alerts.webhookKeyName || /^ledger-alerts\.[A-Za-z0-9_]+$/.test(alerts.webhookKeyName)) ? alerts.webhookKeyName : '',
    },
    ...(Array.isArray(raw.ledgerNodes) ? { ledgerNodes: raw.ledgerNodes.filter((v): v is { node: string; url: string; keyName?: string } => typeof v?.node === 'string' && /^[A-Za-z0-9._-]{1,128}$/.test(v.node) && typeof v?.url === 'string' && gatewayAddress(v.url) && (v.keyName === undefined || (typeof v.keyName === 'string' && /^[a-z0-9_-]+\.[A-Za-z0-9_]+$/.test(v.keyName)))) } : {}),
    retentionDays: num(raw.retentionDays, c.retentionDays, 0, 3650), aliasRefreshHours: num(raw.aliasRefreshHours, c.aliasRefreshHours, 0, 8760), persistPrompts: raw.persistPrompts === true,
    askCommand: Array.isArray(raw.askCommand) && raw.askCommand.every(a => typeof a === 'string') ? raw.askCommand as string[] : [],
    maxConcurrent: num(raw.maxConcurrent, c.maxConcurrent, 1, 64), quickSlots: num(raw.quickSlots, c.quickSlots, 0, 63), maxDepth: num(raw.maxDepth, c.maxDepth, 0, 8),
    codingInputTokens: Number.isSafeInteger(raw.codingInputTokens) ? num(raw.codingInputTokens, c.codingInputTokens, 1, Number.MAX_SAFE_INTEGER) : c.codingInputTokens,
    codingWallMinutes: num(raw.codingWallMinutes, c.codingWallMinutes, 0.001, Number.MAX_SAFE_INTEGER / 60000),
    maxDescendants: num(raw.maxDescendants, c.maxDescendants, 0, 256), proseBatchSize: num(raw.proseBatchSize, c.proseBatchSize, 1, 1000), proseBatchHours: num(raw.proseBatchHours, c.proseBatchHours, 1, 720), proseRoute: typeof raw.proseRoute === 'string' && raw.proseRoute.trim() ? raw.proseRoute.trim() : c.proseRoute, proseAutoRun: raw.proseAutoRun === true,
    jobhostPath: typeof raw.jobhostPath === 'string' ? raw.jobhostPath : defaultJobhost(),
    adapters: Array.isArray(raw.adapters) ? raw.adapters.filter((a): a is string => typeof a === 'string') : c.adapters,
    requirePick: raw.requirePick !== false, promptRoots: Array.isArray(raw.promptRoots) ? raw.promptRoots.filter((r): r is string => typeof r === 'string') : c.promptRoots,
    verifyNamed: raw.verifyNamed === 'off' || raw.verifyNamed === 'record' || raw.verifyNamed === 'enforce' ? raw.verifyNamed : c.verifyNamed,
    decision: decisionSettings(raw.decision),
    runner: runnerSettings(raw.runner),
    learn: { recordTasks: (raw.learn as { recordTasks?: unknown } | undefined)?.recordTasks === true },
    runnerStaleS: num(raw.runnerStaleS, c.runnerStaleS, 5, 600),
    stallMinutes: num(raw.stallMinutes, c.stallMinutes, 1, Number.MAX_SAFE_INTEGER),
    engine: typeof raw.engine === 'boolean' ? raw.engine : c.engine,
    web: webSettings(raw.web),
  };
}
