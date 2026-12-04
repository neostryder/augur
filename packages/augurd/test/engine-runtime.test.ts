import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EngineApi, EngineKey, ResetEvent } from '@augur/core';
import { addPluginDir, claudeInstall, claudeRemove, claudeStatus, hasPluginDir, readJson, removeMcp, removePluginDir, setMcp, type ClaudePaths } from '../src/claude-install.js';
import { call } from '../src/client.js';
import { watchEngine } from '../src/client.js';
import { createEngineShell, desktopNotice, httpsRequest, isPushService } from '../src/engine-shell.js';
import { allowedPaths, homeRelative, resolveHomePath } from '../src/home-files.js';
import { IpcServer } from '../src/ipc.js';
import { checkSecretName, createKeyStore, fileStore, runHelper } from '../src/keystore.js';
import { ViewHub } from '../src/views.js';

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });
const temp = () => { const d = mkdtempSync(join(tmpdir(), 'augur-engine-')); cleanup.push(() => rmSync(d, { recursive: true, force: true })); return d; };

type Call = { command: string; args: string[]; input?: string };
const fakeRun = (answer: (c: Call) => { code: number; stdout?: string; stderr?: string }) => {
  const calls: Call[] = [];
  const run = (async (command: string, args: string[], input?: string) => {
    const c = { command, args, ...(input !== undefined ? { input } : {}) };
    calls.push(c);
    const a = answer(c);
    return { code: a.code, stdout: a.stdout ?? '', stderr: a.stderr ?? '' };
  }) as typeof runHelper;
  return { run, calls };
};

