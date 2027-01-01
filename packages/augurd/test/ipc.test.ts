import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AUGUR_API_VERSION } from '@augur/dispatch-protocol';
import { watchLedger, call, readToken, ServiceError } from '../src/client.js';
import { startService } from '../src/main.js';
import { AGENT_METHODS, HTTP_DISPATCH_METHODS, IpcServer, attestAgentRequest } from '../src/ipc.js';
import { JOBHOST, makeEnv, request, sleep } from './harness.js';
import type { Env } from './harness.js';

vi.setConfig({ testTimeout: 90000 });
const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });

async function boot(requirePick = false) {
  const e: Env = makeEnv();
  const pipe = process.platform === 'win32' ? `\\\\.\\pipe\\augurd-test-${Date.now()}-${Math.floor(Math.random() * 1e6)}` : join(e.root, 'test.sock');
  writeFileSync(join(e.dir, 'config.json'), JSON.stringify({ requirePick, verifyNamed: 'record', adapters: ['codex-exec', 'exec'], jobhostPath: existsSync(JOBHOST) ? JOBHOST : null }));
  const svc = await startService({ dir: e.dir, home: e.home, pipe, routesPath: e.routesPath, engine: false });
  cleanup.push(async () => { await svc.stop().catch(() => {}); e.dispose(); });
  const o = { dir: e.dir, pipe };
  return { e, svc, pipe, o, stopOnly: () => svc.stop() };
}

async function finished(o: { dir: string; pipe: string }, id: string) {
  for (let i = 0; i < 300; i++) {
    const j = await call('status', { id }, o);
    if (j && !['queued', 'running', 'cancel_requested'].includes(j.state)) return j;
    await sleep(150);
  }
  throw new Error('job did not finish');
}

describe('the dispatch calls the web server may pass on', () => {
  it('keeps execution calls automated and limits owner calls to job alerts, delivery, and gateway administration', () => {
    for (const m of HTTP_DISPATCH_METHODS) expect(AGENT_METHODS.has(m) || ['ledger_settings', 'ledger_settings_set', 'ledger_delivery', 'gateway_admin'].includes(m), m).toBe(true);
    for (const m of ['route_add', 'balance', 'pick_answer', 'human_prompt', 'engine_call']) expect(HTTP_DISPATCH_METHODS.has(m), m).toBe(false);
  });

  it('validates prompt storage and attests replay callers on the web dispatch path', async () => {
    const { e, svc, o } = await boot();
    const server = new IpcServer(svc.supervisor, svc.store, '', () => null);
    const bad = await server.dispatch('submit', request({ cwd: e.root, persistPrompt: 'true' as never }));
    expect(bad).toMatchObject({ rejected: { code: 'bad_request' } });
    const original = await server.dispatch('submit', request({ cwd: e.root, text: 'ENV CODEX_HOME', persistPrompt: true })) as { id: string };
    expect(original).toHaveProperty('id');
    await finished(o, original.id);
    const replay = await server.dispatch('replay', { job: original.id, route: 'raw', caller: { kind: 'cli', interactive: true, session: 'web-session' } }) as { id: string };
    expect(await finished(o, replay.id)).toMatchObject({ state: 'completed', replayOf: original.id, caller: { kind: 'cli', intent: 'automated', session: 'web-session' } });
  });
});

