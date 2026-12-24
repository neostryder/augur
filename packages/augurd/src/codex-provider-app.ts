import { spawn } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { parseRates } from './accounting.js';
import { object } from './gateway-anthropic.js';
import { GatewayStore } from './gateway-store.js';
import { processCaller } from './chat/service.js';
import { readToken } from './client.js';
import { augurHome, dataDir, scriptPath } from './paths.js';
import { policySource, routeSource, usageSource, withCurrentLabels } from './sources.js';
import { codexGatewayWorker, codexProviderAuth, codexProviderConfig, codexProviderProof, localCodexProvider } from './codex-provider.js';

const home = augurHome();
const dir = dataDir();
const settingsFile = join(home, 'codex-provider.json');
const entry = scriptPath(import.meta.url, 'codex-provider', './codex-provider-app.ts');
const config = () => codexProviderConfig(JSON.parse(readFileSync(settingsFile, 'utf8')));
const authFor = (port: number) => codexProviderAuth(readToken(dir), port);
const addressFor = (port: number) => `http://127.0.0.1:${port}`;

async function ready(port: number, capability: string): Promise<boolean> {
  const challenge = randomBytes(24).toString('base64url');
  const response = await fetch(`${addressFor(port)}/ready?challenge=${challenge}`,
    { redirect: 'error', signal: AbortSignal.timeout(600) }).catch(() => null);
  if (!response?.ok) return false;
  const advertised = response.headers.get('content-length');
  if (advertised !== null && Number(advertised) > 256) { await response.body?.cancel(); return false; }
  const reader = response.body?.getReader();
  if (!reader) return false;
  let bytes = Buffer.alloc(0);
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (bytes.length + value.length > 256) return false;
      bytes = Buffer.concat([bytes, Buffer.from(value)]);
    }
    const proof = object(JSON.parse(bytes.toString('utf8'))).proof;
    const expected = Buffer.from(codexProviderProof(capability, challenge));
    return typeof proof === 'string' && Buffer.byteLength(proof) === expected.length && timingSafeEqual(Buffer.from(proof), expected);
  } catch { return false; }
  finally { await reader.cancel().catch(() => {}); }
}

async function serve(port: number): Promise<void> {
  authFor(port);
  const routes = routeSource(process.env.AUGURD_ROUTES ?? join(home, 'dispatch', 'routes.json'));
  const policy = policySource(join(home, 'policy.json'));
  const usage = usageSource(join(home, 'usage.json'));
  const ratesFile = join(home, 'dispatch', 'rates.json');
  const store = new GatewayStore(join(dir, 'gateway.db'));
  const server = localCodexProvider({ config, auth: () => authFor(port), routes: () => withCurrentLabels(routes.read(), policy.read()),
    policy: () => policy.read(), usage: () => usage.read(), store, caller: processCaller(codexGatewayWorker),
    rates: () => parseRates(existsSync(ratesFile) ? readFileSync(ratesFile, 'utf8') : null) });
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  server.on('error', () => process.exitCode = 1);
  const close = () => server.close(() => store.close());
  process.once('SIGINT', close);
  process.once('SIGTERM', close);
}

async function getCredential(port: number): Promise<void> {
  const capability = authFor(port);
  if (!await ready(port, capability)) {
    const child = spawn(process.execPath, [entry, 'serve'], { stdio: 'ignore', detached: true, windowsHide: true });
    child.on('error', () => {});
    child.unref();
    let started = false;
    for (let attempt = 0; attempt < 30; attempt++) {
      await pause(100);
      if (await ready(port, capability)) { started = true; break; }
    }
    if (!started) throw new Error('Augur Backup did not start. Check its port and configuration.');
  }
  process.stdout.write(capability + '\n');
}

function profile(port: number, standalone: boolean): string {
  const model = Object.keys(config().routes)[0]!;
  const root = standalone ? `model_provider = "augur_backup"\nmodel = ${JSON.stringify(model)}\nweb_search = "disabled"\n\n` : '';
  const configText = root + `[model_providers.augur_backup]
name = "Augur Backup"
base_url = "${addressFor(port)}/v1"
model_catalog_url = "${addressFor(port)}/v1/models"
wire_api = "responses"
requires_openai_auth = false
supports_websockets = false
request_max_retries = 0
stream_max_retries = 0

[model_providers.augur_backup.capabilities]
external_web_access = false
remote_compaction = "unsupported"

[model_providers.augur_backup.auth]
command = ${JSON.stringify(process.execPath)}
args = ${JSON.stringify([entry, 'auth'])}
timeout_ms = 30000
refresh_interval_ms = 60000
`;
  return configText;
}