describe('the key store', () => {
  it('accepts only provider.field names, as the window app does', () => {
    expect(() => checkSecretName('openai.apiKey')).not.toThrow();
    expect(() => checkSecretName('dispatch.my_dgrok')).not.toThrow();
    for (const bad of ['openai', 'OpenAI.key', 'a.b.c', '../x.y', 'a.']) expect(() => checkSecretName(bad)).toThrow();
  });

  it('keeps the fallback file readable by its owner alone and removes entries cleanly', async () => {
    const dir = temp(), keys = fileStore(join(dir, 'k', 'secrets.json'));
    expect(await keys.get('openai.apiKey')).toBeNull();
    await keys.set('openai.apiKey', 'sk-1');
    await keys.set('xai.apiKey', 'xk-2');
    expect(await keys.get('openai.apiKey')).toBe('sk-1');
    expect(await keys.has('xai.apiKey')).toBe(true);
    await keys.delete('openai.apiKey');
    expect(await keys.has('openai.apiKey')).toBe(false);
    expect(JSON.parse(readFileSync(join(dir, 'k', 'secrets.json'), 'utf8'))).toEqual({ 'xai.apiKey': 'xk-2' });
    if (process.platform !== 'win32') expect(statSync(join(dir, 'k', 'secrets.json')).mode & 0o777).toBe(0o600);
  });

  it('on Windows writes through credread with the value on standard input, never on the command line', async () => {
    const { run, calls } = fakeRun(c => (c.args[0] === 'missing.key.augur' ? { code: 1 } : { code: 0, stdout: 'v' }));
    const keys = createKeyStore({ platform: 'win32', dir: temp(), credread: 'C:/x/credread.exe', run });
    await keys.set('openai.apiKey', 'sk-secret');
    expect(calls[0]).toEqual({ command: 'C:/x/credread.exe', args: ['--set', 'openai.apiKey.augur'], input: 'sk-secret' });
    expect(await keys.get('openai.apiKey')).toBe('v');
    await keys.delete('openai.apiKey');
    expect(calls.at(-1)!.args).toEqual(['--delete', 'openai.apiKey.augur']);
    expect(calls.every(c => !c.args.some(a => a.includes('sk-secret')))).toBe(true);
  });

  it('on macOS saves through security -i so the key stays off the command line', async () => {
    const { run, calls } = fakeRun(c => (c.args[0] === 'find-generic-password' ? { code: 44 } : { code: 0 }));
    const keys = createKeyStore({ platform: 'darwin', dir: temp(), run });
    expect(await keys.get('openai.apiKey')).toBeNull();
    await keys.set('openai.apiKey', 'sk-"q"');
    expect(calls[1]!.args).toEqual(['-i']);
    expect(calls[1]!.input).toBe('add-generic-password -U -s augur -a "openai.apiKey" -w "sk-\\"q\\""\n');
  });

  it('keeps native-only credentials out of the file when the Secret Service refuses a write', async () => {
    const dir = temp(), locked = fakeRun(() => ({ code: 1, stderr: 'locked' }));
    const keys = createKeyStore({ platform: 'linux', dir, run: locked.run, nativeOnly: true });
    await expect(keys.set('share.device', 'fixture-value')).rejects.toThrow('The Secret Service could not save the share credentials.');
    expect(existsSync(join(dir, 'secrets.json'))).toBe(false);
  });

  it('on Linux probes a write once, clears the probe key, and prefers a writable service', async () => {
    const values = new Map<string, string>();
    const live = fakeRun(c => {
      const name = c.args.at(-1)!;
      if (c.args[0] === 'store') { values.set(name, c.input!); return { code: 0 }; }
      if (c.args[0] === 'clear') { values.delete(name); return { code: 0 }; }
      return values.has(name) ? { code: 0, stdout: values.get(name)! } : { code: 1 };
    });
    const dir = temp(), file = fileStore(join(dir, 'secrets.json'));
    await file.set('openai.apiKey', 'older-file');
    await file.set('xai.apiKey', 'file-only');
    const keys = createKeyStore({ platform: 'linux', dir, run: live.run });
    await keys.set('openai.apiKey', 'sk-1');
    expect(live.calls.find(c => c.args.at(-1) === 'openai.apiKey')).toMatchObject({ args: ['store', '--label=Augur openai.apiKey', 'service', 'augur', 'username', 'openai.apiKey'], input: 'sk-1' });
    expect(await file.get('openai.apiKey')).toBeNull();
    await file.set('openai.apiKey', 'older-file');
    expect(await keys.get('openai.apiKey')).toBe('sk-1');
    expect(await keys.get('xai.apiKey')).toBe('file-only');
    await keys.delete('openai.apiKey');
    expect(await keys.get('openai.apiKey')).toBeNull();
    expect(live.calls.filter(c => c.args.at(-1) === 'augur.probe').map(c => c.args[0])).toEqual(['lookup', 'store', 'lookup', 'clear']);
    expect(values.has('augur.probe')).toBe(false);
  });

  it('on Linux prefers the file when a readable service refuses writes, while still reading and clearing service entries', async () => {
    const live = fakeRun(c => c.args[0] === 'lookup' ? { code: 0, stdout: 'older-service' } : { code: 1, stderr: 'locked' });
    const dir = temp(), keys = createKeyStore({ platform: 'linux', dir, run: live.run });
    expect(await keys.get('openai.apiKey')).toBe('older-service');
    await keys.set('openai.apiKey', 'newer-file');
    expect(await keys.get('openai.apiKey')).toBe('newer-file');
    expect(JSON.parse(readFileSync(join(dir, 'secrets.json'), 'utf8'))).toEqual({ 'openai.apiKey': 'newer-file' });
    await keys.delete('openai.apiKey');
    expect(await fileStore(join(dir, 'secrets.json')).get('openai.apiKey')).toBeNull();
    expect(live.calls.at(-1)!.args).toEqual(['clear', 'service', 'augur', 'username', 'openai.apiKey']);
    expect(live.calls.filter(c => c.args[0] === 'store').map(c => c.args.at(-1))).toEqual(['augur.probe']);
    expect(live.calls.filter(c => c.args.at(-1) === 'augur.probe').map(c => c.args[0])).toEqual(['lookup', 'store', 'clear']);
  });

  it.each([{ code: 0, stdout: 'different' }, { code: 1 }])('on Linux clears a probe whose read-back fails with %j', async result => {
    let lookups = 0;
    const live = fakeRun(c => c.args[0] === 'lookup' ? (++lookups === 1 ? { code: 1 } : result) : { code: 0 });
    const dir = temp(), keys = createKeyStore({ platform: 'linux', dir, run: live.run });
    await keys.set('openai.apiKey', 'file-value');
    expect(await keys.get('openai.apiKey')).toBe('file-value');
    expect(live.calls.map(c => c.args[0])).toEqual(['lookup', 'store', 'lookup', 'clear']);
    expect(live.calls.at(-1)!.args).toEqual(['clear', 'service', 'augur', 'username', 'augur.probe']);
  });

  it('on Linux falls back to the file without throwing when a store fails after the write probe passed', async () => {
    let probe: string | undefined;
    const live = fakeRun(c => {
      if (c.args.at(-1) !== 'augur.probe') return c.args[0] === 'lookup' ? { code: 0, stdout: 'older-service' } : { code: 1, stderr: 'locked' };
      if (c.args[0] === 'store') { probe = c.input; return { code: 0 }; }
      if (c.args[0] === 'clear') { probe = undefined; return { code: 0 }; }
      return probe === undefined ? { code: 1 } : { code: 0, stdout: probe };
    });
    const dir = temp(), keys = createKeyStore({ platform: 'linux', dir, run: live.run });
    await expect(keys.set('openai.apiKey', 'newer-file')).resolves.toBeUndefined();
    expect(await keys.get('openai.apiKey')).toBe('newer-file');
    expect(await fileStore(join(dir, 'secrets.json')).get('openai.apiKey')).toBe('newer-file');
  });

  it('on Linux uses the file when no Secret Service answers', async () => {
    const dead = fakeRun(() => ({ code: 1, stderr: 'secret-tool: Cannot autolaunch D-Bus without X11 $DISPLAY' }));
    const dir = temp(), noService = createKeyStore({ platform: 'linux', dir, run: dead.run });
    await noService.set('openai.apiKey', 'sk-2');
    expect(await noService.get('openai.apiKey')).toBe('sk-2');
    expect(dead.calls).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(dir, 'secrets.json'), 'utf8'))).toEqual({ 'openai.apiKey': 'sk-2' });
    await noService.delete('openai.apiKey');
    expect(await noService.get('openai.apiKey')).toBeNull();
    expect(dead.calls).toHaveLength(1);
  });
});

