import { existsSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFleet } from '@augur/core';
import { DecisionLog } from '../src/decisions.js';
import { readGate } from '../src/balance-files.js';
import { attestAgentRequest } from '../src/ipc.js';
import { ROUTES, makeEnv, request, submitOk, terminal, until } from './harness.js';
import type { Env } from './harness.js';

vi.setConfig({ testTimeout: 90000 });
const envs: Env[] = [];
afterEach(() => { while (envs.length) envs.pop()!.dispose(); });
const setup = (...a: Parameters<typeof makeEnv>) => { const e = makeEnv(...a); envs.push(e); return e; };
const caller = (session: string) => ({ kind: 'other' as const, label: 'test', session });

describe('picks through the service', () => {
  it('records surplus lifts only for models the caller did not name', async () => {
    const e = setup(), policyPath = join(e.home, 'policy.json'), p = JSON.parse(readFileSync(policyPath, 'utf8'));
    p.balance = { gate: { premium: ['test/fake', 'test/ask'], paceLift: ['test/fake', 'test/ask'], surplus: { hours: 12, open: 10, close: 5, margin: 5, countdown: ['test'] } } };
    writeFileSync(policyPath, JSON.stringify(p));
    const now = Date.now();
    writeFileSync(join(e.home, 'usage.json'), JSON.stringify({ providers: { test: { fetchedAt: new Date(now).toISOString(), meters: [{ id: 'weekly', windowKind: 'weekly', usedPct: 90, windowSeconds: 604800, resetsAt: new Date(now + 6 * 3600000).toISOString() }] } } }));
    e.sup.tick();
    const named = await e.sup.pick({ activity: 'write_code', dataTier: 'internal', named: 'test/fake' });
    if ('error' in named) throw new Error(named.error);
    const namedLiftRows = readGate(e.home).filter(row => row.kind === 'surplus-lifted');
    expect(namedLiftRows.map(row => row.label)).toContain('test/ask');
    expect(namedLiftRows.map(row => row.label)).not.toContain('test/fake');
    const unnamed = await e.sup.pick({ activity: 'write_code', dataTier: 'internal' });
    if ('error' in unnamed) throw new Error(unnamed.error);
    const allLiftRows = readGate(e.home).filter(row => row.kind === 'surplus-lifted');
    expect(allLiftRows.map(row => row.label)).toEqual(expect.arrayContaining(['test/fake', 'test/ask']));
  });

  it('persists gate hysteresis across ticks and a service restart', () => {
    const e = setup(), policyPath = join(e.home, 'policy.json'), statePath = join(e.dir, 'gate-state.json');
    const p = JSON.parse(readFileSync(policyPath, 'utf8'));
    p.balance = { gate: { premium: ['test/fake'], paceLift: ['test/fake'], open: 20, close: 10 } };
    writeFileSync(policyPath, JSON.stringify(p));
    // The usage reader caches by modification time and size, and these rewrites are all the same length, so each write gets its own mtime.
    let tick = 0;
    const setGap = (gap: number) => {
      const now = Date.now(), windowSeconds = 7 * 86400, stamp = Math.floor(now / 1000) + ++tick;
      writeFileSync(join(e.home, 'usage.json'), JSON.stringify({ providers: { test: { fetchedAt: new Date(now).toISOString(), meters: [{ id: 'weekly', windowKind: 'weekly', usedPct: 50 - gap, windowSeconds, resetsAt: new Date(now + windowSeconds * 500).toISOString() }] } } }));
      utimesSync(join(e.home, 'usage.json'), stamp, stamp);
    };
    setGap(20); e.sup.tick();
    expect(JSON.parse(readFileSync(statePath, 'utf8')).state.test).toBe(true);
    const restarted = e.make();
    setGap(15); restarted.tick();
    expect(JSON.parse(readFileSync(statePath, 'utf8')).state.test).toBe(true);
    setGap(9); restarted.tick();
    expect(JSON.parse(readFileSync(statePath, 'utf8')).state.test).toBe(false);
  });

  it('keeps the persisted gate file unchanged for a preview whose usage opens it', async () => {
    const e = setup(), policyPath = join(e.home, 'policy.json'), statePath = join(e.dir, 'gate-state.json');
    const p = JSON.parse(readFileSync(policyPath, 'utf8'));
    p.balance = { gate: { premium: ['test/fake'], paceLift: ['test/fake'], open: 20, close: 10 } };
    writeFileSync(policyPath, JSON.stringify(p));
    const saved = '{"state":{"test":false},"at":"2026-10-01T00:00:00.000Z"}\n';
    writeFileSync(statePath, saved);
    const now = Date.now(), windowSeconds = 7 * 86400;
    writeFileSync(join(e.home, 'usage.json'), JSON.stringify({ providers: { test: { fetchedAt: new Date(now).toISOString(), meters: [{ id: 'weekly', windowKind: 'weekly', usedPct: 30, windowSeconds, resetsAt: new Date(now + windowSeconds * 500).toISOString() }] } } }));
    await e.sup.pick({ activity: 'write_code', dataTier: 'internal', preview: true });
    expect(readFileSync(statePath, 'utf8')).toBe(saved);
  });

  it('ranks the models a task may use, leaves out the ones that fail a rule, and names the routes that reach each', async () => {
    const e = setup();
    const r = await e.sup.pick({ activity: 'write_code', dataTier: 'internal' });
    if ('error' in r) throw new Error(r.error);
    expect(r.ranking.map(x => x.model)).toEqual(expect.arrayContaining(['test/fake', 'test/patch', 'test/sandboxed']));
    expect(r.blocked.find(b => b.model === 'test/ask')?.why).toMatch(/ask first/);
    expect(r.blocked.find(b => b.model === 'test/public')?.why).toMatch(/cleared for public data/);
    expect(r.routes['test/fake']).toEqual(expect.arrayContaining(['fake', 'raw', 'boss']));
    expect(await e.sup.pick({ activity: 'write_code', dataTier: 'internal', named: 'test/ask' })).toMatchObject({ ranking: expect.arrayContaining([expect.objectContaining({ model: 'test/ask' })]) });
  });

  it('answers without a policy and for an unknown activity', async () => {
    const e = setup();
    expect(await e.sup.pick({ activity: 'nonsense' as never, dataTier: 'internal' })).toHaveProperty('error');
    const bare = setup(); (bare.sup as unknown as { d: { policy: () => null } }).d.policy = () => null;
    expect(await bare.sup.pick({ activity: 'write_code', dataTier: 'internal' })).toHaveProperty('error');
  });

  it('reports pressure only when both policy.json and usage.json exist', () => {
    const e = setup();
    expect(e.sup.pressure()).toBeNull();
    e.writeUsage(40);
    const p = e.sup.pressure();
    expect(p?.pressure.test?.headroom).toBeGreaterThan(0);
    expect(p?.factors['test/fake']).toBeGreaterThan(0);
  });

  it('refuses a job whose model nobody picked when picks are required, and accepts it after a pick, a name or an override', async () => {
    const e = setup({ requirePick: true });
    const asOne = (over: object = {}) => request({ text: 'SLEEP 0', ...over, caller: caller('s1') } as never, e.root);
    expect(e.sup.submit(asOne())).toMatchObject({ rejected: { code: 'not_picked' } });
    const picked = await e.sup.pick({ activity: 'write_code', dataTier: 'internal', session: 's1', fits: { 'test/fake': 1 } });
    if ('error' in picked) throw new Error(picked.error);
    expect(picked.pick).toBe('test/fake');
    const id = submitOk(e.sup, asOne());
    expect((await terminal(e.sup, e.store, id)).state).toBe('completed');
    // Another caller's pick does not count.
    expect(e.sup.submit({ ...asOne(), caller: caller('s2') })).toMatchObject({ rejected: { code: 'not_picked' } });
    // A model the pick cleared but ranked lower goes ahead with a note.
    await e.sup.pick({ activity: 'write_code', dataTier: 'public', session: 's1', fits: { 'test/fake': 1, 'test/public': 0 } });
    const cleared = e.sup.submit(asOne({ route: 'pub', dataTier: 'public' }));
    expect('warnings' in cleared && cleared.warnings.some(w => /cleared/.test(w))).toBe(true);
    // Named, and the override, both skip the check, and the override is recorded.
    const other = setup({ requirePick: true });
    const named = other.sup.submit({ ...request({ text: 'SLEEP 0' }, other.root), named: true, caller: caller('s9') });
    expect('id' in named).toBe(true);
    const forced = other.sup.submit({ ...request({ text: 'SLEEP 0' }, other.root), allow: ['unpicked'], caller: caller('s9') });
    expect('id' in forced).toBe(true);
    expect(other.store.events((forced as { id: string }).id).map(x => x.kind)).toContain('checks_overridden');
  });

  it('draws unless the caller asks for the top, and a preview records nothing', async () => {
    const e = setup();
    (e.sup as unknown as { d: { decisions: DecisionLog } }).d.decisions = new DecisionLog(e.dir, { recordTasks: false });
    const preview = await e.sup.pick({ activity: 'write_code', dataTier: 'internal', fits: { 'test/fake': 1 }, preview: true, seed: 7 });
    if ('error' in preview) throw new Error(preview.error);
    expect(preview.drawn).toBe(false);
    expect(preview.seed).toBeNull();
    expect(preview.pick).toBe('test/fake');
    expect(existsSync(join(e.dir, 'decisions.jsonl'))).toBe(false);
    expect(e.store.picksSince(0)).toEqual([]);
    const best = await e.sup.pick({ activity: 'write_code', dataTier: 'internal', best: true, seed: 7 });
    if ('error' in best) throw new Error(best.error);
    expect(best.drawn).toBe(false);
    expect(best.seed).toBeNull();
    expect(best.pick).toBe(best.ranking[0]?.model);
    const drawn = await e.sup.pick({ activity: 'write_code', dataTier: 'internal', fits: { 'test/fake': 1 }, seed: 7 });
    if ('error' in drawn) throw new Error(drawn.error);
    expect(drawn).toMatchObject({ pick: 'test/fake', drawn: true, seed: '7' });
    const row = e.store.picksSince(0).find(p => p.seed === '7');
    expect(row).toMatchObject({ model: 'test/fake', drawn: true, seed: '7' });
    expect(row?.odds).toBeGreaterThan(0);
    const lines = readFileSync(join(e.dir, 'decisions.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l) as { seed?: string; odds?: number; drawn?: boolean });
    expect(lines.find(l => l.seed === '7')).toMatchObject({ drawn: true, odds: row?.odds });
    e.store.db.prepare('insert into picks(at,session,model,activity,data_tier,named,cleared) values(1,null,?,?,?,null,?)').run('test/old', 'write_code', 'internal', '[]');
    const old = e.store.picksSince(0).find(p => p.at === 1);
    expect(old).toEqual({ at: 1, session: null, model: 'test/old', activity: 'write_code', dataTier: 'internal', named: null, cleared: [] });
  });

  it('leaves picks unchecked when they are not required', () => {
    const e = setup();
    expect('id' in e.sup.submit(request({ text: 'SLEEP 0' }, e.root))).toBe(true);
  });

  it('denies a job for a provider that is over its limit and names the reason', () => {
    const e = setup(); e.writeUsage(99);
    expect(e.sup.submit(request({ text: 'SLEEP 0' }, e.root))).toMatchObject({ rejected: { code: 'quota_denied' } });
    expect(Object.keys(ROUTES).length).toBeGreaterThan(0);
  });
});

describe('fleet chain admission', () => {
  it.each([
    { name: 'refuses regulated data when a fallback is limited to internal', dataTier: 'regulated', chain: ['gemma-4-12b', 'gemma-4-12b-uncensored@local'], allowed: false },
    { name: 'admits internal data when a fallback is limited to internal', dataTier: 'internal', chain: ['gemma-4-12b', 'gemma-4-12b-uncensored@local'], allowed: true },
    { name: 'admits regulated data when every link permits it', dataTier: 'regulated', chain: ['gemma-4-12b', 'gemma-4-e4b-it-qat'], allowed: true },
    { name: 'admits regulated data when the role has no fleet chain', dataTier: 'regulated', chain: null, allowed: true },
  ] as const)('$name', async ({ dataTier, chain, allowed }) => {
    const e = setup({ requirePick: true }), policyPath = join(e.home, 'policy.json'), p = JSON.parse(readFileSync(policyPath, 'utf8'));
    const model = 'cogitator/summarize', activity = 'summarize_extract', session = 'fleet-session';
    p.providers.cogitator = { ...p.providers.test, models: {
      [model]: { ...p.providers.test.models['test/fake'], id: 'summarize', dataTier: 'regulated', activities: { [activity]: 'preferred' } },
    } };
    writeFileSync(policyPath, JSON.stringify(p));
    e.writeRoutes({ local: { ...ROUTES.fake, model } });
    const fleet = readFleet({ self: { name: 'local', ledger: { models: [{ id: 'gemma-4-12b', state: 'ready' }] },
      roles: chain ? [{ name: 'summarize', chain }] : [] } });
    writeFileSync(join(e.home, 'usage.json'), JSON.stringify({ providers: { cogitator: { fetchedAt: new Date().toISOString(), notes: { fleet } } } }));
    expect(await e.sup.pick({ activity, dataTier: 'internal', session, best: true })).toMatchObject({ pick: model });
    vi.spyOn(e.sup, 'tick').mockImplementation(() => {});
    const submitted = e.sup.submit(request({ route: 'local', activity, dataTier, caller: caller(session) }, e.root));
    if (allowed) expect(submitted).toMatchObject({ id: expect.any(String) });
    else expect(submitted).toEqual({ rejected: { code: 'data_tier_too_high', reason: 'The task is regulated, and the Cogitator chain link gemma-4-12b-uncensored is limited to internal data.' } });
  });
});

describe('route caps through the service', () => {
  it('counts each unnamed pick against the route, and a named pick overrides the limit without counting', async () => {
    const e = setup();
    const d = (e.sup as unknown as { d: { policy: () => Record<string, unknown> | null } }).d, base = d.policy() as Record<string, unknown>;
    d.policy = () => ({ ...base, balance: { caps: { 'test/fake': { perDay: 2, perSession: 0 } } } });
    const ask = async (over: object = {}) => { const r = await e.sup.pick({ activity: 'write_code', dataTier: 'internal', session: 's1', fits: { 'test/fake': 1 }, best: true, ...over }); if ('error' in r) throw new Error(r.error); return r; };
    expect((await ask()).pick).toBe('test/fake');
    expect((await ask()).pick).toBe('test/fake');
    const third = await ask();
    expect(third.pick).not.toBe('test/fake');
    expect(third.blocked.find(b => b.model === 'test/fake')?.why).toMatch(/capped: 2 picks in the last 24 hours \(limit 2\)/);
    expect((await ask({ named: 'test/fake' })).pick).toBe('test/fake');
    expect((await ask({ preview: true })).blocked.some(b => b.model === 'test/fake')).toBe(true);
  });
});

describe('training mode through the service', () => {
  const train = (e: Env, training: object = {}) => {
    const d = (e.sup as unknown as { d: { policy: () => Record<string, unknown> | null; decisions: DecisionLog } }).d, base = d.policy() as Record<string, unknown>;
    d.decisions = new DecisionLog(e.dir, { recordTasks: false });
    d.policy = () => ({ ...base, balance: { tiers: { 'test/fake': 'strong' }, training: { enabled: true, min: 2, spot: 0, askDepths: [], ...training } } });
  };
  const ask = async (e: Env, over: object = {}) => { const r = await e.sup.pick({ activity: 'write_code', dataTier: 'internal', session: 's1', fits: { 'test/fake': 1 }, best: true, ...over }); if ('error' in r) throw new Error(r.error); return r; };
  const asOne = (e: Env) => request({ text: 'SLEEP 0', caller: caller('s1') } as never, e.root);

  it('holds a proposed pick until a person answers, then clears the chosen route', async () => {
    const e = setup({ requirePick: true });
    train(e);
    const r = await ask(e);
    expect(r.pick).toBe('test/fake');
    expect(r.proposal).toMatchObject({ mode: 'ask', pending: true, key: 'write_code:deep' });
    expect(e.sup.submit(asOne(e))).toMatchObject({ rejected: { code: 'not_picked' } });
    expect(e.sup.pickAnswer('nope', 'test/fake')).toHaveProperty('error');
    expect(e.sup.pickAnswer(r.pickId as string, 'test/nothing')).toHaveProperty('error');
    expect(e.sup.pickAnswer(r.pickId as string, 'test/fake')).toMatchObject({ ok: true, agreed: true, n: 1, agreedOf: 1 });
    expect('id' in e.sup.submit(asOne(e))).toBe(true);
  });

  it('records an override as a disagreement and clears the route the person chose', async () => {
    const e = setup({ requirePick: true });
    train(e);
    const r = await ask(e);
    expect(e.sup.pickAnswer(r.pickId as string, 'test/public', 'prefers the public route')).toMatchObject({ ok: true, agreed: false, n: 1, agreedOf: 0 });
    const job = e.sup.submit({ ...request({ text: 'SLEEP 0', route: 'pub', dataTier: 'public' }, e.root), caller: caller('s1') } as never);
    expect('id' in job).toBe(true);
  });

  it('stops asking after enough agreeing answers and leans toward what the person chose', async () => {
    const e = setup({ requirePick: true });
    train(e);
    for (let i = 0; i < 2; i++) { const r = await ask(e); expect(e.sup.pickAnswer(r.pickId as string, 'test/fake')).toMatchObject({ ok: true }); }
    const third = await ask(e);
    expect(third.proposal).toMatchObject({ mode: 'auto', pending: false });
    expect('id' in e.sup.submit(asOne(e))).toBe(true);
    // A named pick is never proposed.
    expect((await ask(e, { named: 'test/fake' })).proposal).toBeUndefined();
  });

  it('counts a job that ran on another model than an unasked pick as a disagreement', async () => {
    const e = setup({ requirePick: true });
    train(e, { min: 1 });
    const first = await ask(e);
    e.sup.pickAnswer(first.pickId as string, 'test/fake');
    const auto = await ask(e, { dataTier: 'public', fits: { 'test/fake': 1, 'test/public': 0.9 } });
    expect(auto.proposal).toMatchObject({ mode: 'auto' });
    const job = e.sup.submit({ ...request({ text: 'SLEEP 0', route: 'pub', dataTier: 'public' }, e.root), caller: caller('s1') } as never);
    expect('id' in job).toBe(true);
    const log = (e.sup as unknown as { d: { decisions: DecisionLog } }).d.decisions;
    expect(log.answers().filter(a => a.implicit)).toMatchObject([{ proposed: 'test/fake', chosen: 'test/public', agreed: false }]);
  });

  it('keeps picks as drawn while training mode is off', async () => {
    const e = setup({ requirePick: true });
    expect((await ask(e)).proposal).toBeUndefined();
    expect('id' in e.sup.submit(asOne(e))).toBe(true);
  });
});

describe('confirming that a person named the model', () => {
  const ask = (e: Env, session: string, extra: object = {}) => ({ ...request({ route: 'ask', text: 'SLEEP 0', ...extra } as never, e.root), named: true, caller: { kind: 'other' as const, session, ...extra } });

  it('takes the claim and notes it when the service only records, which is the default', () => {
    const e = setup();
    const r = e.sup.submit(ask(e, 's1'));
    expect('warnings' in r && r.warnings.some(w => /only records/.test(w))).toBe(true);
  });

  it('refuses an ask-first model in enforce mode until a recent message from a person names it', async () => {
    const e = setup({ verifyNamed: 'enforce' });
    const first = e.sup.submit(ask(e, 's1'));
    expect(first).toMatchObject({ rejected: { code: 'ask_first', reason: expect.stringContaining('treated as not named') } });
    expect(e.sup.humanPrompt('s1', 'please use ask for this')).toEqual({ models: ['test/ask'] });
    const ok = e.sup.submit(ask(e, 's1'));
    expect('id' in ok).toBe(true);
    // Another session's message does not count, and neither does a person who named something else.
    expect(e.sup.submit(ask(e, 's2'))).toMatchObject({ rejected: { code: 'ask_first' } });
    e.sup.humanPrompt('s3', 'use fake instead');
    expect(e.sup.submit(ask(e, 's3'))).toMatchObject({ rejected: { code: 'ask_first' } });
    if ('id' in ok) expect((await terminal(e.sup, e.store, ok.id)).named).toBe(true);
  });

  it('lets a caller at the keyboard through, and forgets a message after three more', () => {
    const e = setup({ verifyNamed: 'enforce' });
    expect('id' in e.sup.submit(ask(e, 's1', { interactive: true }))).toBe(true);
    e.sup.humanPrompt('s5', 'use ask'); for (const t of ['one', 'two', 'three']) e.sup.humanPrompt('s5', t);
    expect(e.sup.submit(ask(e, 's5'))).toMatchObject({ rejected: { code: 'ask_first' } });
  });

  it('takes the claim without checking when the setting is off, and keeps only the model names of a message', () => {
    const e = setup({ verifyNamed: 'off' });
    expect('id' in e.sup.submit(ask(e, 's1'))).toBe(true);
    e.sup.humanPrompt('s1', 'a very private sentence about ask');
    expect(JSON.stringify(e.store.db.prepare('select * from prompts').all())).not.toContain('private');
  });
});

describe('premium runs named by a person', () => {
  const premium = (verifyNamed: 'off' | 'record' | 'enforce' = 'off') => {
    const e = setup({ requirePick: true, verifyNamed }), path = join(e.home, 'policy.json'), policy = JSON.parse(readFileSync(path, 'utf8'));
    policy.balance = { gate: { premium: ['test/ask'] } };
    writeFileSync(path, JSON.stringify(policy));
    return e;
  };
  const ask = (e: Env, session: string | undefined = 's1', extra: object = {}) => attestAgentRequest(request({ route: 'ask', caller: { kind: 'mcp', session }, ...extra }, e.root));

  const thread = '246376fb-5207-4e85-8a70-5ec80b6c6585';
  const turn = '80a10d58-2081-4efd-b826-218a90277189';
  const otherTurn = '1f9be305-035d-4ea2-9ea4-81ac35468ddb';
  const scoped = (e: Env, pickedTurn = turn) => ask(e, thread, { caller: { kind: 'mcp', session: thread, codexTurn: pickedTurn } });

  it('admits an owner choice only in the matching Codex turn', async () => {
    const e = premium('enforce');
    expect(e.sup.humanPrompt(thread, 'test/ask', turn)).toEqual({ models: ['test/ask'] });
    expect(e.sup.submit(scoped(e, otherTurn))).toMatchObject({ rejected: { code: 'ask_first' } });
    expect(e.sup.submit(ask(e, thread))).toMatchObject({ rejected: { code: 'ask_first' } });
    expect(e.sup.submit(ask(e, thread, { caller: { kind: 'job', session: thread, codexTurn: turn } }))).toMatchObject({ rejected: { code: 'ask_first' } });
    expect(e.sup.submit({ ...scoped(e), dataTier: 'regulated' })).toMatchObject({ rejected: { code: 'data_tier_too_high' } });
    const id = submitOk(e.sup, scoped(e));
    expect(await terminal(e.sup, e.store, id)).toMatchObject({ state: 'completed', named: true });
  });

  it('keeps three concurrent exact choices in one Codex turn isolated from other threads', async () => {
    const e = premium('enforce'), path = join(e.home, 'policy.json');
    const policy = JSON.parse(readFileSync(path, 'utf8'));
    const routes = { ...ROUTES, second: { ...ROUTES.ask, model: 'test/second' }, third: { ...ROUTES.ask, model: 'test/third' } };
    const labels = ['test/ask', 'test/second', 'test/third'];
    for (const label of labels.slice(1)) {
      policy.providers.test.models[label] = { ...policy.providers.test.models['test/ask'], id: label };
    }
    policy.balance.gate.premium = labels;
    writeFileSync(path, JSON.stringify(policy));
    e.writeRoutes(routes);
    for (const label of labels) expect(e.sup.humanPrompt(thread, label, turn)).toEqual({ models: [label] });
    const otherThread = '3c1b4bb3-6f37-4951-a4d1-c182a1c551a1';
    expect(e.sup.submit({ ...scoped(e), caller: { kind: 'mcp', intent: 'automated', session: otherThread, codexTurn: turn } }))
      .toMatchObject({ rejected: { code: 'ask_first' } });
    const names = ['ask', 'second', 'third'];
    const ids = names.map(route => submitOk(e.sup, { ...scoped(e), route }));
    const results = await Promise.all(ids.map(id => terminal(e.sup, e.store, id)));
    expect(results.map(job => ({ route: job.route, state: job.state, named: job.named })))
      .toEqual(names.map(route => ({ route, state: 'completed', named: true })));
  });

  it('refuses expired choices and does not substitute a fallback when a live choice hits a budget', async () => {
    const e = premium(), now = Date.now();
    const clock = vi.spyOn(e.sup as unknown as { now(): number }, 'now').mockReturnValue(now);
    e.writeRoutes({ ...ROUTES, ask: { ...ROUTES.ask, budget: { jobs: 1, per: 'day' }, fallback: ['fake'] } });
    e.sup.humanPrompt(thread, 'test/ask', turn);
    const id = submitOk(e.sup, scoped(e));
    expect(await terminal(e.sup, e.store, id)).toMatchObject({ state: 'completed' });
    expect(e.sup.submit(scoped(e))).toMatchObject({ rejected: { code: 'budget_exhausted' } });
    clock.mockReturnValue(now + 360 * 60000 + 1);
    expect(e.sup.submit(scoped(e))).toMatchObject({ rejected: { code: 'ask_first' } });
  });

  // An artificial pair: prose is reserved for test/opus, and test/grok has no draft_prose weight, so automatic prose never reaches it.
  const withGrok = (e: Env, rule: Record<string, unknown> = {}, route: Record<string, unknown> = {}) => {
    const path = join(e.home, 'policy.json'), policy = JSON.parse(readFileSync(path, 'utf8')), models = policy.providers.test.models;
    models['test/opus'] = { ...models['test/fake'], id: 'opus-1', activities: { draft_prose: 'preferred' } };
    models['test/grok'] = { ...models['test/fake'], id: 'grok-1', activities: { research: 'normal' }, ...rule };
    policy.balance = { gate: { premium: ['test/ask'] }, prose: { models: ['test/opus'] } };
    writeFileSync(path, JSON.stringify(policy));
    e.writeRoutes({ ...ROUTES, opus: { ...ROUTES.ask, model: 'test/opus' }, grok: { ...ROUTES.ask, model: 'test/grok', ...route } });
    return { path, policy };
  };
  const grok = (e: Env, extra: object = {}, pickedTurn = turn) => ask(e, thread, { route: 'grok', caller: { kind: 'mcp', session: thread, codexTurn: pickedTurn }, ...extra });
  const ownerRuns = /That rule governs automatic choices, and the owner chose this route, so it runs\./;

  it('drafts prose on the exact route the owner chose with the reservation as a warning, and keeps automatic prose reserved', async () => {
    const e = premium('enforce');
    withGrok(e);
    const prose = (pickedTurn = turn, extra: object = {}) => grok(e, { activity: 'draft_prose', ...extra }, pickedTurn);
    const reserved = { rejected: { code: 'activity_not_permitted' } };
    expect(e.sup.submit(attestAgentRequest(request({ route: 'grok', activity: 'draft_prose', caller: { kind: 'mcp', session: 's1' } }, e.root)))).toMatchObject(reserved);
    expect(e.sup.submit(prose())).toMatchObject(reserved);
    // A mention in the thread, a choice of another model, a choice in another turn and a sentence that only names the model grant nothing.
    expect(e.sup.humanPrompt(thread, 'use test/grok to draft this')).toEqual({ models: ['test/grok'] });
    expect(e.sup.humanPrompt(thread, 'test/opus', turn)).toEqual({ models: ['test/opus'] });
    expect(e.sup.humanPrompt(thread, 'test/grok', otherTurn)).toEqual({ models: ['test/grok'] });
    expect(e.sup.humanPrompt(thread, 'use test/grok', turn)).toEqual({ models: [] });
    expect(e.sup.submit(prose())).toMatchObject(reserved);
    expect(e.sup.humanPrompt(thread, 'test/grok', turn)).toEqual({ models: ['test/grok'] });
    expect(e.sup.submit(prose(turn, { caller: { kind: 'job', session: thread, codexTurn: turn } }))).toMatchObject(reserved);
    expect(e.sup.submit(prose(turn, { caller: { kind: 'mcp', session: '3c1b4bb3-6f37-4951-a4d1-c182a1c551a1', codexTurn: turn } }))).toMatchObject(reserved);
    const sub = e.sup.submit(prose());
    if ('rejected' in sub) throw new Error(sub.rejected.reason);
    const warning = expect.stringMatching(new RegExp(`^test/grok is not permitted to draft_prose\\. ${ownerRuns.source}$`));
    expect(sub.warnings).toEqual(expect.arrayContaining([warning]));
    expect(await terminal(e.sup, e.store, sub.id)).toMatchObject({ state: 'completed', route: 'grok', named: true, warnings: expect.arrayContaining([warning]) });
    // The same live choice does not lift a data boundary, and automatic prose from another session stays reserved.
    expect(e.sup.submit(prose(turn, { dataTier: 'regulated' }))).toMatchObject({ rejected: { code: 'data_tier_too_high' } });
    expect(e.sup.submit(attestAgentRequest(request({ route: 'grok', activity: 'draft_prose', caller: { kind: 'mcp', session: 's1' } }, e.root)))).toMatchObject(reserved);
  });

  it('turns a pause and a usage threshold into warnings for the chosen route while budgets and review still refuse', async () => {
    const e = premium('enforce'), now = Date.now();
    const { path, policy } = withGrok(e, { activities: { write_code: 'normal' }, pause: { until: new Date(now + 86400000).toISOString(), weights: null } }, { budget: { jobs: 1, per: 'day' }, fallback: ['fake'] });
    writeFileSync(join(e.home, 'usage.json'), JSON.stringify({ providers: { test: { fetchedAt: new Date(now).toISOString(), meters: [{ id: 'weekly', windowKind: 'weekly', usedPct: 98, windowSeconds: 604800, resetsAt: new Date(now + 6 * 3600000).toISOString() }] } } }));
    expect(e.sup.submit(grok(e))).toMatchObject({ rejected: { code: 'model_paused' } });
    expect(e.sup.submit(attestAgentRequest(request({ route: 'fake', caller: { kind: 'mcp', session: 's1' } }, e.root)))).toMatchObject({ rejected: { code: 'quota_denied' } });
    expect(e.sup.humanPrompt(thread, 'test/grok', turn)).toEqual({ models: ['test/grok'] });
    const sub = e.sup.submit(grok(e));
    if ('rejected' in sub) throw new Error(sub.rejected.reason);
    expect(sub.warnings).toEqual(expect.arrayContaining([
      expect.stringMatching(new RegExp(`^test/grok is paused until .+\\. ${ownerRuns.source}$`)),
      expect.stringMatching(/weekly is at 98%, sent anyway\./),
    ]));
    expect(await terminal(e.sup, e.store, sub.id)).toMatchObject({ state: 'completed', route: 'grok' });
    expect(e.sup.submit(grok(e))).toMatchObject({ rejected: { code: 'budget_exhausted' } });
    expect(e.store.list({ limit: 10 }).map(job => job.route)).toEqual(['grok']);
    policy.providers.test.models['test/grok'].status = 'unreviewed';
    writeFileSync(path, JSON.stringify(policy));
    e.writeRoutes({ ...JSON.parse(readFileSync(e.routesPath, 'utf8')).routes, grok: { ...ROUTES.ask, model: 'test/grok' } });
    expect(e.sup.submit(grok(e))).toMatchObject({ rejected: { code: 'model_unreviewed' } });
  });

  it('leaves a failed chosen route failed instead of retrying it on a fallback', async () => {
    const e = setup({ requirePick: true, verifyNamed: 'enforce', runner: { charterDir: '', ambient: 'keep', failover: 'on', networkRetries: 0 } as never });
    withGrok(e, { activities: { write_code: 'normal' } }, {
      adapter: 'exec', fallback: ['fake'], options: { command: process.execPath, argsJson: JSON.stringify(['-e', 'process.stderr.write("rate limit\\n");process.exit(1)']) },
    });
    const settled = () => until(e.sup, () => {
      const jobs = e.store.list({ limit: 20 });
      return jobs.length && jobs.every(j => !['queued', 'running', 'cancel_requested', 'needs_approval'].includes(j.state)) ? jobs : null;
    });
    e.sup.humanPrompt(thread, 'test/grok', turn);
    const chosen = submitOk(e.sup, grok(e));
    await settled();
    expect(e.store.get(chosen)).toMatchObject({ state: 'failed', route: 'grok' });
    expect(e.store.get(chosen)!.retriedAs).toBeUndefined();
    expect(e.store.events(chosen).map(ev => ev.kind)).not.toContain('failover_retry');
    expect(e.store.list({ limit: 10 })).toHaveLength(1);
    // The same route without an owner choice keeps its configured retry.
    const automatic = submitOk(e.sup, request({ route: 'grok', cwd: e.root, allow: ['unpicked'] }));
    await settled();
    expect(e.store.get(e.store.get(automatic)!.retriedAs!)).toMatchObject({ state: 'completed', route: 'fake' });
  });

  it.each(['off', 'record', 'enforce'] as const)('completes a premium run named in the session with verifyNamed %s', async verifyNamed => {
    const e = premium(verifyNamed);
    expect(e.sup.humanPrompt('s1', 'use test/ask')).toEqual({ models: ['test/ask'] });
    const id = submitOk(e.sup, ask(e));
    expect(await terminal(e.sup, e.store, id)).toMatchObject({ state: 'completed', named: true });
    expect(e.store.db.prepare("select detail from events where kind='named_claim'").all()).toEqual([{ detail: 'test/ask prompt' }]);
  });

  it('refuses a premium run without a recorded naming message', () => {
    const e = premium();
    e.sup.humanPrompt('s1', 'use test/fake');
    expect(e.sup.submit(ask(e))).toMatchObject({ rejected: { code: 'ask_first', reason: expect.stringContaining('Premium models are not used for automated tasks.') } });
  });

  it('refuses a premium run with a stripped named claim', () => {
    const e = premium(), req = ask(e, 's1', { named: true, released: true, allow: ['unpicked'] });
    expect(req.named).toBeUndefined();
    expect(req.released).toBeUndefined();
    expect(req.allow).toBeUndefined();
    expect(e.sup.submit(req)).toMatchObject({ rejected: { code: 'ask_first' } });
  });

  it('refuses a premium run when the naming message belongs to another session', () => {
    const e = premium();
    e.sup.humanPrompt('s2', 'use test/ask');
    expect(e.sup.submit(ask(e))).toMatchObject({ rejected: { code: 'ask_first' } });
  });

  it('refuses a premium run without a session even after a naming message', () => {
    const e = premium();
    e.sup.humanPrompt('s1', 'use test/ask');
    expect(e.sup.submit(attestAgentRequest(request({ route: 'ask', caller: { kind: 'mcp' } }, e.root)))).toMatchObject({ rejected: { code: 'ask_first' } });
  });

  it('refuses a premium run after three newer person messages', () => {
    const e = premium();
    e.sup.humanPrompt('s1', 'use test/ask');
    for (const text of ['one', 'two', 'three']) e.sup.humanPrompt('s1', text);
    expect(e.sup.submit(ask(e))).toMatchObject({ rejected: { code: 'ask_first' } });
  });

  it('refuses a premium run when the naming message is older than 360 minutes', () => {
    const e = premium(), now = Date.now();
    vi.spyOn(e.sup as unknown as { now(): number }, 'now').mockReturnValue(now);
    e.sup.humanPrompt('s1', 'use test/ask');
    vi.spyOn(e.sup as unknown as { now(): number }, 'now').mockReturnValue(now + 360 * 60000 + 1);
    expect(e.sup.submit(ask(e))).toMatchObject({ rejected: { code: 'ask_first' } });
  });
});

describe('picking by task description', () => {
  const backend = (calls: string[] = []) => ({
    id: 'laya', local: true,
    async ask(_s: unknown, q: Record<string, unknown>) {
      const names = Object.keys(q);
      calls.push(names[0] as string);
      if ('activity' in q) return { answers: { activity: { choice: 'write_code', confidence: 0.9 } } };
      if ('data' in q) return { answers: { data: { probabilities: { public: 0.05, internal: 0.9, sensitive: 0.05, regulated: 0 } } } };
      const answers: Record<string, { score: number }> = {};
      for (const n of names) answers[n] = { score: n === 'f_test_patch' ? 3 : n === 'r_test_patch' ? 0 : n.startsWith('f_') ? 0 : 3 };
      return { answers };
    },
  });
  const withBackend = (e: Env, b: unknown) => { (e.sup as unknown as { d: { decision: unknown } }).d.decision = { primary: b }; };

  it('classifies the task, scores each candidate model, and ranks on the result', async () => {
    const e = setup(), calls: string[] = [];
    withBackend(e, backend(calls));
    const r = await e.sup.pick({ task: 'refactor the build scripts' });
    if ('error' in r) throw new Error(r.error);
    expect(r).toMatchObject({ activity: 'write_code', dataTier: 'internal', decision: { backend: 'laya' } });
    expect(calls[0]).toBe('activity');
    expect(r.ranking[0]?.model).toBe('test/patch');
    expect(r.ranking.find(x => x.model === 'test/patch')?.fit).toBe(1);
  });

  it('takes the fits a caller gives and asks only for the rest, and uses a given activity without asking', async () => {
    const e = setup(), calls: string[] = [];
    withBackend(e, backend(calls));
    const r = await e.sup.pick({ task: 'refactor the build scripts', activity: 'write_code', dataTier: 'internal', fits: { 'test/patch': 0, 'test/fake': 1 } });
    if ('error' in r) throw new Error(r.error);
    expect(calls).not.toContain('activity');
    expect(r.ranking.find(x => x.model === 'test/patch')?.fit).toBe(0);
    expect(r.ranking.find(x => x.model === 'test/fake')?.fit).toBe(1);
  });

  it('scores student-related text only on a backend that runs on this network', async () => {
    const task = 'grade the ACME-101 rubric for this section roster';
    const e = setup(), hosted: string[] = [], local: string[] = [];
    (e.sup as unknown as { d: { decision: unknown } }).d.decision = { primary: { ...backend(hosted), id: 'jev', local: false }, local: backend(local) };
    const r = await e.sup.pick({ task, activity: 'write_code', dataTier: 'internal' });
    if ('error' in r) throw new Error(r.error);
    expect(hosted).toEqual([]);
    expect(local.length).toBeGreaterThan(0);
    const alone = setup(), only: string[] = [];
    (alone.sup as unknown as { d: { decision: unknown } }).d.decision = { primary: { ...backend(only), id: 'jev', local: false } };
    const n = await alone.sup.pick({ task, activity: 'write_code', dataTier: 'internal' });
    if ('error' in n) throw new Error(n.error);
    expect(only).toEqual([]);
    expect(n.ranking.every(x => x.fit === 0.5)).toBe(true);
  });

  it('falls back to 0.5 and says why when the backend fails, and refuses a task it cannot classify', async () => {
    const e = setup();
    withBackend(e, { id: 'laya', local: true, ask: async () => ({ error: 'down' }) });
    const r = await e.sup.pick({ task: 'refactor the build scripts', activity: 'write_code', dataTier: 'internal' });
    if ('error' in r) throw new Error(r.error);
    expect(r.ranking.every(x => x.fit === 0.5)).toBe(true);
    expect(r.decision?.fitError).toBeDefined();
    expect(await e.sup.pick({ task: 'refactor the build scripts' })).toHaveProperty('error');
    expect(await setup().sup.pick({ task: 'refactor the build scripts' })).toHaveProperty('error');
  });
});
