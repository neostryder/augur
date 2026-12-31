import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { providerSessionIssues, type ProviderSnapshot, type Snapshot } from '@augur/core';

const sessions = ['cli', 'usage', 'web'] as const;
type Session = typeof sessions[number];
type Pending = { id: string; body: string; attempts: number };

const cliNames: Record<string, string> = { claude: 'Claude Code', codex: 'Codex CLI', grok: 'Grok CLI', copilot: 'GitHub CLI' };
const commands: Record<string, string> = { claude: 'claude auth login', codex: 'codex login', grok: 'grok login', copilot: 'gh auth login' };
const webLinks: Record<string, string> = {
  claude: 'https://claude.ai/settings/usage',
  'claude-api': 'https://platform.claude.com/',
  'openai-api': 'https://platform.openai.com/',
  grok: 'https://cursor.com/dashboard',
};

function recovered(p: ProviderSnapshot, session: Session): boolean {
  if (session === 'cli') return p.notes?.cliSignInNeeded === false;
  if (session === 'usage') return p.ok;
  const marker = p.notes?.webSessions;
  return p.ok && typeof marker === 'object' && marker !== null && Object.values(marker).includes(true);
}

function alert(p: ProviderSnapshot, session: Session, host: string, at: number, fingerprint: string, closed: boolean) {
  const name = p.name.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 72) || p.id;
  const label = session === 'cli' ? cliNames[p.id] ?? name : session === 'web' ? `${name} browser session` : `${name} usage session`;
  const command = session === 'cli' || (session === 'usage' && p.notes?.ownUsageSignIn !== true) ? commands[p.id] : undefined;
  const link = session === 'web' ? webLinks[p.id] : undefined;
  const nextStep = command ? `Run ${command} on the Augur computer, then refresh Augur.` : 'Open Needs attention in Augur and sign in again.';
  return {
    host, component: 'augur.auth', class: closed ? 'sign_in_restored' : 'sign_in_required', severity: 2,
    kind: 'alert', scope: 'owner', category: 'usage', owner: 'Augur', assessment: 'real',
    title: closed ? `${label} sign-in restored` : `${label} needs sign-in`,
    description: closed ? `${label} is signed in again.` : `${label} is signed out or its login has expired.`,
    first_seen: new Date(at).toISOString(), last_seen: new Date(at).toISOString(),
    ...(closed ? { fingerprint: `${fingerprint}:recovered`, recovers: [fingerprint] } :
      { fingerprint, body: nextStep, next_step: nextStep, ...(link ? { link } : {}) }),
  };
}

export class ProviderAuthAlerts {
  private previous: Snapshot | null = null;
  private delivery: Promise<void> | undefined;
  private closed = false;

  constructor(private db: DatabaseSync, private host: string, private send: (id: string, payload: object) => Promise<void>, private now = Date.now, private checkedSince?: number) {
    db.exec(`create table if not exists provider_auth_incidents(session text primary key, fingerprint text not null);
      create table if not exists provider_auth_outbox(id text primary key, session text not null,
        body text not null, attempts integer not null default 0, next_at integer not null default 0);`);
  }

  tick(snapshot: Snapshot | null): Promise<void> {
    if (this.closed) return Promise.resolve();
    if (snapshot && snapshot !== this.previous) {
      this.observe(snapshot);
      this.previous = snapshot;
    }
    return this.delivery ??= this.drain().finally(() => { this.delivery = undefined; });
  }

  private observe(snapshot: Snapshot): void {
    const incident = this.db.prepare('select fingerprint from provider_auth_incidents where session=?');
    const open = this.db.prepare('insert into provider_auth_incidents(session,fingerprint) values(?,?)');
    const close = this.db.prepare('delete from provider_auth_incidents where session=?');
    const enqueue = this.db.prepare('insert into provider_auth_outbox(id,session,body) values(?,?,?)');
    this.db.exec('begin immediate');
    try {
      for (const p of Object.values(snapshot.providers)) {
        if (!/^[a-z0-9_.-]{1,80}$/i.test(p.id)) continue;
        if (this.checkedSince !== undefined) {
          const checkedAt = Date.parse(p.attemptedAt ?? '');
          if (!Number.isFinite(checkedAt) || checkedAt < this.checkedSince) continue;
        }
        const issues = providerSessionIssues(p);
        for (const kind of sessions) {
          const session = `${p.id}:${kind}`;
          const active = incident.get(session) as { fingerprint: string } | undefined;
          if (issues.includes(kind) && !active) {
            const fingerprint = `augur:auth:${this.host}:${session}:${randomUUID()}`;
            open.run(session, fingerprint);
            enqueue.run(fingerprint, session, JSON.stringify(alert(p, kind, this.host, this.now(), fingerprint, false)));
          } else if (active && !issues.includes(kind) && recovered(p, kind)) {
            close.run(session);
            enqueue.run(`${active.fingerprint}:recovered`, session, JSON.stringify(alert(p, kind, this.host, this.now(), active.fingerprint, true)));
          }
        }
      }
      this.db.exec('commit');
    } catch (error) {
      this.db.exec('rollback');
      throw error;
    }
  }

  private async drain(): Promise<void> {
    const pending = this.db.prepare(`select id,body,attempts from provider_auth_outbox e where e.next_at<=?
      and not exists(select 1 from provider_auth_outbox p where p.session=e.session and p.rowid<e.rowid)
      order by e.rowid limit 20`).all(this.now()) as unknown as Pending[];
    const sent = this.db.prepare('delete from provider_auth_outbox where id=?');
    const retry = this.db.prepare('update provider_auth_outbox set attempts=attempts+1,next_at=? where id=?');
    for (const item of pending) {
      if (this.closed) break;
      try {
        await this.send(item.id, JSON.parse(item.body) as object);
        sent.run(item.id);
      } catch {
        retry.run(this.now() + Math.min(300_000, 1000 * 2 ** Math.min(item.attempts, 9)), item.id);
      }
    }
  }

  async stop(): Promise<void> {
    this.closed = true;
    await this.delivery;
  }
}