describe('home files', () => {
  it('allows the login files, and the export file with its neighbours only when settings name one', () => {
    expect(allowedPaths(null)).toEqual(new Set(['.claude/.credentials.json', '.codex/auth.json', '.grok/auth.json', '.codex/models_cache.json']));
    const a = allowedPaths('.augur/usage.json');
    for (const p of ['.augur/usage.json', '.augur/policy.json', '.augur/alerts-acks.jsonl', '.augur/dispatch/routes.json']) expect(a.has(p)).toBe(true);
    expect(allowedPaths('.augur/usage.txt').has('.augur/usage.txt')).toBe(false);
  });

  it('refuses paths that climb, start at a root or use backslashes', () => {
    for (const bad of ['../x.json', '/etc/passwd', 'C:/x.json', '.augur\\usage.json', 'a//b.json', './a.json']) expect(() => homeRelative(bad)).toThrow();
    const home = temp();
    expect(() => resolveHomePath(home, '.ssh/id_rsa', '.augur/usage.json')).toThrow('not allowed');
    expect(resolveHomePath(home, '.augur/policy.json', '.augur/usage.json')).toBe(join(home, '.augur', 'policy.json'));
  });

  it('knows the push services a phone hands out and nothing else', () => {
    for (const ok of ['fcm.googleapis.com', 'web.push.apple.com', 'api.push.apple.com', 'updates.push.services.mozilla.com', 'wns2-by3p.notify.windows.com']) expect(isPushService(ok)).toBe(true);
    for (const bad of ['example.com', 'fcm.googleapis.com.evil.net', 'push.apple.com.evil.net']) expect(isPushService(bad)).toBe(false);
  });
});

