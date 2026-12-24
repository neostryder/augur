import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { DATA_TIERS, type DataTier, type JobUsage } from '@augur/core';
import type { GatewayKey, GatewayKeyCreated } from '@augur/dispatch-protocol';

export interface GatewayRecord {
  at: number;
  person: string | null;
  route: string | null;
  model: string | null;
  provider: string | null;
  tier: DataTier | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cachedReadTokens: number | null;
  images: number | null;
  costUsd: number | null;
  outcome: 'done' | 'refused' | 'failed' | 'stopped';
}

const hash = (value: string): string => createHash('sha256').update(value).digest('hex');
const mint = (): string => 'augw_' + randomBytes(32).toString('base64url');

export class GatewayStore {
  private db: DatabaseSync;

  constructor(path: string | null, private now: () => number = Date.now) {
    this.db = new DatabaseSync(path ?? ':memory:', { timeout: 5000 });
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS gateway_keys (
        id TEXT PRIMARY KEY, tier TEXT NOT NULL, created_at INTEGER NOT NULL, hash TEXT NOT NULL UNIQUE
      );
      CREATE TABLE IF NOT EXISTS gateway_requests (
        id INTEGER PRIMARY KEY, at INTEGER NOT NULL, person TEXT, route TEXT, model TEXT, provider TEXT, tier TEXT,
        input_tokens INTEGER, output_tokens INTEGER, cached_read_tokens INTEGER, images INTEGER, cost_usd REAL, outcome TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS gateway_requests_at ON gateway_requests(at);
      CREATE TABLE IF NOT EXISTS codex_routes (thread TEXT PRIMARY KEY, route TEXT NOT NULL, used_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS codex_requests (
        request TEXT PRIMARY KEY, day INTEGER NOT NULL, reserved REAL NOT NULL
      );
      CREATE INDEX IF NOT EXISTS codex_requests_day ON codex_requests(day);
    `);
  }

  close(): void { this.db.close(); }

  codexRoute(thread: string): string | undefined {
    return (this.db.prepare('SELECT route FROM codex_routes WHERE thread = ?').get(thread) as { route: string } | undefined)?.route;
  }

  reserveCodex(request: string, thread: string | null, route: string, dollars: number, limit: number, maximum: number): string | null {
    const now = this.now(), day = Math.floor(now / 86400000);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (this.db.prepare('SELECT 1 FROM codex_requests WHERE request = ?').get(request)) return 'duplicate_request';
      const pin = thread ? this.codexRoute(thread) : undefined;
      if (pin && pin !== route) return 'route_changed';
      const total = this.db.prepare('SELECT count(*) AS requests, coalesce(sum(reserved), 0) AS cost FROM codex_requests WHERE day = ?')
        .get(day) as { requests: number; cost: number };
      if (total.requests >= maximum || total.cost + dollars > limit) return 'daily_limit';
      this.db.prepare('INSERT INTO codex_requests VALUES (?, ?, ?)').run(request, day, dollars);
      if (thread) this.db.prepare('INSERT INTO codex_routes VALUES (?, ?, ?) ON CONFLICT(thread) DO UPDATE SET used_at = excluded.used_at').run(thread, route, now);
      this.db.prepare('DELETE FROM codex_requests WHERE day < ?').run(day - 7);
      this.db.exec('COMMIT');
      return null;
    } finally { if (this.db.isTransaction) this.db.exec('ROLLBACK'); }
  }

  settleCodex(request: string, cost: number): void {
    this.db.prepare('UPDATE codex_requests SET reserved = ? WHERE request = ?').run(cost, request);
  }

  add(tier: DataTier): GatewayKeyCreated {
    if (!DATA_TIERS.includes(tier)) throw new Error('The gateway key needs a known data tier.');
    const token = mint(), key = { id: randomUUID(), tier, createdAt: this.now() };
    this.db.prepare('INSERT INTO gateway_keys VALUES (?, ?, ?, ?)').run(key.id, tier, key.createdAt, hash(token));
    return { key, token };
  }

  list(): GatewayKey[] {
    return this.db.prepare('SELECT id, tier, created_at AS createdAt FROM gateway_keys ORDER BY created_at, id').all() as unknown as GatewayKey[];
  }

  rotate(id: string): GatewayKeyCreated {
    const token = mint();
    const key = this.db.prepare('UPDATE gateway_keys SET hash = ? WHERE id = ? RETURNING id, tier, created_at AS createdAt').get(hash(token), id) as GatewayKey | undefined;
    if (!key) throw new Error('No such gateway key.');
    return { key, token };
  }

  revoke(id: string): boolean { return this.db.prepare('DELETE FROM gateway_keys WHERE id = ?').run(id).changes > 0; }

  tier(token: string): DataTier | null {
    if (!/^augw_[A-Za-z0-9_-]{43}$/.test(token)) return null;
    return (this.db.prepare('SELECT tier FROM gateway_keys WHERE hash = ?').get(hash(token)) as { tier: DataTier } | undefined)?.tier ?? null;
  }

  record(r: GatewayRecord): void {
    this.db.prepare(`INSERT INTO gateway_requests (at, person, route, model, provider, tier, input_tokens, output_tokens, cached_read_tokens, images, cost_usd, outcome)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(r.at, r.person, r.route, r.model, r.provider, r.tier, r.inputTokens, r.outputTokens, r.cachedReadTokens, r.images, r.costUsd, r.outcome);
  }

  usage(since: number): JobUsage[] {
    const rows = this.db.prepare(`SELECT at, route, model, provider, images, cost_usd AS costUsd,
      input_tokens AS inputTokens, output_tokens AS outputTokens, cached_read_tokens AS cachedReadTokens
      FROM gateway_requests WHERE at >= ? AND provider IS NOT NULL AND route IS NOT NULL AND model IS NOT NULL AND outcome != 'refused'`).all(since) as unknown as Array<GatewayRecord & { provider: string; route: string; model: string }>;
    return rows.map(({ provider, route, model, at, images, costUsd, inputTokens, outputTokens, cachedReadTokens }) => ({
      provider, route, model, at, images, costUsd, usage: inputTokens === null && outputTokens === null ? null : { inputTokens: inputTokens ?? 0, outputTokens: outputTokens ?? 0, ...(cachedReadTokens !== null ? { cachedReadTokens } : {}) },
    }));
  }
}
