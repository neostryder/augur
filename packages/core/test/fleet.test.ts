import { describe, it, expect, vi } from 'vitest';
import { baseOf, DEFAULT_BASE } from '../src/providers/cogitator.js';
import { cogitator, readFleet, compactFleet, fleetOf, fleetCatalog, withCompactFleet, collect, defaultConfig, COGITATOR_MODELS } from '../src/index.js';
import type { FleetReading, Host, HttpRequest, HttpResponse, Snapshot } from '../src/index.js';

/** What a gateway on Delta answers at /api/v1/hosts: Delta up with three models, Charlie up with one, Alpha down. */
const hosts = {
  self: {
    name: 'delta',
    ledger: { budget_mb: 16000, used_mb: 9000, free_mb: 7000, models: [
      { id: 'laya-judge', state: 'ready', memory_mb: 6100, idle_secs: 12, yielded: [] },
      { id: 'describe-vl', state: 'busy', memory_mb: 9400, idle_secs: null, yielded: [] },
      { id: 'summarize-8b', state: 'installed', memory_mb: 6000, idle_secs: null, yielded: ['memory'] } ] },
    vram: {},
    roles: [
      { name: 'judge', chain: ['laya-judge', 'apple@charlie'], refuses_degrade: false },
      { name: 'summarize', chain: ['summarize-8b', 'apple@charlie'], refuses_degrade: false },
      { name: 'embed', chain: ['embed-small@alpha'], refuses_degrade: true } ] },
  peers: [
    { name: 'charlie', url: 'http://charlie:8470', up: true, error: null, checked_secs_ago: 4, models: [{ id: 'apple' }],
      ledger: { budget_mb: 24000, used_mb: 12000, free_mb: 12000, models: [{ id: 'apple', state: 'ready', memory_mb: 0, idle_secs: 30, yielded: [] }] } },
    { name: 'alpha', url: 'http://alpha:8470', up: false, error: 'connection refused', checked_secs_ago: 9, models: [], ledger: null } ] };

function host(reply: (req: HttpRequest) => HttpResponse | Promise<HttpResponse>, secrets: Record<string, string> = { 'cogitator.manageKey': 'k-manage' }): Host & { seen: HttpRequest[] } {
  const seen: HttpRequest[] = [];
  return { platform: 'linux', seen, http: async (req) => { seen.push(req); return reply(req); }, secret: async (name) => secrets[name] ?? null, now: () => new Date('2026-10-11T12:00:00Z') };
}
const ok = (body: unknown): HttpResponse => ({ status: 200, headers: {}, body: JSON.stringify(body) });