describe('the reset ledger', () => {
  it('appends in order, preserves earlier bytes, and isolates an interrupted last line', async () => {
    const dir = temp(), data = join(dir, 'data');
    const shell = createEngineShell({ views: new ViewHub(), dirs: { config: dir, data } });
    expect(await shell.loadResets()).toEqual([]);
    const at = '2026-10-03T23:00:00.000Z';
    const first: ResetEvent = { v: 1, id: 'codex.weekly.' + at, kind: 'reset', provider: 'codex', meter: 'weekly', label: 'Weekly',
      at, since: '2026-10-03T22:00:00.000Z', usedBefore: 83, usedAfter: 0, resetsAtBefore: null, resetsAtAfter: null,
      windowSeconds: 604800, scheduled: false, earlySeconds: 0, atLimit: false, creditsBefore: null, creditsAfter: null, status: null, plan: null };
    await shell.appendResets([first]);
    const path = join(data, 'resets.jsonl'), prefix = readFileSync(path, 'utf8') + '{"v":';
    writeFileSync(path, prefix);
    const second = { ...first, id: first.id.replace('03T', '04T'), at: at.replace('03T', '04T') };
    const third = { ...first, id: first.id.replace('03T', '05T'), at: at.replace('03T', '05T') };
    await Promise.all([shell.appendResets([second]), shell.appendResets([third])]);
    expect(readFileSync(path, 'utf8').startsWith(prefix)).toBe(true);
    expect(await shell.loadResets()).toEqual([first, second, third]);
  });
});

describe('the desktop notice', () => {
  it('uses notify-send on Linux, with the text as separate arguments', async () => {
    const { run, calls } = fakeRun(() => ({ code: 0 }));
    await desktopNotice('Claude at 90%', 'Session "5h" is nearly used.', 'linux', run);
    expect(calls).toEqual([{ command: 'notify-send', args: ['--app-name=Augur', 'Claude at 90%', 'Session "5h" is nearly used.'] }]);
  });

  it('uses osascript on macOS with quotes and backslashes escaped, and does nothing on Windows', async () => {
    const { run, calls } = fakeRun(() => ({ code: 0 }));
    await desktopNotice('T "x"', 'a\\b', 'darwin', run);
    expect(calls[0]!.command).toBe('osascript');
    expect(calls[0]!.args[1]).toBe('display notification "a\\\\b" with title "T \\"x\\""');
    await desktopNotice('t', 'b', 'win32', run);
    expect(calls).toHaveLength(1);
  });
});

