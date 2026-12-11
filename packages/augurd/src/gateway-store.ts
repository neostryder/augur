import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { DATA_TIERS, type DataTier, type JobUsage } from '@augur/core';

export interface GatewayKey { id: string; tier: DataTier; createdAt: number }
export interface GatewayKeyCreated { key: GatewayKey; token: string }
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
    `);
  }

  close(): void { this.db.close(); }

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