describe('the Cogitator fleet reading', () => {
  it('reads machines, memory and each model', () => {
    const f = readFleet(hosts);
    expect(f.self).toBe('delta');
    expect(f.machines.map(m => [m.name, m.self, m.up])).toEqual([['delta', true, true], ['charlie', false, true], ['alpha', false, false]]);
    const delta = f.machines[0]!;
    expect([delta.budgetMb, delta.usedMb, delta.freeMb, delta.pressure]).toEqual([16000, 9000, 7000, false]);
    expect(delta.models.map(m => [m.id, m.state, m.idleSecs])).toEqual([['laya-judge', 'ready', 12], ['describe-vl', 'busy', null], ['summarize-8b', 'installed', null]]);
    expect(delta.models[2]!.yielded).toEqual(['memory']);
    expect(f.machines[2]!.error).toBe('connection refused');
  });

  it('marks a machine short of memory as under pressure', () => {
    const f = readFleet({ self: { name: 'gamemaster', ledger: { budget_mb: 32000, used_mb: 28000, free_mb: 1500, models: [] }, roles: [] }, peers: [] });
    expect(f.machines[0]!.pressure).toBe(true);
  });

  it('finds where each role is served and flags the degraded ones', () => {
    const roles = Object.fromEntries(readFleet(hosts).roles.map(r => [r.name, r]));
    expect(roles.judge).toMatchObject({ servingIndex: 0, servingMachine: 'delta', servingModel: 'laya-judge', degraded: false });
    // A model that is installed but not loaded can still serve; its own machine is up.
    expect(roles.summarize).toMatchObject({ servingIndex: 0, degraded: false });
    expect(roles.embed).toMatchObject({ servingIndex: null, servingMachine: null, degraded: false, refusesDegrade: true });
  });

  it('serves from the second link when the first machine is down', () => {
    const down = structuredClone(hosts);
    down.peers[0]!.up = false; down.self.roles = [{ name: 'judge', chain: ['apple@charlie', 'laya-judge'], refuses_degrade: false }];
    expect(readFleet(down).roles[0]).toMatchObject({ servingIndex: 1, servingMachine: 'delta', servingModel: 'laya-judge', degraded: true });
  });

  it('reads a missing or odd answer as an empty fleet instead of failing', () => {
    expect(readFleet(null)).toEqual({ self: 'this machine', machines: [{ name: 'this machine', self: true, up: true, error: null, checkedSecsAgo: 0, budgetMb: null, usedMb: null, freeMb: null, pressure: false, models: [] }], roles: [] });
    expect(readFleet({ self: { name: 'delta' }, peers: [{ up: true }, 5] }).machines.map(m => m.name)).toEqual(['delta']);
  });

  it('cuts to names, up or down, and the roles that are not on their first link', () => {
    const down = structuredClone(hosts);
    down.self.roles = [{ name: 'judge', chain: ['laya-judge@alpha', 'laya-judge'], refuses_degrade: false }, ...hosts.self.roles.slice(2)];
    expect(compactFleet(readFleet(down))).toEqual({ machines: [{ name: 'delta', up: true }, { name: 'charlie', up: true }, { name: 'alpha', up: false }], degraded: ['judge', 'embed'] });
  });
});