describe('the Claude installers', () => {
  const sep = process.platform === 'win32' ? ';' : ':';

  it('adds the plugin folder once and removes it with nothing else touched', () => {
    const p = process.platform;
    const settings: Record<string, unknown> = { model: 'opus', env: { OTHER: '1', CLAUDE_CODE_PLUGIN_DIRS: '/a' } };
    expect(addPluginDir(settings, '/m', p)).toBe(true);
    expect(addPluginDir(settings, '/m', p)).toBe(false);
    expect((settings.env as Record<string, string>).CLAUDE_CODE_PLUGIN_DIRS).toBe(`/a${sep}/m`);
    expect(hasPluginDir(settings, '/m', p)).toBe(true);
    expect(removePluginDir(settings, '/m', p)).toBe(true);
    expect(settings).toEqual({ model: 'opus', env: { OTHER: '1', CLAUDE_CODE_PLUGIN_DIRS: '/a' } });
    const bare: Record<string, unknown> = { z: 1, a: 2 };
    addPluginDir(bare, '/m', p);
    expect(JSON.stringify(bare).startsWith('{"z":1,"a":2,"env"')).toBe(true);
    removePluginDir(bare, '/m', p);
    expect(bare).toEqual({ z: 1, a: 2 });
  });

  it('removes only the MCP entry it added', () => {
    const config: Record<string, unknown> = { mcpServers: { other: { command: 'x' } } };
    expect(setMcp(config, '/s/augur-mcp')).toBe(true);
    expect(setMcp(config, '/s/augur-mcp')).toBe(false);
    expect(removeMcp(config, '/s/augur-mcp', process.platform)).toBe(true);
    expect(config).toEqual({ mcpServers: { other: { command: 'x' } } });
    expect(removeMcp({ mcpServers: { augur: { command: 'mine' } } }, '/s/augur-mcp', process.platform)).toBe(false);
  });

  it('leaves a settings file that does not parse alone', () => {
    const dir = temp();
    writeFileSync(join(dir, 'settings.json'), '{ not json');
    expect(() => readJson(join(dir, 'settings.json'))).toThrow('left it alone');
    expect(readJson(join(dir, 'missing.json'))).toEqual({});
  });

  it('installs the mod and the MCP entry into a home folder and takes both out again', () => {
    const home = temp(), mod = join(home, 'bundle', 'claude-mod');
    mkdirSync(join(mod, '.claude-plugin'), { recursive: true });
    writeFileSync(join(mod, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'augur', version: '1.4.0' }));
    const paths: ClaudePaths = { home, bundledMod: mod, mcpCommand: join(home, 'bundle', 'augur-mcp'), appExe: '', platform: process.platform, env: { APPDATA: join(home, 'roaming'), XDG_CONFIG_HOME: join(home, 'cfg') } };
    expect(claudeStatus(paths)).toEqual({ code: null, bundled: '1.4.0', desktop: false, desktopPossible: true });
    claudeInstall(paths, 'code', '.augur/usage.json');
    claudeInstall(paths, 'desktop', '.augur/usage.json');
    expect(claudeStatus(paths)).toEqual({ code: '1.4.0', bundled: '1.4.0', desktop: true, desktopPossible: true });
    expect(JSON.parse(readFileSync(join(home, '.augur', 'claude-mod', 'augur-app.json'), 'utf8'))).toEqual({ usageFile: join(home, '.augur', 'usage.json'), exe: '' });
    claudeRemove(paths, 'code');
    claudeRemove(paths, 'desktop');
    expect(claudeStatus(paths)).toEqual({ code: null, bundled: '1.4.0', desktop: false, desktopPossible: true });
    expect(readJson(join(home, '.claude', 'settings.json'))).toEqual({});
  });
});