function writeConfig(file: string, old: string | null, updated: string): void {
  if (old === updated) return;
  const stage = file + '.augur-' + randomBytes(8).toString('hex');
  writeFileSync(stage, updated, { flag: 'wx', mode: old === null ? 0o600 : statSync(file).mode & 0o777 });
  if ((existsSync(file) ? readFileSync(file, 'utf8') : null) !== old) throw new Error('Codex configuration changed. Run registration again.');
  renameSync(stage, file);
}

function register(port: number): void {
  const codexHome = process.env.CODEX_HOME ?? join(homedir(), '.codex');
  mkdirSync(codexHome, { recursive: true });
  const root = join(codexHome, 'config.toml'), dedicated = join(codexHome, 'augur-backup.config.toml');
  const before = existsSync(root) ? readFileSync(root, 'utf8') : null;
  const previousProfile = existsSync(dedicated) ? readFileSync(dedicated, 'utf8') : null;
  const start = '# Begin Augur Backup provider', end = '# End Augur Backup provider';
  const original = before ?? '';
  const startAt = original.indexOf(start), endAt = original.indexOf(end);
  if ((startAt < 0) !== (endAt < 0) || (startAt >= 0 && endAt < startAt) ||
      (startAt >= 0 && (original.lastIndexOf(start) !== startAt || original.lastIndexOf(end) !== endAt))) {
    throw new Error('Codex configuration has conflicting Augur Backup markers.');
  }
  const outside = startAt < 0 ? original : original.slice(0, startAt) + original.slice(endAt + end.length);
  if (/^\s*\[model_providers\.(?:augur_backup|"augur_backup"|'augur_backup')(?:[.\]])/m.test(outside) ||
      (previousProfile !== null && !previousProfile.startsWith('# Augur Backup profile\n'))) {
    throw new Error('Codex configuration already has an Augur Backup provider or profile.');
  }
  const eol = original.includes('\r\n') ? '\r\n' : '\n';
  const block = [start, profile(port, false).trimEnd(), end].join('\n').replaceAll('\n', eol);
  const next = startAt < 0
    ? original + (original && !original.endsWith('\n') ? eol + eol : original ? eol : '') + block + eol
    : original.slice(0, startAt) + block + original.slice(endAt + end.length);
  const model = Object.keys(config().routes)[0]!;
  const profileText = `# Augur Backup profile\nmodel_provider = "augur_backup"\nmodel = ${JSON.stringify(model)}\nweb_search = "disabled"\n`;
  writeConfig(root, before, next);
  writeConfig(dedicated, previousProfile, profileText);
  process.stdout.write('Augur Backup is registered for Codex Desktop and the augur-backup CLI profile.\n');
}

async function main(): Promise<void> {
  const args = process.argv.slice(2), command = args[0];
  if (!['serve', 'auth', 'profile', 'desktop', 'register', 'status'].includes(command ?? '') || args.length !== 1) {
    process.stdout.write('codex-provider <serve|auth|profile|desktop|register|status>\n');
    return;
  }
  const { port } = config();
  if (command === 'serve') await serve(port);
  else if (command === 'auth') await getCredential(port);
  else if (command === 'profile' || command === 'desktop') process.stdout.write(profile(port, command === 'profile'));
  else if (command === 'register') register(port);
  else process.stdout.write((await ready(port, authFor(port)) ? 'Augur Backup is listening' : 'Augur Backup starts when Codex selects it') + '.\n');
}

if (/(?:codex-provider(?:-app)?)\.(?:mjs|js|ts)$/.test(process.argv[1] ?? '')) {
  try { await main(); } catch (error) {
    process.stderr.write((error instanceof Error && /^(Check the Codex|Each Codex|The route needs|Enable at least|Start Augur|Augur Backup)/.test(error.message)
      ? error.message : 'Check codex-provider.json, the local port, and your Augur installation.') + '\n');
    process.exitCode = 1;
  }
}