describe('the Cogitator provider', () => {
  it('sends the manage key to the fleet and catalog endpoints once per peer and reports the fleet', async () => {
    const h = host(() => ok(hosts));
    const r = await cogitator.fetch(h, {});
    expect(h.seen.map(req => req.url)).toEqual([`${DEFAULT_BASE}/api/v1/hosts`, `${DEFAULT_BASE}/api/v1/catalog`, 'http://charlie:8470/api/v1/catalog', 'http://alpha:8470/api/v1/catalog']);
    for (const req of h.seen) {
      expect(req.headers).toEqual({ Authorization: 'Bearer k-manage' });
      expect(req.timeoutMs).toBe(req.url.endsWith('/hosts') ? 20000 : 5000);
    }
    expect(r.detail).toBe('2 of 3 machines up');
    expect(r.meters).toEqual([]);
    expect((r.notes!.fleet as { machines: unknown[] }).machines).toHaveLength(3);
  });

  it('reads a fleet that takes 8.5 seconds to respond', async () => {
    vi.useFakeTimers();
    try {
      const delay = 8500;
      const h = host(req => {
        if (!req.url.endsWith('/hosts')) return ok({});
        const timeout = req.timeoutMs ?? 0;
        return new Promise((resolve, reject) => setTimeout(() => {
          if (timeout <= delay) reject(new Error('ETIMEDOUT'));
          else resolve(ok(hosts));
        }, Math.min(delay, timeout)));
      });
      const result = cogitator.fetch(h, {});
      await Promise.all([expect(result).resolves.toMatchObject({ detail: '2 of 3 machines up' }), vi.advanceTimersByTimeAsync(delay)]);
      expect(h.seen.filter(req => req.url.endsWith('/hosts'))).toHaveLength(1);
    } finally { vi.useRealTimers(); }
  });

  it('retries the hosts request once after a timeout', async () => {
    const h = host(req => {
      if (!req.url.endsWith('/hosts')) return ok({});
      if (h.seen.length === 1) throw new Error('ETIMEDOUT');
      return ok(hosts);
    });
    await expect(cogitator.fetch(h, {})).resolves.toMatchObject({ detail: '2 of 3 machines up' });
    expect(h.seen.filter(req => req.url.endsWith('/hosts'))).toHaveLength(2);
    expect(h.seen[1]).toEqual(h.seen[0]);
  });

  it.each([404, 401, 403, 500, 'timeout', 'bad JSON'])('keeps the fleet and seeded knowledge when the gateway catalog returns %s', async failure => {
    const body = { self: { name: 'delta', models: ['gemma-4-12b'] } };
    const h = host(req => {
      if (req.url.endsWith('/hosts')) return ok(body);
      if (failure === 'timeout') throw new Error('ETIMEDOUT');
      return { status: typeof failure === 'number' ? failure : 200, headers: {}, body: '{' };
    });
    const result = await cogitator.fetch(h, { baseUrl: 'http://delta:8470/' });
    expect(result.detail).toBe('1 of 1 machines up');
    expect(fleetCatalog(result.notes!.fleet as FleetReading)[0]).toMatchObject({ id: 'gemma-4-12b', uses: COGITATOR_MODELS[0]!.uses, strengths: COGITATOR_MODELS[0]!.strengths, limits: COGITATOR_MODELS[0]!.limits });
    expect(h.seen.map(req => req.url)).toEqual(['http://delta:8470/api/v1/hosts', 'http://delta:8470/api/v1/catalog']);
  });

  it('reads a peer catalog for live chains and keeps gateway knowledge when another peer returns 404', async () => {
    const knowledge = { uses: ['peer speech'], strengths: 'Peer strength.', limits: 'Peer limit.' };
    const h = host(req => {
      if (req.url.endsWith('/hosts')) return ok(hosts);
      if (req.url.startsWith(DEFAULT_BASE)) return ok({ schema: 1, node: 'delta', engines: [{ id: 'laya-judge', uses_declared: true, uses: ['gateway judgment'] }],
        roles: [{ id: 'listen', chain: ['peer-speech@alpha', 'apple@charlie'], refuses_degrade: false }] });
      if (req.url.startsWith('http://alpha:')) return ok({ schema: 1, node: 'alpha', engines: [{ id: 'peer-speech', uses_declared: true, ...knowledge }], roles: [] });
      return { status: 404, headers: {}, body: '{}' };
    });
    const result = await cogitator.fetch(h, {}), fleet = result.notes!.fleet as FleetReading;
    expect(fleet.roles.find(role => role.name === 'listen')?.chain).toEqual(['peer-speech@alpha', 'apple@charlie']);
    expect(fleetCatalog(fleet).find(entry => entry.id === 'peer-speech')).toMatchObject(knowledge);
    expect(fleetCatalog(fleet).find(entry => entry.id === 'laya-judge')?.uses).toEqual(['gateway judgment']);
    expect(fleet.machines[1]!.models[0]!.strengths).toBeUndefined();
    expect(h.seen.filter(req => req.url === 'http://charlie:8470/api/v1/catalog')).toHaveLength(1);
    expect(h.seen.filter(req => req.url === 'http://alpha:8470/api/v1/catalog')).toHaveLength(1);
  });

  it.each([404, 403, 'timeout', 'bad JSON'])('keeps the fleet when a peer catalog returns %s', async failure => {
    const h = host(req => {
      if (req.url.endsWith('/hosts')) return ok(hosts);
      if (req.url.startsWith(DEFAULT_BASE)) return ok({ schema: 1, node: 'delta', engines: [], roles: [] });
      if (failure === 'timeout') throw new Error('ETIMEDOUT');
      return { status: typeof failure === 'number' ? failure : 200, headers: {}, body: '{' };
    });
    expect((await cogitator.fetch(h, {})).notes!.fleet).toEqual(readFleet(hosts));
  });

  it.each([
    [DEFAULT_BASE, 'https://unrelated.example'],
    [DEFAULT_BASE, 'http://unrelated.example'],
    [DEFAULT_BASE, 'invalid address'],
    [DEFAULT_BASE, undefined],
    ['https://gateway.example', 'http://charlie:8470'],
    ['https://gateway.example', 'https://other.example'],
  ])('skips an untrusted or unknown peer address from %s to %s', async (baseUrl, url) => {
    const body = { self: { name: 'delta', roles: [{ name: 'judge', chain: ['apple@charlie', 'apple@unknown'] }] }, peers: [{ name: 'charlie', url }] };
    const h = host(req => req.url.endsWith('/hosts') ? ok(body) : ok({ engines: [], roles: [] }));
    await cogitator.fetch(h, { baseUrl });
    expect(h.seen.map(req => req.url)).toEqual([`${baseUrl}/api/v1/hosts`, `${baseUrl}/api/v1/catalog`]);
  });

  it('counts degraded roles in the detail', async () => {
    const down = structuredClone(hosts);
    down.self.roles = [{ name: 'summarize', chain: ['summarize-8b@alpha', 'apple@charlie'], refuses_degrade: false }];
    expect((await cogitator.fetch(host(() => ok(down)), {})).detail).toBe('2 of 3 machines up, 1 role degraded');
  });

  it('asks for a key when there is none', async () => {
    await expect(cogitator.fetch(host(() => ok(hosts), {}), {})).rejects.toThrow('No manage key yet');
  });

  it.each([
    [403, 'Key cannot read the fleet. Use a key with the manage scope.'],
    [401, 'Key not accepted by Cogitator. Check it in settings.'],
    [503, 'Could not read the fleet: Cogitator returned HTTP 503'],
    [200, 'Could not reach Cogitator.'],
  ])('reports a hosts response with status %s and invalid JSON after one request', async (status, message) => {
    const h = host(() => ({ status, headers: {}, body: '{' }));
    await expect(cogitator.fetch(h, {})).rejects.toThrow(message);
    expect(h.seen).toHaveLength(1);
  });

  it('says Cogitator is not reachable after two network failures', async () => {
    const h = host(() => { throw new Error('ECONNREFUSED'); });
    await expect(cogitator.fetch(h, {})).rejects.toThrow('Could not reach Cogitator.');
    expect(h.seen).toHaveLength(2);
  });

  it('keeps the last reading, marked stale, while the gateway is down', async () => {
    const config = { ...defaultConfig(), providers: [{ id: 'cogitator', enabled: true, settings: {} }] };
    let up = true;
    const h = host(() => { if (!up) throw new Error('ECONNREFUSED'); return ok(hosts); });
    const first = await collect(h, config);
    up = false;
    const second = await collect(h, config, first, undefined, { force: true });
    expect(second.providers.cogitator).toMatchObject({ ok: false, stale: true, error: 'Could not reach Cogitator.' });
    expect(fleetOf(second)).toMatchObject({ stale: true });
    expect(fleetOf(second)!.fleet.machines).toHaveLength(3);
  });

  it('only sends the key over http to the home network', () => {
    expect(baseOf({})).toBe(DEFAULT_BASE);
    expect(baseOf({ baseUrl: 'http://delta:8470/' })).toBe('http://delta:8470');
    expect(baseOf({ baseUrl: 'http://192.168.1.20:8470' })).toBe('http://192.168.1.20:8470');
    expect(baseOf({ baseUrl: 'https://cogitator.example.com' })).toBe('https://cogitator.example.com');
    expect(() => baseOf({ baseUrl: 'http://cogitator.example.com' })).toThrow('home network');
    expect(() => baseOf({ baseUrl: 'delta:8470' })).toThrow('Invalid base URL');
  });
});

describe('the fleet on the phone', () => {
  it('replaces the full reading with the compact form and leaves other providers alone', async () => {
    const config = { ...defaultConfig(), providers: [{ id: 'cogitator', enabled: true, settings: {} }] };
    const snap: Snapshot = await collect(host(() => ok(hosts)), config);
    const phone = withCompactFleet(snap);
    const notes = phone.providers.cogitator!.notes as Record<string, unknown>;
    expect(notes.fleet).toBeUndefined();
    expect(notes.fleetCompact).toEqual({ machines: [{ name: 'delta', up: true }, { name: 'charlie', up: true }, { name: 'alpha', up: false }], degraded: ['embed'] });
    expect(JSON.stringify(phone)).not.toContain('laya-judge');
    expect(JSON.stringify(phone)).not.toContain('memory_mb');
    expect(withCompactFleet({ ...snap, providers: {} })).toEqual({ ...snap, providers: {} });
  });
});