describe('the engine on the control endpoint', () => {
  function fakeEngine() {
    const listeners = new Set<(keys: EngineKey[]) => void>();
    const state = { busy: false, secrets: ['openai.apiKey'], firstRun: false } as unknown as EngineApi['state'];
    const calls: unknown[][] = [];
    const engine = {
      state,
      onChange(fn: (keys: EngineKey[]) => void) { listeners.add(fn); return () => listeners.delete(fn); },
      async refresh(...args: unknown[]) { calls.push(['refresh', ...args]); (state as { busy: boolean }).busy = true; for (const fn of listeners) fn(['busy']); return null; },
    } as unknown as EngineApi;
    return { engine, calls, listeners };
  }

  async function serve(withEngine = true) {
    const dir = temp(), token = 'k'.repeat(64);
    const pipe = process.platform === 'win32' ? `\\\\.\\pipe\\augur-engine-test-${Date.now()}-${Math.floor(Math.random() * 1e6)}` : join(dir, 's.sock');
    const server = new IpcServer({} as never, {} as never, token, () => null);
    const views = new ViewHub(), fake = fakeEngine();
    if (withEngine) server.attachEngine({ api: fake.engine, views });
    await server.start(pipe);
    cleanup.push(() => server.close());
    return { o: { pipe, token }, views, ...fake };
  }

  it('refuses engine methods while no engine is attached', async () => {
    const { o } = await serve(false);
    await expect(call('engine_state', undefined, o)).rejects.toMatchObject({ message: 'The usage engine is not running in this service.' });
  });

  it('serves state, runs commands and refuses names that are not commands', async () => {
    const { o, calls } = await serve();
    expect((await call('engine_state', { keys: ['secrets'] }, o)).state).toEqual({ secrets: ['openai.apiKey'] });
    await call('engine_call', { method: 'refresh', args: [true] }, o);
    expect(calls).toEqual([['refresh', true]]);
    await expect(call('engine_call', { method: 'start', args: [] }, o)).rejects.toMatchObject({ message: 'Unknown engine command: start' });
  });

  it('streams changes to a watching view and carries the engine\'s requests to it', async () => {
    const { o, views } = await serve();
    const changes: unknown[] = [];
    const watch = await watchEngine({ kind: 'window', caps: ['notify'] }, {
      change: (keys, state) => changes.push({ keys, state }),
      request: async (method, params) => ({ method, params }),
    }, o);
    expect(watch.state).toMatchObject({ secrets: ['openai.apiKey'] });
    expect(views.info()).toEqual([{ kind: 'window', caps: ['notify'] }]);
    await call('engine_call', { method: 'refresh', args: [] }, o);
    await expect(views.request('notify', 'notify', { title: 't', body: 'b' })).resolves.toEqual({ method: 'notify', params: { title: 't', body: 'b' } });
    expect(changes).toEqual([{ keys: ['busy'], state: { busy: true } }]);
    await expect(views.request('websession', 'webSession', {})).rejects.toThrow('No connected view can websession');
    watch.close();
    for (let i = 0; i < 50 && views.list().length; i++) await new Promise(r => setTimeout(r, 20));
    expect(views.list()).toEqual([]);
  });
});