describe('the control endpoint', () => {
  it('lets only the owner manage gateway keys while the listener is disabled', async () => {
    const { o } = await boot();
    expect(await call('gateway_admin', { action: 'list' }, o)).toMatchObject({ port: 0, keys: [], links: [] });
    await expect(call('gateway_admin', { action: 'add', tier: 'sensitive' }, { ...o, role: 'agent' })).rejects.toThrow("owner's");
    const { created } = await call('gateway_admin', { action: 'add', tier: 'sensitive' }, o);
    expect(created?.token.startsWith('augw_')).toBe(true);
    const list = await call('gateway_admin', { action: 'list' }, o);
    expect(list.keys).toEqual([created?.key]);
    expect(Object.hasOwn(list, 'created')).toBe(false);
    expect((await call('gateway_admin', { action: 'revoke', id: created!.key.id }, o)).keys).toEqual([]);
  });
  it('stamps a replay from the connection without copying the original attribution', async () => {
    const { o, e } = await boot();
    const original = await call('submit', request({ text: 'SLEEP 0', cwd: e.root, persistPrompt: true, stamp: { sessionId: 'original' } }), o) as { id: string };
    await finished(o, original.id);
    const replay = await call('replay', { job: original.id, route: 'raw', caller: { kind: 'cli' } }, { ...o, stamp: { sessionId: 'replay-session', origin: 'cli', summary: 'Read notes' } }) as { id: string };
    const record = await finished(o, replay.id);
    expect(record.ledger).toMatchObject({ stamp: { sessionId: 'replay-session', origin: 'cli' }, summary: 'Read notes', summarySource: 'caller', attribution: { session: 'stamped', origin: 'stamped' } });
  });
  it('lets only the owner round trip live job alert settings and inspect delivery status', async () => {
    const { o, svc } = await boot();
    expect(await call('ledger_settings', undefined, o)).toMatchObject({ stalled: true, usualMultiple: 3, minSamples: 8, stallMinutes: 10, webhookFormat: 'augur' });
    await call('ledger_settings_set', { key: 'ledgerAlerts.failed', value: 'false' }, o);
    await call('ledger_settings_set', { key: 'stallMinutes', value: '5' }, o);
    await call('ledger_settings_set', { key: 'ledgerAlerts.webhookFormat', value: 'cresset' }, o);
    expect(svc.config.ledgerAlerts.webhookFormat).toBe('event');
    expect(svc.config.ledgerAlerts.failed).toBe(false); expect(svc.config.stallMinutes).toBe(5);
    expect(await call('ledger_settings', undefined, o)).toMatchObject({ failed: false, stallMinutes: 5, webhookFormat: 'cresset' });
    expect(await call('ledger_delivery', undefined, o)).toEqual(expect.arrayContaining([expect.objectContaining({ sink: 'outbox' })]));
    await expect(call('ledger_settings_set', { key: 'requirePick', value: 'false' }, o)).rejects.toThrow('invalid');
    for (const method of ['ledger_settings', 'ledger_settings_set', 'ledger_delivery'] as const) await expect(call(method, undefined as never, { ...o, role: 'agent' })).rejects.toThrow("owner's");
  });
  it('serves session queries, counts, chains, and a replayable ledger watch to agent callers', async () => {
    const { o, svc, e } = await boot();
    svc.config.maxConcurrent = 0;
    const stamp = { sessionId: 'host-session', sessionTitle: 'Review', origin: 'mcp' as const, summary: 'Read notes' };
    const agent = { ...o, role: 'agent' as const, stamp };
    const first = await call('submit', request({ text: 'PRIVATE_PROMPT', cwd: e.root }), agent) as { id: string };
    const found = await call('ledger_list', { session: stamp.sessionId }, agent);
    expect(found.jobs).toMatchObject([{ localId: first.id, summary: 'Read notes', summarySource: 'caller', stamp: { sessionId: stamp.sessionId } }]);
    expect(await call('ledger_counts', { session: stamp.sessionId }, agent)).toMatchObject({ queued: 1 });
    expect(await call('ledger_get', { id: found.jobs[0]!.id }, agent)).toMatchObject({ job: { localId: first.id }, children: [], retries: [] });
    const before = await call('ledger_changes', {}, agent), seen: Array<{ cursor: string; job: { localId: string } }> = [];
    const watch = await watchLedger(before.cursor, { change: change => seen.push(change) }, agent);
    cleanup.push(() => watch.close());
    const second = await call('submit', request({ text: 'PRIVATE_PROMPT_2', cwd: e.root }), agent) as { id: string };
    for (let i = 0; i < 30 && !seen.some(change => change.job.localId === second.id); i++) await sleep(50);
    expect(seen.some(change => change.job.localId === second.id)).toBe(true);
    expect(JSON.stringify(await call('ledger_changes', {}, agent))).not.toContain('PRIVATE_PROMPT');
    expect(await call('ledger_nodes', undefined, agent)).toEqual([]);
    expect(await call('ledger_refresh', undefined, agent)).toEqual([]);
    await expect(call('ledger_list', { limit: 0 }, agent)).rejects.toBeInstanceOf(ServiceError);
    await expect(watchLedger('0', { change: () => {} }, { ...o, token: 'wrong' })).rejects.toBeInstanceOf(ServiceError);
  });
  it('reads and watches session metadata through the existing calls with the same cursor', async () => {
    const { o, svc, e } = await boot(); svc.config.maxConcurrent = 0;
    const agent = { ...o, role: 'agent' as const };
    const before = await call('ledger_changes', { channel: 'sessions' }, agent);
    const sessions: string[] = [];
    const watch = await watchLedger(before.cursor, { change: change => sessions.push(change.session.sessionId) }, { ...agent, channel: 'sessions' });
    cleanup.push(() => watch.close());
    const result = await call('submit', request({ text: 'PRIVATE_SESSION_PROMPT', cwd: e.root, stamp: { sessionId: 'new-session', sessionTitle: 'Notes' } }), agent) as { id: string };
    expect(result).toHaveProperty('id');
    for (let i = 0; i < 30 && !sessions.length; i++) await sleep(50);
    expect(new Set(sessions)).toEqual(new Set(['new-session']));
    const cursorBeforeRead = svc.store.ledger.globalCursor();
    const read = await call('ledger_changes', { since: before.cursor, channel: 'sessions' }, agent);
    expect(read.changes.length).toBeGreaterThan(0);
    for (const change of read.changes) expect(change).toMatchObject({ channel: 'sessions', session: { sessionId: 'new-session', title: 'Notes' } });
    expect(BigInt(read.cursor)).toBeGreaterThanOrEqual(BigInt(cursorBeforeRead));
    expect(BigInt(read.cursor)).toBeLessThanOrEqual(BigInt(svc.store.ledger.globalCursor()));
    expect(JSON.stringify(read)).not.toContain('PRIVATE_SESSION_PROMPT');
    expect((await call('ledger_changes', { since: before.cursor }, agent)).changes.every(change => change.channel === 'jobs')).toBe(true);
  });

  it('turns away JSON that is not an object without stopping the service', async () => {
    const { o, pipe } = await boot();
    const net = await import('node:net');
    const reply = await new Promise<string>((resolve, reject) => {
      const sock = net.connect(pipe);
      let got = '';
      sock.on('connect', () => sock.write('null\n'));
      sock.on('data', d => { got += d.toString(); sock.destroy(); resolve(got); });
      sock.on('error', reject);
    });
    expect(JSON.parse(reply.trim())).toMatchObject({ error: { code: 'bad_json' } });
    expect(await call('ping', undefined, o)).toMatchObject({ pid: process.pid });
  });

  it('answers a caller that holds the token, and turns away one that does not', async () => {
    const { o, e } = await boot();
    expect(await call('ping', undefined, o)).toMatchObject({ pid: process.pid, version: 1, apiVersion: AUGUR_API_VERSION });
    await expect(call('ping', undefined, { ...o, token: 'x'.repeat(64) })).rejects.toMatchObject({ code: 'unauthorized' });
    await expect(call('ping', undefined, { ...o, token: 123 as never })).rejects.toMatchObject({ code: 'unauthorized' });
    expect(await call('ping', undefined, o)).toMatchObject({ pid: process.pid });
    expect(readToken(e.dir)).toHaveLength(64);
    await expect(call('ping', undefined, { ...o, dir: join(e.root, 'nowhere') })).rejects.toBeInstanceOf(ServiceError);
  });

  it('gives an agent its own token that runs work and reads results but speaks for no one', async () => {
    const { o, e } = await boot();
    const agent = { ...o, role: 'agent' as const };
    expect(readToken(e.dir, 'agent')).toHaveLength(64);
    expect(readToken(e.dir, 'agent')).not.toBe(readToken(e.dir));
    expect(await call('ping', undefined, agent)).toMatchObject({ pid: process.pid });
    expect(await call('routes', undefined, agent)).toBeTruthy();
    expect(await call('alias_refresh', {}, o)).toMatchObject({ offers: [], flags: [], noListing: [] });
    for (const [method, params] of [['human_prompt', { session: 's', text: 'use the big model' }], ['pick_answer', { id: 'x', model: 'm' }], ['grade_label', { id: 'x', label: 'agree' }], ['label', { id: 'x', result: 'met' }], ['engine_call', { method: 'getConfig', args: [] }], ['conversations', undefined], ['alias_refresh', {}], ['backlog_run', { dryRun: true }], ['backlog_drop', { id: 'x' }]] as const)
      await expect(call(method as never, params as never, agent)).rejects.toMatchObject({ message: expect.stringContaining('may not use') });
    for (const [method, params] of [['prose_run', {}], ['prose_approve', { id: 'x' }]] as const)
      await expect(call(method as never, params as never, agent)).rejects.toMatchObject({ message: expect.stringContaining('may not use') });
    for (const method of ['alias_accept', 'alias_reject']) await expect(call(method as never, undefined as never, o)).rejects.toMatchObject({ message: expect.stringContaining('unknown method') });
    await expect(call('ping', undefined, { ...o, token: readToken(e.dir, 'agent'), role: undefined })).resolves.toBeTruthy();
    await expect(call('human_prompt', { session: 's', text: 'x' }, o)).resolves.toBeTruthy();
  });

  it('runs an explicitly requested premium route without a pick or current Codex receipt', async () => {
    const { o, e, svc } = await boot(true), agent = { ...o, role: 'agent' as const };
    const path = join(e.home, 'policy.json'), policy = JSON.parse(readFileSync(path, 'utf8'));
    writeFileSync(path, JSON.stringify({ ...policy, balance: { gate: { premium: ['test/ask'] } } }));
    const thread = '246376fb-5207-4e85-8a70-5ec80b6c6585', turn = '80a10d58-2081-4efd-b826-218a90277189';
    const choice = { session: thread, turn, model: 'test/ask' };
    const job = request({ route: 'ask', caller: { kind: 'mcp', session: thread, codexTurn: turn } }, e.root);
    await expect(call('human_codex_choice', choice, agent)).rejects.toMatchObject({ message: expect.stringContaining('may not use') });
    const withoutReceipt = await call('submit', job, agent);
    if ('rejected' in withoutReceipt) throw new Error(withoutReceipt.rejected.reason);
    expect(await finished(o, withoutReceipt.id)).toMatchObject({ state: 'completed', route: 'ask' });
    const server = new IpcServer(svc.supervisor, svc.store, '', () => null);
    await expect(server.dispatch('submit', job)).resolves.toMatchObject({ id: expect.any(String) });
    const result = await call('submit', job, agent);
    if ('rejected' in result) throw new Error(result.rejected.reason);
    expect(await finished(o, result.id)).toMatchObject({ state: 'completed', route: 'ask' });
  });

  it.each([
    ['an exclusion', { exclude: ['test/fake'] }, /excluded/],
    ['a daily cap', { caps: { 'test/fake': { perDay: 1 } } }, /last 24 hours/],
    ['a session cap', { caps: { 'test/fake': { perSession: 1 } } }, /this session/],
  ])('applies %s to an automated pick with a naming claim', async (_limit, balance, why) => {
    const { o, e, svc } = await boot(true), agent = { ...o, role: 'agent' as const };
    const path = join(e.home, 'policy.json'), policy = JSON.parse(readFileSync(path, 'utf8'));
    writeFileSync(path, JSON.stringify({ ...policy, balance }));
    const params = { activity: 'write_code', dataTier: 'internal', session: 's1', best: true } as const;
    const now = Date.now();
    svc.store.addPick({ ...params, at: now - 2 * 3600000, model: 'test/fake', named: null, cleared: [] });

    const result = await call('pick', { ...params, named: 'test/fake' }, agent);
    expect(result).toMatchObject({ pick: 'test/sandboxed', blocked: expect.arrayContaining([{ model: 'test/fake', why: expect.stringMatching(why) }]) });
    const [stored] = svc.store.picksSince(now);
    expect(stored).toMatchObject({ model: 'test/sandboxed', named: null });
    expect(stored?.cleared).not.toContain('test/fake');
    const job = request({ caller: { kind: 'mcp', session: params.session } }, e.root);
    await expect(call('submit', job, agent)).resolves.toMatchObject({ id: expect.any(String) });
  });

  it('checks role choice permission and keeps training and caps on role choices', async () => {
    const { o, e, svc } = await boot(true), agent = { ...o, role: 'agent' as const };
    const path = join(e.home, 'policy.json'), policy = JSON.parse(readFileSync(path, 'utf8'));
    const role = { activity: 'write_code', candidates: ['test/fake'] };
    const balance = { caps: { 'test/fake': { perSession: 1 } }, tiers: { 'test/fake': 'strong' }, training: { enabled: true, min: 2, spot: 0, askDepths: [] } };
    writeFileSync(path, JSON.stringify({ ...policy, balance, roles: { fixed: { ...role, callerChooses: false }, selectable: { ...role, callerChooses: true } } }));
    const params = { activity: 'write_code', dataTier: 'internal', session: 's1', role: 'selectable' } as const;
    const choice = { choice: 'test/fake' };

    await expect(call('pick', { ...params, ...choice, role: 'fixed' }, agent)).resolves.toHaveProperty('error');
    const outside = { choice: 'test/sandboxed' };
    await expect(call('pick', { ...params, ...outside }, agent)).resolves.toHaveProperty('error');
    await expect(call('pick', { ...params, named: 'test/fake' }, agent)).resolves.toMatchObject({ pick: null });
    const result = await call('pick', { ...params, ...choice }, agent);
    expect(result).toMatchObject({ pick: 'test/fake', proposal: { pending: true } });
    expect(svc.store.picksSince(0)).toEqual([]);
    const job = request({ caller: { kind: 'mcp', session: params.session } }, e.root);
    await expect(call('submit', job, agent)).resolves.toMatchObject({ id: expect.any(String) });

    expect('error' in result ? result : result.pickId).toBeTypeOf('string');
    if ('error' in result || !result.pickId) throw new Error('Missing pick ID.');
    await expect(call('pick_answer', { id: result.pickId, model: 'test/fake' }, o)).resolves.toMatchObject({ ok: true });
    expect(svc.store.picksSince(0)).toMatchObject([{ model: 'test/fake', named: null }]);
    await expect(call('pick', { ...params, ...choice }, agent)).resolves.toMatchObject({ pick: null, blocked: expect.arrayContaining([{ model: 'test/fake', why: expect.stringContaining('capped') }]) });
  });

  it('keeps gate status and balance read only for agent tokens across a usage change', async () => {
    const { o, e } = await boot(), agent = { ...o, role: 'agent' as const }, statePath = join(e.dir, 'gate-state.json'), policyPath = join(e.home, 'policy.json');
    const p = JSON.parse(readFileSync(policyPath, 'utf8'));
    p.balance = { gate: { premium: ['test/fake'], paceLift: ['test/fake'], open: 20, close: 10 } };
    writeFileSync(policyPath, JSON.stringify(p));
    const saved = JSON.stringify({ state: { test: false }, at: new Date().toISOString(), week: Math.floor(Date.now() / (7 * 86400000)) }) + '\n';
    writeFileSync(statePath, saved);
    const now = Date.now(), windowSeconds = 7 * 86400;
    writeFileSync(join(e.home, 'usage.json'), JSON.stringify({ providers: { test: { fetchedAt: new Date(now).toISOString(), meters: [{ id: 'weekly', windowKind: 'weekly', usedPct: 30, windowSeconds, resetsAt: new Date(now + windowSeconds * 500).toISOString() }] } } }));
    const status = await call('gate_status', undefined, agent);
    expect('error' in status ? status : status.providers[0]?.state).toBe('open');
    expect(readFileSync(statePath, 'utf8')).toBe(saved);
    await call('balance', {}, agent);
    expect(readFileSync(statePath, 'utf8')).toBe(saved);
  });

  it('strips the claims that would stand in for the owner from an agent job request', () => {
    const base = request({ text: 'hi', cwd: '.' });
    const forged = attestAgentRequest({
      ...base, named: true, allow: ['unpicked', 'exhausted'], released: true,
      browserSchedule: { name: 'Daily report', proof: 'a'.repeat(64) },
      caller: { kind: 'cli', interactive: true, session: 's1', label: 'x' },
    });
    expect(forged.named).toBeUndefined(); expect(forged.allow).toBeUndefined();
    expect(forged.released).toBeUndefined();
    expect(forged.browserSchedule).toBeUndefined();
    expect(forged.caller).toEqual({ kind: 'cli', session: 's1', label: 'x', intent: 'automated' });
    for (const m of ['human_prompt', 'pick_answer', 'grade_label', 'label', 'engine_call', 'engine_state', 'grade', 'apply']) expect(AGENT_METHODS.has(m), m).toBe(false);
    expect(AGENT_METHODS.has('alias_refresh')).toBe(false);
    for (const m of ['alias_accept', 'alias_reject']) expect(AGENT_METHODS.has(m), m).toBe(false);
    for (const m of ['submit', 'pick', 'result', 'route_add', 'routes', 'cancel']) expect(AGENT_METHODS.has(m), m).toBe(true);
    for (const m of ['backlog_run', 'backlog_drop']) expect(AGENT_METHODS.has(m), m).toBe(false);
    for (const m of ['backlog_add', 'backlog_list', 'backlog_status']) expect(AGENT_METHODS.has(m), m).toBe(true);
    expect(AGENT_METHODS.has('backlog_approve')).toBe(false);
  });

  it('attests agent backlog authorship and requires owner approval', async () => {
    const { o, e } = await boot(), agent = { ...o, role: 'agent' as const };
    const item = { requester: 'agent', repo: 'repo', task: 'work', prompt: { text: 'work' }, activity: 'write_code', data: 'internal', route: 'fake', lower: 'test/ask', cwd: e.root, tools: 'write', output: 'write_files' };
    const result = await call('backlog_add', { item }, agent) as { id: string; author: string; status: string };
    expect(result).toMatchObject({ author: 'agent', status: 'awaiting-approval' });
    expect(await call('backlog_list', undefined, o)).toContainEqual(expect.objectContaining({ id: result.id, status: 'awaiting-approval' }));
    await expect(call('backlog_approve', { id: result.id }, agent)).rejects.toMatchObject({ message: expect.stringContaining('may not use') });
    await expect(call('backlog_add', { item: { ...item, author: 'owner', status: 'queued', released: true } }, agent)).resolves.toMatchObject({ error: expect.stringContaining('Unknown item field') });
    expect(await call('backlog_approve', { id: result.id }, o)).toMatchObject({ author: 'agent', status: 'queued' });
  });

  it('refuses released on owner and agent submit requests', async () => {
    const { o } = await boot(), base = request({ text: 'hi', cwd: '.' });
    await expect(call('submit', { ...base, released: true }, o)).rejects.toMatchObject({ message: expect.stringContaining('Only the service runner') });
    await expect(call('submit', { ...base, released: true }, { ...o, role: 'agent' })).rejects.toMatchObject({ message: expect.stringContaining('Only the service runner') });
    await expect(call('submit', { ...base, allow: ['unpicked'] }, { ...o, role: 'agent' })).rejects.toMatchObject({ message: expect.stringContaining('cannot skip the pick check') });
  });

  it('runs a job end to end through the pipe and shows its record, events, logs and result', async () => {
    const { o, e } = await boot();
    const sub = await call('submit', request({ text: 'WRITE out.txt\nENV CODEX_HOME', expectFile: 'out.txt', cwd: e.root }), o);
    expect('id' in sub).toBe(true);
    const id = (sub as { id: string }).id;
    const job = await finished(o, id);
    expect(job).toMatchObject({ state: 'completed', route: 'fake', usage: { inputTokens: 1200 } });
    const events = await call('events', { id }, o);
    expect(events.map(x => x.kind)).toContain('artifact_validated');
    expect((await call('logs', { id }, o))!.text).toContain('turn.completed');
    expect((await call('result', { id }, o))!.answer).toBe('final message');
    expect((await call('list', { limit: 5 }, o)).map(j => j.id)).toContain(id);
    expect(await call('status', { id: 'missing' }, o)).toBeNull();
  });

  it('keeps and replays a job through the pipe for an attested caller', async () => {
    const { o, e } = await boot(), agent = { ...o, role: 'agent' as const };
    const original = await call('submit', request({ cwd: e.root, text: 'ENV CODEX_HOME', persistPrompt: true }), o) as { id: string };
    await finished(o, original.id);
    const caller = { kind: 'cli' as const, interactive: true, session: 'replay-session' };
    const replay = await call('replay', { job: original.id, route: 'raw', caller }, agent) as { id: string };
    expect(replay).toHaveProperty('id');
    expect(await finished(o, replay.id)).toMatchObject({ state: 'completed', replayOf: original.id, caller: { kind: 'cli', session: 'replay-session', intent: 'automated' } });
    expect(readFileSync(join(e.dir, 'jobs', replay.id, 'prompt.txt'), 'utf8')).toBe('ENV CODEX_HOME');
    expect((await call('status', { id: original.id }, o))?.replayOf).toBeNull();
    expect(await call('replay', { job: original.id, route: 'pub', caller }, agent)).toMatchObject({ rejected: { code: 'data_tier_too_high' } });
  });

  it('records text lengths and labels each figure in the accounting answer, using the owner\'s rate card', async () => {
    const { o, e } = await boot();
    const text = 'WRITE out.txt\nENV CODEX_HOME';
    const id = (await call('submit', request({ text, expectFile: 'out.txt', cwd: e.root }), o) as { id: string }).id;
    const job = await finished(o, id);
    expect(job).toMatchObject({ promptChars: text.length, answerChars: 'final message'.length });
    const bare = await call('accounting', {}, o);
    expect(bare.jobs[0]).toMatchObject({ id, model: 'test/fake', accounted: { inputTokens: { value: 1200, provenance: 'reported' }, costUsd: null } });
    mkdirSync(join(e.home, 'dispatch'), { recursive: true });
    writeFileSync(join(e.home, 'dispatch', 'rates.json'), JSON.stringify({ 'test/fake': { inputPerM: 1_000_000, outputPerM: 0 }, broken: { inputPerM: 'x' } }));
    // The job's usage includes cached tokens, so a rate with no cached price gives no cost rather than a guess.
    const unpriced = await call('accounting', {}, o);
    expect(unpriced.ratedModels).toEqual(['test/fake']);
    expect(unpriced.jobs[0]!.accounted.costUsd).toBeNull();
    writeFileSync(join(e.home, 'dispatch', 'rates.json'), JSON.stringify({ 'test/fake': { inputPerM: 1_000_000, outputPerM: 0, cachedReadPerM: 0 } }));
    const rated = await call('accounting', {}, o);
    expect(rated.jobs[0]!.accounted.costUsd).toMatchObject({ value: 200, provenance: 'derived' });
    expect(rated.routes.fake!.totals).toMatchObject({ jobs: 1, costJobs: 1 });
  });

  it('reports a rejection to the caller and lists routes without their options', async () => {
    const { o, e } = await boot();
    const rej = await call('submit', request({ route: 'missing' }, e.root), o);
    expect(rej).toMatchObject({ rejected: { code: 'unknown_route' } });
    const routes = await call('routes', undefined, o);
    expect(routes.find(r => r.name === 'fake')).toEqual({
      name: 'fake', model: 'test/fake', adapter: 'codex-exec', destination: null, problem: null,
      capabilities: { attachments: [], vision: false, embed: false, transcribe: false },
      runtimes: { harnessed: 'fake' },
    });
    expect(JSON.stringify(routes)).not.toContain('prefixArgs');
  });

  it('carries only destination hosts in route data for model confirmation', async () => {
    const { o, e } = await boot();
    e.writeRoutes({
      remote: { model: 'test/new', adapter: 'openai-api', options: { baseUrl: 'https://api.example:8443/private-path?private-query', model: 'new', keySource: 'store' } },
      other: { model: 'test/new', adapter: 'openai-api', options: { baseUrl: 'https://other.example/v1', model: 'new' } },
      invalid: { model: 'test/new', adapter: 'openai-api', options: { baseUrl: 'invalid', model: 'new' } },
    });
    const routes = await call('routes', undefined, o);
    expect(routes).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'remote', model: 'test/new', destination: 'api.example:8443' }),
      expect.objectContaining({ name: 'other', model: 'test/new', destination: 'other.example' }),
      expect.objectContaining({ name: 'invalid', destination: null }),
    ]));
    expect(JSON.stringify(routes)).not.toMatch(/private-path|private-query|baseUrl|keySource/);
  });

  it('keeps a running job going when the service stops, and a new service picks it up', async () => {
    const { o, e, stopOnly, pipe } = await boot();
    const sub = await call('submit', request({ text: 'WRITE kept.txt\nSLEEP 4', expectFile: 'kept.txt', cwd: e.root }), o) as { id: string };
    for (let i = 0; i < 100 && (await call('status', { id: sub.id }, o))?.state !== 'running'; i++) await sleep(100);
    await sleep(800);
    await stopOnly();
    await expect(call('ping', undefined, { ...o, timeoutMs: 2000 })).rejects.toBeInstanceOf(ServiceError);
    const again = await startService({ dir: e.dir, home: e.home, pipe, routesPath: e.routesPath, engine: false });
    cleanup.push(() => again.stop());
    const job = await finished(o, sub.id);
    expect(job.state).toBe('completed');
    expect((await call('events', { id: sub.id }, o)).map(x => x.kind)).toContain('reconciled');
  });

  it('refuses to start a second service on the same endpoint', async () => {
    const { e, pipe } = await boot();
    await expect(startService({ dir: e.dir, home: e.home, pipe, routesPath: e.routesPath, engine: false })).rejects.toMatchObject({ code: 'EADDRINUSE' });
  });
});

describe('the token file', () => {
  it('is created once and kept across restarts', async () => {
    const { e, stopOnly, pipe } = await boot();
    const first = readFileSync(join(e.dir, 'token'), 'utf8');
    await stopOnly();
    const again = await startService({ dir: e.dir, home: e.home, pipe, routesPath: e.routesPath, engine: false });
    cleanup.push(() => again.stop());
    expect(readFileSync(join(e.dir, 'token'), 'utf8')).toBe(first);
  });
});
