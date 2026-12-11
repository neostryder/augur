// Where the engine keeps provider keys: the same key store entries the window app's keyring uses, so either one reads what the other saved.
// Windows: generic credential `<name>.augur`, through credread. macOS: keychain item with service "augur" and the name as its account.
// Linux: a Secret Service item with service=augur and username=<name>, through secret-tool. With no Secret Service running (a bare window
// manager with no keyring daemon), a file only this user can read, in the engine's settings folder.
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { SECRET_NAME, credentialTarget } from '@augur/dispatch-protocol';
import { credreadPath } from './secrets.js';

export type KeyStoreKind = 'windows' | 'keychain' | 'secret-service' | 'file';

export const GATEWAY_IDENTITY_SECRET = 'gateway.identitySecret';

export interface KeyStore {
  readonly kind: KeyStoreKind;
  get(name: string): Promise<string | null>;
  set(name: string, value: string): Promise<void>;
  delete(name: string): Promise<void>;
  has(name: string): Promise<boolean>;
}

export async function setGatewayIdentitySecret(store: KeyStore, value: unknown): Promise<void> {
  if (typeof value !== 'string' || !value.trim() || value.length > 4096 || /[\x00-\x1f\x7f]/.test(value.trim())) throw new Error('The gateway signing secret must be a nonempty single line.');
  await store.set(GATEWAY_IDENTITY_SECRET, value.trim());
}

const SERVICE = 'augur';

/** The names the window app accepts too: `provider.field`, lower-case provider, a plain field. */
export function checkSecretName(name: string): void {
  if (!SECRET_NAME.test(name)) throw new Error('Invalid secret name');
}

interface Ran { code: number; stdout: string; stderr: string }

/** Runs a helper with no window and no shell, passing `input` on standard input so a value never shows on a command line. */
export function runHelper(command: string, args: string[], input?: string, timeoutMs = 15000): Promise<Ran> {
  return new Promise(resolve => {
    let stdout = '', stderr = '', done = false;
    const finish = (r: Ran) => { if (!done) { done = true; clearTimeout(timer); resolve(r); } };
    let child: ReturnType<typeof spawn>;
    try { child = spawn(command, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }); }
    catch (e) { finish({ code: -1, stdout: '', stderr: (e as Error).message }); return; }
    const timer = setTimeout(() => { child.kill(); finish({ code: -1, stdout, stderr: 'timed out' }); }, timeoutMs);
    child.stdout?.setEncoding('utf8').on('data', (c: string) => { stdout += c; });
    child.stderr?.setEncoding('utf8').on('data', (c: string) => { stderr += c; });
    child.on('error', e => finish({ code: -1, stdout, stderr: e.message }));
    child.on('close', code => finish({ code: code ?? -1, stdout, stderr }));
    child.stdin?.on('error', () => { /* a helper that exits before reading */ });
    child.stdin?.end(input ?? '');
  });
}

export interface KeyStoreOptions {
  platform?: NodeJS.Platform;
  /** Folder for the fallback file. */
  dir: string;
  /** Forces one store; AUGUR_KEYSTORE=file does the same from the environment. */
  kind?: KeyStoreKind;
  nativeOnly?: boolean;
  credread?: string | null;
  run?: typeof runHelper;
}

export function createKeyStore(opts: KeyStoreOptions): KeyStore {
  const platform = opts.platform ?? process.platform, run = opts.run ?? runHelper;
  const forced = opts.kind ?? (process.env.AUGUR_KEYSTORE === 'file' ? 'file' : undefined);
  if (forced === 'file' && !opts.nativeOnly) return fileStore(join(opts.dir, 'secrets.json'));
  if (platform === 'win32') return windowsStore(opts.credread === undefined ? credreadPath() : opts.credread, run);
  if (platform === 'darwin') return keychainStore(run);
  return linuxStore(run, opts.nativeOnly ? null : fileStore(join(opts.dir, 'secrets.json')));
}

function windowsStore(helper: string | null, run: typeof runHelper): KeyStore {
  const need = () => { if (!helper) throw new Error('The credential helper (credread.exe) is missing from this install'); return helper; };
  return {
    kind: 'windows',
    async get(name) {
      checkSecretName(name);
      const r = await run(need(), [credentialTarget(name)]);
      if (r.code === 1) return null;
      if (r.code !== 0) throw new Error('The Windows credential store could not be read');
      return r.stdout || null;
    },
    async set(name, value) {
      checkSecretName(name);
      if ((await run(need(), ['--set', credentialTarget(name)], value)).code !== 0) throw new Error('The key could not be saved in the Windows credential store');
    },
    async delete(name) {
      checkSecretName(name);
      if ((await run(need(), ['--delete', credentialTarget(name)])).code !== 0) throw new Error('The key could not be removed from the Windows credential store');
    },
    async has(name) { checkSecretName(name); return helper ? (await run(helper, ['--exists', credentialTarget(name)])).code === 0 : false; },
  };
}

/** Quotes one word for `security -i`, which reads commands from standard input and splits them the way a shell would. */
const securityWord = (s: string) => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