describe('the service with the engine switched on', () => {
  it('adds a provider for a route to point at, with its model waiting for rules and a balance reading when it has one', async () => {
    const { makeEnv } = await import('./harness.js');
    const { startService } = await import('../src/main.js');
    const e = makeEnv(), appDir = temp();
    const saved = { app: process.env.AUGUR_APP_DIR, keys: process.env.AUGUR_KEYSTORE };
    process.env.AUGUR_APP_DIR = appDir; process.env.AUGUR_KEYSTORE = 'file';
    const pipe = process.platform === 'win32' ? `\\\\.\\pipe\\augurd-engine-${Date.now()}-${Math.floor(Math.random() * 1e6)}` : join(e.root, 'e.sock');
    const svc = await startService({ dir: e.dir, home: e.home, pipe, routesPath: e.routesPath, engine: true });
    cleanup.push(async () => {
      await svc.stop().catch(() => {}); e.dispose();
      if (saved.app === undefined) delete process.env.AUGUR_APP_DIR; else process.env.AUGUR_APP_DIR = saved.app;
      if (saved.keys === undefined) delete process.env.AUGUR_KEYSTORE; else process.env.AUGUR_KEYSTORE = saved.keys;
    });
    const o = { dir: e.dir, pipe };
    const state = async () => (await call('engine_state', { keys: ['config'] }, o)).state.config as { rulesOnly?: Array<{ id: string }>; custom: Array<{ id: string }>; providers: Array<{ id: string; enabled: boolean; settings: Record<string, string> }>; policy: { providers: Record<string, { models: Record<string, { id: string; status: string; source: string }> }> } };
    const add = (input: unknown) => call('engine_call', { method: 'addProvider', args: [input] }, o) as Promise<{ labels: Record<string, string>; added: string[] }>;

    const first = await add({ provider: 'acme', name: 'Acme', models: [{ label: 'acme-1', id: 'acme-1' }] });
    expect(first).toEqual({ labels: { 'acme-1': 'acme-1' }, added: ['acme-1'] });
    let config = await state();
    expect(config.rulesOnly).toEqual([{ id: 'acme', name: 'Acme' }]);
    expect(config.policy.providers.acme!.models['acme-1']).toMatchObject({ id: 'acme-1', status: 'unreviewed', source: 'manual' });

    // A second add for the same model changes nothing and reports the label it already has.
    expect(await add({ provider: 'acme', name: 'Acme', models: [{ label: 'other', id: 'acme-1' }] })).toEqual({ labels: { 'acme-1': 'acme-1' }, added: [] });
    expect((await state()).rulesOnly).toHaveLength(1);

    const def = { id: 'acme2', name: 'Acme Two', auth: { type: 'bearer' }, requests: { balance: { url: 'https://api.acme2.example/balance' } }, money: [{ id: 'balance', label: 'Balance', amount: 'balance:$.balance' }] };
    await add({ provider: 'acme2', name: 'Acme Two', custom: def, models: [{ label: 'm', id: 'm' }] });
    config = await state();
    expect(config.custom.map(d => d.id)).toEqual(['acme2']);
    expect(config.providers.find(p => p.id === 'acme2')).toMatchObject({ enabled: true });

    await add({ provider: 'jev', name: 'Jev', enable: { settings: { baseUrl: 'https://jev.example.com' } } });
    expect((await state()).providers.find(p => p.id === 'jev')).toMatchObject({ enabled: true, settings: { baseUrl: 'https://jev.example.com' } });

    await expect(add({ provider: 'openrouter', name: 'OpenRouter', custom: { ...def, id: 'openrouter' } })).rejects.toThrow('built-in provider');
    await expect(add({ provider: 'acme2', name: 'Again', custom: def })).rejects.toThrow('already exists');
    await expect(add({ provider: 'Bad Id', name: 'x' })).rejects.toThrow('not a provider id');
    expect((await state()).custom).toHaveLength(1);
  }, 30_000);

  it('starts the engine on a fresh settings folder and waits for setup before reading anything', async () => {
    const { makeEnv } = await import('./harness.js');
    const { startService } = await import('../src/main.js');
    const e = makeEnv(), appDir = temp();
    const saved = { app: process.env.AUGUR_APP_DIR, keys: process.env.AUGUR_KEYSTORE };
    process.env.AUGUR_APP_DIR = appDir; process.env.AUGUR_KEYSTORE = 'file';
    const pipe = process.platform === 'win32' ? `\\\\.\\pipe\\augurd-engine-${Date.now()}-${Math.floor(Math.random() * 1e6)}` : join(e.root, 'e.sock');
    const svc = await startService({ dir: e.dir, home: e.home, pipe, routesPath: e.routesPath, engine: true });
    cleanup.push(async () => {
      await svc.stop().catch(() => {}); e.dispose();
      if (saved.app === undefined) delete process.env.AUGUR_APP_DIR; else process.env.AUGUR_APP_DIR = saved.app;
      if (saved.keys === undefined) delete process.env.AUGUR_KEYSTORE; else process.env.AUGUR_KEYSTORE = saved.keys;
    });
    expect(svc.engine).not.toBeNull();
    const o = { dir: e.dir, pipe };
    expect((await call('engine_state', { keys: ['firstRun', 'snapshot'] }, o)).state).toEqual({ firstRun: true, snapshot: null });
    await call('engine_call', { method: 'setProviderKey', args: ['minimax', 'apiKey', '  sk-test  '] }, o);
    expect(JSON.parse(readFileSync(join(appDir, 'secrets.json'), 'utf8'))).toEqual({ 'minimax.apiKey': 'sk-test' });
    expect((await call('engine_state', { keys: ['secrets'] }, o)).state.secrets).toContain('minimax.apiKey');
    const { request } = await import('./harness.js');
    expect(await call('submit', request({ text: 'SLEEP 0' }), o)).toMatchObject({ rejected: { code: 'jobs_off' } });
    let release!: () => void, stopped = false;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const flush = vi.spyOn(svc.engine!, 'flush').mockImplementation(() => pending);
    const stopping = svc.stop().then(() => { stopped = true; });
    try {
      await vi.waitFor(() => expect(flush).toHaveBeenCalledTimes(1));
      expect(stopped).toBe(false);
    } finally {
      release();
      await stopping;
      flush.mockRestore();
    }
  }, 30_000);
});

describe('the provider request helper', () => {
  it('sends plain http to this computer, and refuses it anywhere else or after a redirect off the home network', async () => {
    const server = createServer((req, res) => {
      if (req.url === '/away') { res.writeHead(302, { location: 'http://example.com/x' }); res.end(); return; }
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ auth: req.headers.authorization ?? null }));
    });
    await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
    cleanup.push(() => new Promise<void>(r => server.close(() => r())));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    expect(JSON.parse((await httpsRequest({ url: `${base}/hosts`, headers: { Authorization: 'Bearer k' } })).body)).toEqual({ auth: 'Bearer k' });
    await expect(httpsRequest({ url: 'http://example.com/hosts' })).rejects.toThrow('HTTPS is required');
    await expect(httpsRequest({ url: 'http://8.8.8.8/hosts' })).rejects.toThrow('HTTPS is required');
    await expect(httpsRequest({ url: `${base}/away` })).rejects.toThrow('HTTPS is required');
  });

  it('stops reading a response that passes the size limit, whether the length is declared or streamed', async () => {
    const chunk = Buffer.alloc(1024 * 1024, 97);
    const server = createServer((req, res) => {
      if (req.url === '/declared') { res.writeHead(200, { 'content-length': String(9 * chunk.length) }); res.end(); return; }
      if (req.url === '/small') { res.writeHead(200); res.end('ok'); return; }
      res.writeHead(200);
      let sent = 0;
      const more = (): void => { while (sent < 9 && res.write(chunk)) sent++; if (sent < 9) res.once('drain', () => { sent++; more(); }); else res.end(); };
      more();
    });
    await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
    cleanup.push(() => new Promise<void>(r => { server.closeAllConnections(); server.close(() => r()); }));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    expect((await httpsRequest({ url: `${base}/small` })).body).toBe('ok');
    await expect(httpsRequest({ url: `${base}/declared` })).rejects.toThrow('response too large');
    await expect(httpsRequest({ url: `${base}/streamed` })).rejects.toThrow('response too large');
  });

  it('leaves the credentials and body behind when a redirect changes origin', async () => {
    const seen: Array<{ auth: string | null; type: string | null; method: string | undefined; body: string }> = [];
    const target = createServer((req, res) => {
      let body = '';
      req.on('data', c => { body += c; });
      req.on('end', () => {
        seen.push({ auth: req.headers.authorization ?? null, type: req.headers['content-type'] ?? null, method: req.method, body });
        res.writeHead(200); res.end('ok');
      });
    });
    await new Promise<void>(r => target.listen(0, '127.0.0.1', () => r()));
    cleanup.push(() => new Promise<void>(r => target.close(() => r())));
    const there = `http://127.0.0.1:${(target.address() as { port: number }).port}/landing`;
    const origin = createServer((req, res) => { req.resume(); res.writeHead(307, { location: there }); res.end(); });
    await new Promise<void>(r => origin.listen(0, '127.0.0.1', () => r()));
    cleanup.push(() => new Promise<void>(r => origin.close(() => r())));
    const start = `http://127.0.0.1:${(origin.address() as { port: number }).port}/start`;
    await httpsRequest({ url: start, method: 'POST', headers: { Authorization: 'Bearer secret', 'Content-Type': 'application/json' }, body: '{"k":1}' });
    expect(seen).toEqual([{ auth: null, type: 'application/json', method: 'POST', body: '' }]);
  });
});