function keychainStore(run: typeof runHelper): KeyStore {
  return {
    kind: 'keychain',
    async get(name) {
      checkSecretName(name);
      const r = await run('security', ['find-generic-password', '-s', SERVICE, '-a', name, '-w']);
      if (r.code === 44) return null; // errSecItemNotFound
      if (r.code !== 0) throw new Error('The macOS keychain could not be read');
      return r.stdout.replace(/\n$/, '') || null;
    },
    async set(name, value) {
      checkSecretName(name);
      if (/[\r\n]/.test(value)) throw new Error('A key cannot span lines');
      const line = `add-generic-password -U -s ${SERVICE} -a ${securityWord(name)} -w ${securityWord(value)}\n`;
      const r = await run('security', ['-i'], line);
      if (r.code !== 0 || /error|SecKeychain/i.test(r.stderr)) throw new Error('The key could not be saved in the macOS keychain');
    },
    async delete(name) {
      checkSecretName(name);
      const r = await run('security', ['delete-generic-password', '-s', SERVICE, '-a', name]);
      if (r.code !== 0 && r.code !== 44) throw new Error('The key could not be removed from the macOS keychain');
    },
    async has(name) {
      checkSecretName(name);
      return (await run('security', ['find-generic-password', '-s', SERVICE, '-a', name])).code === 0;
    },
  };
}

/**
 * secret-tool talks to whatever Secret Service is running (GNOME Keyring, KeePassXC, KWallet's bridge), and the first call probes reads and a throwaway write that is read back and cleared.
 * When the service can be read but cannot save, reads prefer the file because it holds newer values written while the service refused writes. When no service answers, all calls use the file.
 */
function linuxStore(run: typeof runHelper, file: KeyStore | null): KeyStore {
  let capabilities: Promise<{ readable: boolean; writable: boolean }> | null = null;
  const attrs = (name: string) => ['service', SERVICE, 'username', name];
  const probe = () => capabilities ??= (async () => {
    const r = await run('secret-tool', ['lookup', ...attrs('augur.probe')]);
    const readable = r.code === 0 || (r.code === 1 && r.stderr.trim() === '');
    if (!readable) return { readable, writable: false };
    const value = crypto.randomUUID();
    try {
      const saved = await run('secret-tool', ['store', '--label=Augur augur.probe', ...attrs('augur.probe')], value);
      if (saved.code !== 0) return { readable, writable: false };
      const found = await run('secret-tool', ['lookup', ...attrs('augur.probe')]);
      return { readable, writable: found.code === 0 && found.stdout === value };
    } finally { await run('secret-tool', ['clear', ...attrs('augur.probe')]); }
  })();
  const store: KeyStore = {
    get kind(): KeyStoreKind { return 'secret-service'; },
    async get(name) {
      checkSecretName(name);
      if (file) {
        const available = await probe();
        if (!available.readable) return file.get(name);
        if (!available.writable) { const value = await file.get(name); if (value !== null) return value; }
      }
      const r = await run('secret-tool', ['lookup', ...attrs(name)]);
      if (r.code === 0) return r.stdout || null;
      return file?.get(name) ?? null;
    },
    async set(name, value) {
      checkSecretName(name);
      const available = file ? await probe() : null;
      if (file && !available?.writable) return file.set(name, value);
      const r = await run('secret-tool', ['store', `--label=Augur ${name}`, ...attrs(name)], value);
      // A service that stops accepting writes leaves older entries behind, so later reads must prefer the file too.
      if (r.code !== 0) {
        if (file && available) { available.writable = false; return file.set(name, value); }
        throw new Error('The Secret Service could not save the share credentials. Unlock it and try again.');
      }
      await file?.delete(name);
    },
    async delete(name) {
      checkSecretName(name);
      if (file) {
        if ((await probe()).readable) await run('secret-tool', ['clear', ...attrs(name)]);
        await file.delete(name);
      } else {
        const result = await run('secret-tool', ['clear', ...attrs(name)]);
        if (result.code !== 0 && !(result.code === 1 && result.stderr.trim() === '')) throw new Error('The Secret Service could not remove the share credentials. Unlock it and try again.');
      }
    },
    async has(name) { return (await store.get(name)) !== null; },
  };
  return store;
}

/** The fallback: one JSON file, mode 0600 in a 0700 folder, replaced whole on each change. */
export function fileStore(path: string): KeyStore {
  const read = (): Record<string, string> => {
    if (!existsSync(path)) return {};
    try { const v = JSON.parse(readFileSync(path, 'utf8')) as unknown; return v && typeof v === 'object' ? v as Record<string, string> : {}; } catch { return {}; }
  };
  const write = (values: Record<string, string>) => {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(values, null, 2) + '\n', { mode: 0o600 });
    try { chmodSync(tmp, 0o600); } catch { /* Windows uses the folder's ACL */ }
    renameSync(tmp, path);
  };
  return {
    kind: 'file',
    async get(name) { checkSecretName(name); const v = read()[name]; return typeof v === 'string' && v ? v : null; },
    async set(name, value) { checkSecretName(name); write({ ...read(), [name]: value }); },
    async delete(name) { checkSecretName(name); const all = read(); if (name in all) { delete all[name]; write(all); } },
    async has(name) { checkSecretName(name); return typeof read()[name] === 'string'; },
  };
}
