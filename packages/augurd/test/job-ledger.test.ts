import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LedgerJob, LedgerMetadata, NodeJobPage } from '@augur/dispatch-protocol';
import { Store } from '../src/store.js';
import { JobLedger, LEDGER_DELETE_JOB_CHANGES_SQL, LEDGER_LAST_JOB_CHANGE_SQL, MemoryAlertSink } from '../src/job-ledger.js';
import { JobPoller } from '../src/job-poller.js';
import { inferStamp, pipePeer, readPipePeer, readProcess } from '../src/job-stamp.js';
import { fillJobName, fillJobSummary, LocalJobSummarizer } from '../src/job-summary.js';
import { cogitatorHeaders } from '../src/adapters/api.js';
import { stampFromHeaders } from '@augur/dispatch-protocol';
import { makeEnv, request, ROUTES, submitOk, terminal } from './harness.js';
import { Supervisor } from '../src/supervisor.js';
import { enabledAdapters } from '../src/adapters/index.js';
import type { PolicyFile } from '@augur/core';

const cleanup: Array<() => void> = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); vi.useRealTimers(); });
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'augur-ledger-')), store = new Store(dir);
  cleanup.push(() => { try { store.close(); } catch {} rmSync(dir, { recursive: true, force: true }); });
  return { dir, store, ledger: store.ledger };
}
/** A job that failed `ago` milliseconds before now. */
function failedAgo(localId: string, ago: number): LedgerJob {
  const end = Date.now() - ago;
  return job(localId, { state: 'failed', createdAt: end - 11, startedAt: end - 10, endedAt: end, durationMs: 10, updatedAt: end, lastActivityAt: end });
}
function job(localId = '1', over: Partial<LedgerJob> = {}): LedgerJob {
  return { id: `alpha:${localId}`, node: 'alpha', localId, kind: 'llm-request', state: 'running', stamp: { sessionId: 'session-1', sessionTitle: 'Review', origin: 'cli' }, attribution: { session: 'stamped', origin: 'stamped', process: 'unknown', host: 'unknown' }, summary: 'Review notes', summarySource: 'caller', route: 'local', model: 'summarize', activity: 'summarize', createdAt: 1, startedAt: 2, endedAt: null, durationMs: null, updatedAt: 2, lastActivityAt: 2, parentId: null, retryOf: null, retriedAs: null, usage: null, exitReason: null, compacted: false, ...over };
}
const page = (jobs: LedgerJob[], since = 0, more = false): NodeJobPage => ({ version: 1, node: 'alpha', events: jobs.map((job, i) => ({ seq: String(since + i + 1), at: 10, job })), next: String(since + jobs.length), more });
const meta = (): LedgerMetadata => ({ stamp: {}, attribution: { session: 'unknown', origin: 'unknown', process: 'unknown', host: 'unknown' }, summary: '', summarySource: 'none', name: '', nameSource: 'none', model: null, compacted: false });
function insert(store: Store, id = 'local', project?: string) {
  store.insert({ id, route: 'route', adapter: 'exec', activity: 'research', dataTier: 'public', tools: 'none', output: 'text_only', cwd: '/work', createdAt: 1, rootJobId: id, parentJobId: null, depth: 0, caller: { kind: 'cli', project }, named: false, expectFile: null, timeoutS: null, harnessVersion: null, workspace: null });
}

describe('the durable ledger', () => {
  it('keeps browser project attribution local across a store reopen', () => {
    const { dir, store } = fixture();
    insert(store, 'browser-job', '  Private workspace label  ');
    store.close();
    const reopened = new Store(dir);
    try {
      expect(reopened.browserProject('browser-job')).toBe('Private workspace label');
      expect(reopened.get('browser-job')?.caller).toEqual({ kind: 'cli' });
      expect(JSON.stringify(reopened.ledger.changes())).not.toContain('Private workspace label');
    } finally { reopened.close(); }
  });

  it('uses the per-job index for job change lookups and deletions across both channels', () => {
    const { store } = fixture();
    store.db.exec(`with recursive rows(i) as (values(1) union all select i+1 from rows where i<10000)
      insert into ledger_changes(at,job_id,body,channel)
      select i,'alpha:' || i,'{}',channel from rows cross join (select 'jobs' as channel union all select 'sessions')`);
    for (const sql of [LEDGER_LAST_JOB_CHANGE_SQL, LEDGER_DELETE_JOB_CHANGES_SQL]) {
      const plan = store.db.prepare(`explain query plan ${sql}`).all('alpha:1') as Array<{ detail: string }>;
      const detail = plan.map(row => row.detail).join('\n');
      expect(detail).toContain('ledger_changes_job');
      expect(detail).not.toContain('ledger_changes_channel');
    }
  });

  it('orders session discovery, activity and title changes with jobs while keeping the default channel', () => {
    const { ledger } = fixture();
    ledger.ingest('alpha', page([job()]));
    const first = ledger.changes('0', 100, 'sessions');
    expect(first.changes).toMatchObject([{ channel: 'sessions', session: { sessionId: 'session-1', title: 'Review', firstSeenAt: 1, lastActiveAt: 2 } }]);
    const jobs = ledger.changes();
    expect(jobs.changes).toMatchObject([{ channel: 'jobs', job: { id: 'alpha:1' } }]);
    expect(BigInt(first.changes[0]!.cursor)).toBeLessThan(BigInt(jobs.changes[0]!.cursor));
    expect(first.cursor).toBe(jobs.cursor); expect(first.cursor).toBe(ledger.globalCursor());
    ledger.ingest('alpha', page([job()], 1));
    expect(ledger.changes(first.cursor, 100, 'sessions').changes).toEqual([]);
    ledger.ingest('alpha', page([job('1', { stamp: { sessionId: 'session-1', sessionTitle: 'Renamed' }, lastActivityAt: 5 })], 2));
    expect(ledger.changes(first.cursor, 100, 'sessions').changes).toMatchObject([{ session: { title: 'Renamed', firstSeenAt: 1, lastActiveAt: 5 } }]);
    ledger.ingest('alpha', page([job('2', { createdAt: 0, stamp: { sessionId: 'session-1', sessionTitle: 'Old title' } })], 3));
    expect(ledger.sessions()).toEqual([{ sessionId: 'session-1', title: 'Renamed', firstSeenAt: 0, lastActiveAt: 5 }]);
    expect(() => ledger.changes('0', 100, 'unknown' as never)).toThrow('channel');
    expect(JSON.stringify(ledger.changes('0', 100, 'sessions'))).not.toMatch(/prompt|answer|host|route|model|path/);
  });

  it('records caller sessions and title lookup changes without a job update', () => {
    const { store, ledger } = fixture(); insert(store);
    store.db.prepare('update jobs set caller=? where id=?').run(JSON.stringify({ kind: 'cli', session: 'caller-session' }), 'local');
    let title: string | undefined; ledger.setSessionTitleLookup(() => title);
    expect(ledger.sessions()).toEqual([{ sessionId: 'caller-session', title: null, firstSeenAt: 1, lastActiveAt: 1 }]);
    const before = ledger.globalCursor(); title = 'Named session';
    expect(ledger.changes(before, 100, 'sessions').changes).toMatchObject([{ session: { title } }]);
    expect(ledger.changes(before).changes).toEqual([]);
    expect(BigInt(ledger.changes(before).cursor)).toBeGreaterThan(BigInt(before));
    const current = ledger.globalCursor();
    expect(ledger.changes(current, 100, 'sessions').changes).toEqual([]);
  });

  it('migrates old job changes and backfills durable session rows across a restart', () => {
    const { dir, store, ledger } = fixture();
    ledger.ingest('alpha', page([job()])); insert(store);
    ledger.setLocalMetadata('local', { ...meta(), stamp: { sessionId: 'local-session', sessionTitle: 'Local' } });
    store.db.exec("update jobs set ledger=json_remove(ledger,'$.name','$.nameSource'); update ledger_remote set body=json_remove(body,'$.name','$.nameSource'); update ledger_changes set body=json_remove(body,'$.name','$.nameSource') where channel='jobs'");
    store.db.exec("delete from ledger_changes where channel='sessions'; delete from ledger_sessions; drop index ledger_changes_channel; alter table ledger_changes drop column channel");
    store.close();
    const reopened = new Store(dir); cleanup.push(() => reopened.close());
    expect(reopened.get('local')?.ledger).toMatchObject({ name: '', nameSource: 'none' });
    expect(reopened.ledger.get('alpha:1')?.job).toMatchObject({ name: '', nameSource: 'none' });
    expect(reopened.ledger.changes().changes[0]?.job).toMatchObject({ name: '', nameSource: 'none' });
    expect(reopened.ledger.sessions().map(row => row.sessionId)).toEqual(['local-session', 'session-1']);
    expect(reopened.ledger.changes().changes.every(change => change.channel === 'jobs')).toBe(true);
    expect(reopened.ledger.changes('0', 100, 'sessions').changes).toHaveLength(2);
    const cursor = reopened.ledger.globalCursor(); cleanup.pop(); reopened.close();
    const again = new Store(dir); cleanup.push(() => again.close());
    expect(again.ledger.globalCursor()).toBe(cursor);
  });

  it('retains a looked-up title across a restart without replaying an older stamped title', () => {
    const { dir, store, ledger } = fixture(); ledger.ingest('alpha', page([job()]));
    ledger.setSessionTitleLookup(() => 'Current title');
    expect(ledger.sessions()[0]!.title).toBe('Current title');
    const cursor = ledger.globalCursor(); store.close();
    const reopened = new Store(dir); cleanup.push(() => reopened.close());
    expect(reopened.ledger.sessions()[0]!.title).toBe('Current title');
    expect(reopened.ledger.globalCursor()).toBe(cursor);
    reopened.ledger.ingest('alpha', page([job('1', { state: 'stalled' })], 1));
    expect(reopened.ledger.sessions()[0]!.title).toBe('Current title');
  });

  it('pages each channel on the global sequence and keeps full precision cursors', () => {
    const { store, ledger } = fixture();
    ledger.ingest('alpha', page([job(), job('2', { stamp: { sessionId: 'other' } })]));
    const first = ledger.changes('0', 1, 'sessions'); expect(first.more).toBe(true);
    const rest = ledger.changes(first.cursor, 1, 'sessions'); expect(rest.more).toBe(false);
    expect([...first.changes, ...rest.changes].map(change => change.session.sessionId)).toEqual(['session-1', 'other']);
    expect(rest.cursor).toBe(ledger.globalCursor());
    store.db.exec("update sqlite_sequence set seq=9007199254740993 where name='ledger_changes'");
    expect(ledger.globalCursor()).toBe('9007199254740993');
    ledger.ingest('alpha', page([job('3', { stamp: {} })], 2));
    expect(ledger.changes('9007199254740993').changes[0]!.cursor).toBe('9007199254740994');
  });

  it('includes card origin and the latest endings independently of pagination', () => {
    const { store, ledger } = fixture(); insert(store, 'active');
    ledger.setLocalMetadata('active', { ...meta(), stamp: { sessionId: 's', origin: 'cli', host: 'desktop' } });
    ledger.setSessionTitleLookup(id => id === 's' ? 'Review' : undefined);
    ledger.refreshLive([{ ...store.get('active')!, stalled: true, lastActivityAt: 4, activityLine: 'PRIVATE_OUTPUT' }]);
    for (let i = 0; i < 35; i++) {
      insert(store, String(i)); store.transition(String(i), 'running', { startedAt: 2 }, 2);
      store.transition(String(i), 'failed', { reason: 'Permission denied' }, 10 + i);
    }
    const first = ledger.list({ limit: 1 });
    expect(first.jobs).toHaveLength(1);
    expect(first.cards!.jobs).toHaveLength(1);
    expect(first.cards!.jobs[0]).toMatchObject({ id: `${ledger.node}:active`, tools: 'none', dataTier: 'public', depth: 0, stalled: true, origin: { sessionId: 's', sessionTitle: 'Review', host: 'desktop' }, activityLine: 'Output activity' });
    expect(first.cards!.recent).toHaveLength(30);
    expect(first.cards!.recent[0]!.id).toBe(`${ledger.node}:34`);
    expect(first.cards!.recent.at(-1)!.id).toBe(`${ledger.node}:5`);
    expect(first.cards!.recent[0]!.reason).toBe('Permission denied');
    expect(ledger.list({ limit: 1, page: first.next! }).cards!.recent).toEqual(first.cards!.recent);
    expect(ledger.list({ session: 's' }).cards!.recent).toEqual([]);
    expect(JSON.stringify(first.cards)).not.toContain('PRIVATE_OUTPUT');
  });

  it('exposes the stored failure reason as one line capped at 300 characters', () => {
    const { store, ledger } = fixture(); insert(store);
    const reason = 'copying the working directory failed: permission denied';
    store.transition('local', 'failed', { reason: reason + '\n' + 'x'.repeat(400) }, 12);
    const failureReason = (reason + ' ' + 'x'.repeat(400)).slice(0, 300);
    expect(ledger.get('local')?.job).toMatchObject({ state: 'failed', exitReason: 'failed', failureReason, startedAt: null });
    expect(ledger.list().jobs[0]?.failureReason).toBe(failureReason);
    expect(ledger.changes().changes.at(-1)?.job.failureReason).toBe(failureReason);
    insert(store, 'without-reason'); store.transition('without-reason', 'failed', {}, 12);
    expect(ledger.get('without-reason')?.job).not.toHaveProperty('failureReason');
  });

  it('adds the optional code to an old database and preserves it across a restart', () => {
    const { dir, store } = fixture(); insert(store);
    store.db.exec('alter table jobs drop column failure_code'); store.close();
    const migrated = new Store(dir);
    expect(migrated.get('local')).not.toHaveProperty('failureCode');
    migrated.transition('local', 'failed', { reason: 'Policy rejected the request', failureCode: 'cyber_policy' }, 12);
    expect(migrated.ledger.changes().changes.at(-1)?.job.failureCode).toBe('cyber_policy');
    migrated.close();
    const reopened = new Store(dir); cleanup.push(() => reopened.close());
    expect(reopened.get('local')).toMatchObject({ reason: 'Policy rejected the request', failureCode: 'cyber_policy' });
    expect(reopened.ledger.get('local')?.job).toMatchObject({ failureReason: 'Policy rejected the request', failureCode: 'cyber_policy' });
  });

  it('migrates and persists node gaps and stale job overlays across a restart', () => {
    const { dir, store, ledger } = fixture();
    ledger.ingest('alpha', page([job()]));
    store.db.exec('alter table ledger_nodes drop column gap');
    const migrated = new JobLedger(store.db, { get: id => store.get(id), all: () => store.list({ limit: 1000 }) });
    expect(migrated.nodes()[0]!.gap).toBeNull();
    const gap = { at: 1000, from: '1', to: '10', retentionDays: 7 };
    migrated.recoverGap('alpha', gap); migrated.close(); store.close();
    const reopened = new Store(dir); cleanup.push(() => reopened.close());
    expect(reopened.ledger.nodes()[0]).toMatchObject({ cursor: '10', gap, unreachableSince: null });
    reopened.ledger.ingest('alpha', page([], 10));
    expect(reopened.ledger.get('alpha:1')?.job.state).toBe('node-lost');
    expect(reopened.ledger.nodes()[0]!.gap).toEqual(gap);
  });
  it('migrates node poll times and retains the successful time during an outage', () => {
    const { store, ledger } = fixture();
    ledger.ingest('alpha', page([job()]));
    const lastSeen = ledger.nodes()[0]!.lastSeenAt;
    ledger.unreachable('alpha');
    expect(ledger.nodes()[0]!.lastPollAt).toBeGreaterThanOrEqual(lastSeen!);
    expect(ledger.nodes()[0]!.lastSeenAt).toBe(lastSeen);
    store.db.exec('alter table ledger_nodes drop column last_poll_at');
    const migrated = new JobLedger(store.db, { get: id => store.get(id), all: () => store.list({ limit: 1000 }) });
    expect(migrated.nodes()[0]!.lastPollAt).toBeNull(); migrated.close();
  });
  it('projects existing jobs, transitions, usage, retries, and new metadata without a second local job table', () => {
    const { store, ledger } = fixture();
    insert(store); insert(store, 'next');
    ledger.setLocalMetadata('local', { ...meta(), stamp: { sessionId: 's' }, summary: 'Read notes', summarySource: 'caller' });
    expect(ledger.list({ session: 's' }).jobs[0]).toMatchObject({ id: `${ledger.node}:local`, state: 'queued' });
    store.transition('local', 'running', { startedAt: 2 }, 2);
    store.setUsage('local', { source: 'reported', inputTokens: 2, outputTokens: 3 });
    store.transition('local', 'failed', { endedAt: 12 }, 12); store.linkRetry('local', 'next');
    expect(ledger.get('local')).toEqual(ledger.get(`${ledger.node}:local`));
    expect(ledger.list({ root: 'local', localState: 'failed' }).jobs.map(j => j.localId)).toEqual(['local']);
    expect(ledger.list({ root: `${ledger.node}:local` }).jobs.map(j => j.localId)).toEqual(['local']);
    expect(ledger.counts({ root: 'local', localState: 'failed' }).failed).toBe(1);
    expect(() => ledger.list({ localState: 'invalid' as never })).toThrow();
    expect(() => ledger.list({ root: 1 as never })).toThrow();
    expect(ledger.get(`${ledger.node}:local`)).toMatchObject({ job: { state: 'failed', durationMs: 10, usage: { outputTokens: 3 } }, retries: [{ localId: 'next' }] });
  });
  it('replays a node batch idempotently, rejects gaps and terminal regression, and rolls a failed batch back', () => {
    const { ledger } = fixture(), batch = page([job()]);
    ledger.ingest('alpha', batch); const before = ledger.changes(); ledger.ingest('alpha', batch);
    expect(ledger.changes()).toEqual(before); expect(ledger.list().jobs).toHaveLength(1);
    expect(() => ledger.ingest('alpha', page([job('2')], 2))).toThrow(/gap/);
    ledger.ingest('alpha', page([job('1', { state: 'done', endedAt: 12, durationMs: 10 })], 1));
    expect(() => ledger.ingest('alpha', page([job('2'), job()], 2))).toThrow(/transition/);
    expect(ledger.cursor('alpha')).toBe('2'); expect(ledger.get('alpha:2')).toBeNull();
    expect(ledger.get('alpha:1')?.job.state).toBe('done');
    ledger.ingest('alpha', batch);
    expect(ledger.cursor('alpha')).toBe('2');
    expect(() => ledger.ingest('alpha', page([], 3))).toThrow(/gap/);
  });
  it('marks active jobs node-lost while keeping terminal jobs and the cursor, and recovers without an event', () => {
    const { ledger } = fixture();
    ledger.ingest('alpha', page([job(), job('2', { state: 'done', endedAt: 3, durationMs: 1 })]));
    ledger.unreachable('alpha'); const first = ledger.nodes()[0]!.unreachableSince;
    ledger.unreachable('alpha');
    expect(ledger.nodes()[0]).toMatchObject({ cursor: '2', unreachableSince: first });
    expect(ledger.get('alpha:1')?.job.state).toBe('node-lost'); expect(ledger.get('alpha:2')?.job.state).toBe('done');
    ledger.ingest('alpha', page([], 2));
    expect(ledger.get('alpha:1')?.job.state).toBe('running'); expect(ledger.nodes()[0]!.unreachableSince).toBeNull();
    expect(ledger.changes().changes.map(c => c.job.state)).toContain('node-lost');
  });
  it('retains identities, cursors, and dirty local changes across a reopen', () => {
    const { dir, store, ledger } = fixture();
    ledger.ingest('alpha', page([job()])); insert(store);
    const node = ledger.node; store.close();
    const reopened = new Store(dir); cleanup.push(() => reopened.close());
    expect(reopened.ledger.node).toBe(node); expect(reopened.ledger.cursor('alpha')).toBe('1');
    expect(reopened.ledger.list().jobs).toHaveLength(2);
    expect(reopened.ledger.changes().changes.some(c => c.job.localId === 'local')).toBe(true);
  });
  it('compacts each old terminal job atomically, resumes after interruption, and keeps recent and active rows', () => {
    const { store } = fixture();
    let now = 100 * 86400000;
    const ledger = new JobLedger(store.db, { get: id => store.get(id), all: () => store.list() }, () => now);
    ledger.ingest('alpha', page([job('1', { state: 'done', endedAt: 12, durationMs: 10, stamp: { sessionId: 's', sessionTitle: 'Title', pid: 10 } }), job('2')]));
    expect(() => ledger.compact(90, () => { throw new Error('interrupted'); })).toThrow('interrupted');
    expect(ledger.get('alpha:1')?.job.compacted).toBe(false);
    expect(ledger.compact(90)).toBe(1);
    expect(ledger.get('alpha:1')?.job).toMatchObject({ compacted: true, stamp: { sessionId: 's', sessionTitle: 'Title' } });
    expect(ledger.get('alpha:1')?.job.stamp.pid).toBeUndefined();
    expect(ledger.changes().changes.filter(c => c.job.id === 'alpha:1')).toHaveLength(1);
    expect(ledger.compact(90)).toBe(0); expect(ledger.list().jobs).toHaveLength(2);
    ledger.ingest('alpha', page([job('3', { state: 'done', createdAt: now - 10, startedAt: now - 9, endedAt: now - 1, durationMs: 8 })], 2));
    expect(ledger.compact(1)).toBe(0); now += 2 * 86400000; expect(ledger.compact(1)).toBe(1);
    for (const retention of [-1, 1.5, 3651]) expect(() => ledger.compact(retention)).toThrow();
  });
  it('filters and counts every supported field, pages equal timestamps, and rejects incompatible cursors', () => {
    const { ledger } = fixture();
    ledger.ingest('alpha', page([job('1'), job('2', { kind: 'download', state: 'queued', stamp: { sessionId: 'other', origin: 'service' }, route: 'download', summary: 'Install model' }), job('3', { parentId: 'alpha:1' })]));
    for (const q of [{ session: 'session-1' }, { origin: 'cli' as const }, { kind: ['llm-request' as const] }, { state: ['running' as const] }, { route: 'local' }, { text: 'review' }]) expect(ledger.list(q).jobs).toHaveLength(2);
    expect(ledger.list({ node: 'other' }).jobs).toEqual([]); expect(ledger.list({ from: 2 }).jobs).toEqual([]); expect(ledger.list({ to: 1 }).jobs).toHaveLength(3);
    const first = ledger.list({ limit: 1, order: 'asc' }); const second = ledger.list({ limit: 1, order: 'asc', page: first.next! });
    expect(first.jobs[0]!.id).not.toBe(second.jobs[0]!.id);
    expect(() => ledger.list({ page: first.next!, order: 'desc' })).toThrow(/page/);
    expect(ledger.get('alpha:1')?.children.map(j => j.id)).toEqual(['alpha:3']);
    expect(ledger.get('alpha:3')?.parent?.id).toBe('alpha:1');
    expect(ledger.counts({ session: 'session-1' }).running).toBe(2);
    for (const q of [{ limit: 0 }, { state: ['bogus'] }, { sort: 'unknown' }, { from: NaN }, { token: 'private' }]) expect(() => ledger.list(q as never)).toThrow();
  });
  it('never persists request or answer fields or the output-derived live activity line', () => {
    const { dir, store, ledger } = fixture(); insert(store);
    ledger.setLocalMetadata('local', { ...meta(), prompt: 'PRIVATE_PROMPT_SENTINEL' } as LedgerMetadata);
    ledger.refreshLive([{ ...store.get('local')!, activityLine: 'PRIVATE_ANSWER_SENTINEL', lastActivityAt: 4, stalled: true }]);
    expect(ledger.list().jobs[0]!.activityLine).toBe('Output activity');
    expect(JSON.stringify(ledger.list())).not.toContain('PRIVATE_ANSWER_SENTINEL');
    expect(() => ledger.ingest('alpha', page([{ ...job(), prompt: 'PRIVATE_PROMPT_SENTINEL' } as LedgerJob]))).toThrow();
    const rows = JSON.stringify(store.db.prepare('select body from ledger_changes').all());
    expect(rows).not.toContain('PRIVATE_');
    store.db.exec('pragma wal_checkpoint(full)');
    for (const name of ['state.db', 'state.db-wal']) expect(readFileSync(join(dir, name)).includes(Buffer.from('PRIVATE_'))).toBe(false);
  });
  it('compacts local execution detail and retains one summary event and its chain links', () => {
    const { store, ledger } = fixture(); insert(store); insert(store, 'retry');
    ledger.setLocalMetadata('local', { ...meta(), stamp: { pid: 5, sessionId: 'session', sessionTitle: 'Title', host: 'host' }, summary: 'Read notes', summarySource: 'caller', name: 'Review notes', nameSource: 'local-model' });
    store.transition('local', 'running', { startedAt: 2 }, 2); store.transition('local', 'failed', { endedAt: 12, reason: 'detail' }, 12); store.linkRetry('local', 'retry');
    expect(ledger.compact(90)).toBe(1);
    expect(store.get('local')).toMatchObject({ cwd: '', reason: null, ledger: { compacted: true, summary: 'Read notes', name: 'Review notes', nameSource: 'local-model' } });
    expect(store.events('local')).toEqual([]);
    expect(ledger.get(`${ledger.node}:local`)).toMatchObject({ job: { stamp: { sessionId: 'session', sessionTitle: 'Title' }, name: 'Review notes' }, retries: [{ localId: 'retry' }] });
    expect(ledger.changes().changes.filter(change => change.job.localId === 'local')).toHaveLength(1);
  });
  it('keeps node progress transient and leaves jobs running when a sink rejects delivery', async () => {
    const { store, ledger } = fixture();
    ledger.ingest('alpha', page([job('1', { state: 'stalled', activityLine: 'PRIVATE_REMOTE_LINE' })]));
    expect(ledger.get('alpha:1')?.job.activityLine).toBe('PRIVATE_REMOTE_LINE');
    expect(JSON.stringify(store.db.prepare('select body from ledger_remote').all())).not.toContain('PRIVATE_REMOTE_LINE');
    expect(JSON.stringify(ledger.changes())).not.toContain('PRIVATE_REMOTE_LINE');
    ledger.setSink({ emit: async () => { throw new Error('unavailable'); } });
    expect(ledger.checkAlerts()).toHaveLength(1); await Promise.resolve();
    expect(ledger.get('alpha:1')?.job.state).toBe('stalled');
  });
  it('emits deduplicated failure, stall, and route-specific duration alerts after eight completed samples', () => {
    const { ledger } = fixture(), sink = new MemoryAlertSink(); ledger.setSink(sink);
    const samples = Array.from({ length: 8 }, (_, i) => job(String(i), { state: 'done', endedAt: 12, durationMs: 10 }));
    ledger.ingest('alpha', page([...samples.slice(0, 7), job('slow'), job('stalled', { state: 'stalled' }), failedAgo('failed', 1000)]));
    expect(ledger.checkAlerts().map(a => a.type).sort()).toEqual(['job.failed', 'job.stalled']);
    ledger.ingest('alpha', page([samples[7]!], 10));
    expect(ledger.checkAlerts()).toMatchObject([{ type: 'job.over-usual-time', jobId: 'alpha:slow', samples: 8, usualMs: 10 }]);
    expect(ledger.checkAlerts()).toEqual([]); expect(sink.events).toHaveLength(3);
    expect(ledger.alerts()).toEqual(sink.events);
  });
  it('does not alert on failures that ended long ago, such as history read on a first start', () => {
    const { ledger } = fixture();
    ledger.ingest('alpha', page([{ ...failedAgo('old', 2 * 3600000), failureReason: 'Connection refused' }, failedAgo('recent', 60000)]));
    expect(ledger.checkAlerts().map(a => a.jobId)).toEqual(['alpha:recent']);
  });
  it('uses completion order and suppresses repeated reasons across restarts and alert windows', () => {
    vi.useFakeTimers();
    const { dir, store, ledger } = fixture();
    const first = { ...failedAgo('first', 3000), failureReason: 'Timed out after 4 seconds on attempt 12' };
    const repeat = { ...failedAgo('repeat', 2000), failureReason: 'Timed out after 120 seconds on attempt 8' };
    ledger.ingest('alpha', page([repeat, first]));
    expect(ledger.checkAlerts().map(a => a.id)).toEqual(['alpha:first:job.failed']);
    store.close();
    const reopened = new Store(dir);
    cleanup.push(() => reopened.close());
    reopened.ledger.ingest('alpha', page([{ ...failedAgo('again', 1000), failureReason: first.failureReason }], 2));
    expect(reopened.ledger.checkAlerts()).toEqual([]);
    expect(reopened.ledger.alerts().map(a => a.id)).toEqual(['alpha:first:job.failed']);
    vi.setSystemTime(Date.now() + 2 * 3600000);
    reopened.ledger.ingest('alpha', page([{ ...failedAgo('later', 1000), failureReason: first.failureReason }], 3));
    expect(reopened.ledger.checkAlerts()).toEqual([]);
  });
  it('alerts on a different reason and resets the route after a success', () => {
    const { ledger } = fixture();
    const first = { ...failedAgo('first', 4000), failureReason: 'Connection refused' };
    const other = { ...failedAgo('other', 3000), failureReason: 'Request rejected' };
    const success = { ...failedAgo('success', 2000), state: 'done' as const };
    const again = { ...failedAgo('again', 1000), failureReason: first.failureReason };
    ledger.ingest('alpha', page([first, other]));
    expect(ledger.checkAlerts().map(a => a.jobId)).toEqual(['alpha:first', 'alpha:other']);
    ledger.ingest('alpha', page([again, success], 2));
    expect(ledger.checkAlerts().map(a => a.jobId)).toEqual(['alpha:again']);
  });
  it('does not alert on a failure that failover moved to another route, but does when the retry fails too', () => {
    const { ledger } = fixture();
    ledger.ingest('alpha', page([{ ...failedAgo('first', 2000), retriedAs: 'alpha:second' }, { ...failedAgo('second', 1000), retryOf: 'alpha:first' }]));
    expect(ledger.checkAlerts().map(a => a.jobId)).toEqual(['alpha:second']);
  });
  it('applies alert switches, the duration multiplier, and the minimum sample count', () => {
    const { ledger } = fixture();
    const settings = { stalled: false, failed: false, overUsualTime: false, usualMultiple: 4, minSamples: 2 };
    ledger.ingest('alpha', page([job('sample', { state: 'done', endedAt: 30002, durationMs: 30000 }), job('slow'), job('stalled', { state: 'stalled' }), failedAgo('failed', 1000)]));
    expect(ledger.checkAlerts(settings)).toEqual([]);
    expect(ledger.checkAlerts({ ...settings, overUsualTime: true })).toEqual([]);
    ledger.ingest('alpha', page([job('sample2', { state: 'done', endedAt: 30002, durationMs: 30000 })], 4));
    expect(ledger.checkAlerts({ ...settings, overUsualTime: true })).toMatchObject([{ type: 'job.over-usual-time', usualMs: 30000, samples: 2 }]);
    expect(ledger.checkAlerts({ ...settings, failed: true, stalled: true }).map(event => event.type).sort()).toEqual(['job.failed', 'job.stalled']);
  });
  it.each([
    ['keeps the last diagnostic after redaction', `process.stderr.write(${JSON.stringify('earlier message\r\n  HTTP 401: \x1b[31mdenied\x1b[0m\x07 sk-example Bearer example.token ' + 'YWFh'.repeat(12) + '== ' + 'detail.'.repeat(50) + '\r\n  \r\n')})`, ('exit 2: HTTP 401: denied [redacted] [redacted] [redacted] ' + 'detail.'.repeat(50)).slice(0, 300)],
    ['omits echoed job input', "process.stderr.write('Invalid input: ' + JSON.stringify(require('node:fs').readFileSync(0, 'utf8')))", 'exit 2'],
    ['omits a truncated input echo', "process.stderr.write('Invalid input: ' + require('node:fs').readFileSync(0, 'utf8').slice(0, 32))", 'exit 2'],
  ])('%s in the failure reason', async (_label, stderr, reason) => {
    const env = makeEnv({ persistPrompts: false });
    cleanup.push(() => env.dispose());
    env.writeRoutes({ raw: { ...ROUTES.raw, options: { command: process.execPath, argsJson: JSON.stringify(['-e', `${stderr}; process.exitCode = 2;`]) } } });
    const id = submitOk(env.sup, request({ route: 'raw', text: 'Private "request" text with more than 32 characters', tools: 'write' }, env.root));
    expect(await terminal(env.sup, env.store, id)).toMatchObject({ state: 'failed', reason });
    expect(env.store.ledger.get(id)?.job.failureReason).toBe(reason);
  });
});

describe('node polling', () => {
  it('retries an expired cursor at the page budget boundary in the same poll', async () => {
    const { ledger } = fixture();
    let expired = false;
    const request = vi.fn(async (url: string | URL | Request) => {
      const since = Number(new URL(String(url)).searchParams.get('since'));
      if (since === 9) { expired = true; return new Response(JSON.stringify({ error: { code: 'cursor_expired', oldest: '20' } }), { status: 410 }); }
      return new Response(JSON.stringify(page([job(String(since + 1))], since, true)));
    });
    const poller = new JobPoller(ledger, () => [{ node: 'alpha', url: 'http://localhost' }], request as typeof fetch);
    await poller.poll(); poller.close();
    expect(expired).toBe(true); expect(request).toHaveBeenCalledTimes(11);
    expect(ledger.nodes()[0]).toMatchObject({ cursor: '21', unreachableSince: null, gap: { from: '9', to: '20' } });
    expect(ledger.get('alpha:21')?.job.state).toBe('running');
  });
  it('bounds repeated advancing expiry responses without marking the node unreachable', async () => {
    const { ledger } = fixture();
    const request = vi.fn(async (url: string | URL | Request) => new Response(JSON.stringify({ error: { code: 'cursor_expired', oldest: String(Number(new URL(String(url)).searchParams.get('since')) + 1) } }), { status: 410 }));
    const poller = new JobPoller(ledger, () => [{ node: 'alpha', url: 'http://localhost' }], request as typeof fetch);
    await poller.poll(); poller.close();
    expect(request).toHaveBeenCalledTimes(10);
    expect(ledger.nodes()[0]).toMatchObject({ cursor: '10', unreachableSince: null, gap: { from: '9', to: '10' } });
  });
  it('recovers expired history immediately, keeps the gap, and settles only jobs with newer events', async () => {
    const { store, ledger } = fixture();
    ledger.ingest('alpha', page([job('1', { state: 'stalled' }), job('2'), job('3', { state: 'done', endedAt: 12, durationMs: 10 })]));
    ledger.unreachable('alpha');
    const request = vi.fn(async (url: string | URL | Request) => {
      const since = new URL(String(url)).searchParams.get('since');
      if (since === '3') return new Response(JSON.stringify({ error: { code: 'cursor_expired', oldest: '10', retentionDays: 7, prompt: 'PRIVATE_GAP_PROMPT', answer: 'PRIVATE_GAP_ANSWER' } }), { status: 410 });
      expect(ledger.nodes()[0]).toMatchObject({ cursor: '10', unreachableSince: null });
      return new Response(JSON.stringify(page([job('2', { state: 'done', endedAt: 12, durationMs: 10 }), job('4')], 10)));
    });
    const poller = new JobPoller(ledger, () => [{ node: 'alpha', url: 'http://localhost' }], request as typeof fetch);
    const before = Date.now(); await poller.poll(); poller.close();
    expect(request).toHaveBeenCalledTimes(2);
    const node = ledger.nodes()[0]!;
    expect(node).toMatchObject({ cursor: '12', unreachableSince: null, gap: { from: '3', to: '10', retentionDays: 7 } });
    expect(node.gap!.at).toBeGreaterThanOrEqual(before); expect(node.gap!.at).toBeLessThanOrEqual(Date.now());
    expect(ledger.get('alpha:1')?.job.state).toBe('node-lost');
    expect(ledger.get('alpha:2')?.job.state).toBe('done'); expect(ledger.get('alpha:3')?.job.state).toBe('done');
    expect(ledger.get('alpha:4')?.job.state).toBe('running');
    ledger.ingest('alpha', page([], 12));
    expect(ledger.nodes()[0]!.gap).toEqual(node.gap);
    expect(ledger.changes().changes.filter(c => c.job.id === 'alpha:1').at(-1)?.job.state).toBe('node-lost');
    expect(ledger.checkAlerts()).toEqual([]);
    expect(JSON.stringify(store.db.prepare('select gap from ledger_nodes').all())).not.toContain('PRIVATE_GAP_');
    expect(JSON.stringify(ledger.changes())).not.toContain('PRIVATE_GAP_');
    ledger.ingest('alpha', page([job('1')], 12));
    expect(ledger.get('alpha:1')?.job.state).toBe('running');
  });
  it('replaces consecutive gaps and compares full unsigned 64-bit cursors', async () => {
    const { ledger } = fixture();
    ledger.recoverGap('alpha', { at: 1, from: '0', to: '9007199254740992' });
    const replies = [
      new Response(JSON.stringify({ error: { code: 'cursor_expired', oldest: '9007199254740993', retentionDays: 7 } }), { status: 410 }),
      new Response(JSON.stringify({ error: { code: 'cursor_expired', oldest: '18446744073709551615', retentionDays: 'invalid' } }), { status: 410 }),
      new Response(JSON.stringify({ ...page([]), next: '18446744073709551615' })),
    ];
    const request = vi.fn(async () => replies.shift()!);
    const poller = new JobPoller(ledger, () => [{ node: 'alpha', url: 'http://localhost' }], request as typeof fetch);
    await poller.poll(); poller.close();
    expect(request).toHaveBeenCalledTimes(3);
    expect(ledger.nodes()[0]).toMatchObject({ cursor: '18446744073709551615', unreachableSince: null, gap: { from: '9007199254740993', to: '18446744073709551615' } });
    expect(ledger.nodes()[0]!.gap!.retentionDays).toBeUndefined();
  });
  it.each([
    { error: { code: 'cursor_expired' } },
    ...['bad', '01', '-1', '18446744073709551616', '2', '1', 3, null].map(oldest => ({ error: { code: 'cursor_expired', oldest } })),
    { error: { code: 'future_cursor', oldest: '3' } }, {}, null, 'non-JSON',
  ])('keeps the cursor and marks the node unreachable for an invalid expiry: %j', async body => {
    const { ledger } = fixture(); ledger.ingest('alpha', page([job(), job('2')]));
    const request = vi.fn(async () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status: 410 }));
    const poller = new JobPoller(ledger, () => [{ node: 'alpha', url: 'http://localhost' }], request as typeof fetch);
    await poller.poll(); poller.close();
    expect(request).toHaveBeenCalledTimes(1);
    expect(ledger.nodes()[0]).toMatchObject({ cursor: '2', gap: null });
    expect(ledger.nodes()[0]!.unreachableSince).not.toBeNull();
  });
  it.each(['future_cursor', 'invalid_cursor'])('keeps HTTP 400 handling for %s', async code => {
    const { ledger } = fixture();
    const poller = new JobPoller(ledger, () => [{ node: 'alpha', url: 'http://localhost' }], (async () => new Response(JSON.stringify({ error: { code, oldest: '10' } }), { status: 400 })) as typeof fetch);
    await poller.poll(); poller.close();
    expect(ledger.nodes()[0]).toMatchObject({ cursor: '0', gap: null });
    expect(ledger.nodes()[0]!.unreachableSince).not.toBeNull();
  });
  it('times out and aborts a node request without advancing its cursor', async () => {
    vi.useFakeTimers();
    const { ledger } = fixture();
    const request = vi.fn((_url: unknown, options?: RequestInit) => new Promise<Response>((_resolve, reject) => options?.signal?.addEventListener('abort', () => reject(new Error('aborted')))));
    const poller = new JobPoller(ledger, () => [{ node: 'alpha', url: 'http://127.0.0.1:8470' }], request as typeof fetch);
    const pending = poller.poll(); await vi.advanceTimersByTimeAsync(3000); await pending;
    expect(ledger.cursor('alpha')).toBe('0'); expect(ledger.nodes()[0]!.unreachableSince).not.toBeNull();
    expect((request.mock.calls[0]![1]!.signal as AbortSignal).aborted).toBe(true);
    poller.close();
  });
  it('catches up with the persisted cursor, coalesces concurrent refreshes, and recovers after failure', async () => {
    const { ledger } = fixture(); let fail = false;
    const request = vi.fn(async (url: string | URL | Request) => {
      if (fail) throw new Error('offline');
      const since = new URL(String(url)).searchParams.get('since');
      return new Response(JSON.stringify(since === '0' ? page([job()], 0, true) : page([], 1)));
    });
    const poller = new JobPoller(ledger, () => [{ node: 'alpha', url: 'http://127.0.0.1:8470' }], request as typeof fetch);
    await Promise.all([poller.poll(), poller.poll()]); expect(request).toHaveBeenCalledTimes(2); expect(ledger.cursor('alpha')).toBe('1');
    fail = true; await poller.poll(); expect(ledger.get('alpha:1')?.job.state).toBe('node-lost');
    fail = false; await poller.poll(); expect(ledger.get('alpha:1')?.job.state).toBe('running');
    poller.close(); await poller.poll(); expect(request).toHaveBeenCalledTimes(4);
  });
  it('does not advance the cursor for malformed replies or redirects', async () => {
    const { ledger } = fixture();
    for (const response of [new Response('invalid'), new Response('{}'), new Response('', { status: 302 })]) {
      const poller = new JobPoller(ledger, () => [{ node: 'alpha', url: 'http://localhost' }], (async () => response) as typeof fetch);
      await poller.poll(); expect(ledger.cursor('alpha')).toBe('0'); expect(ledger.nodes()[0]!.unreachableSince).not.toBeNull(); poller.close();
    }
  });
});

describe('stamp inference and summary filling', () => {
  it('reads Linux and macOS process metadata and tolerates malformed or denied reads', async () => {
    const probe = { text: vi.fn(async () => '12 (worker (pool)) S 3 0 0'), run: vi.fn(async () => ' 3 /usr/bin/hermes') };
    expect(await readProcess(12, 'linux', probe)).toEqual({ pid: 12, parentPid: 3, name: 'worker (pool)' });
    expect(probe.text).toHaveBeenCalledWith('/proc/12/stat');
    expect(await readProcess(12, 'darwin', probe)).toEqual({ pid: 12, parentPid: 3, name: '/usr/bin/hermes' });
    expect(probe.run).toHaveBeenCalledWith('ps', ['-p', '12', '-o', 'ppid=', '-o', 'comm=']);
    probe.text.mockResolvedValue('invalid'); probe.run.mockResolvedValue('invalid');
    expect(await readProcess(12, 'linux', probe)).toBeNull(); expect(await readProcess(12, 'darwin', probe)).toBeNull();
    probe.text.mockRejectedValue(new Error('denied')); expect(await readProcess(12, 'linux', probe)).toBeNull();
  });
  it('passes the stamp to Cogitator and never waits for a summary before accepting a job', async () => {
    const env = makeEnv({ maxConcurrent: 0 }); cleanup.push(() => env.dispose());
    vi.useFakeTimers();
    const summarize = vi.fn(() => new Promise<string>(() => {}));
    const name = vi.fn(async () => '');
    const sup = new Supervisor({
      store: env.store, config: env.config, dir: env.dir, home: env.home, adapters: enabledAdapters(['exec']),
      routes: () => ROUTES, policy: () => JSON.parse(readFileSync(join(env.home, 'policy.json'), 'utf8')) as PolicyFile,
      usage: () => null, summarizer: { summarize, name }, scopes: () => false,
    });
    const stamp = { sessionId: 'session', summary: 'Read notes', name: 'Review notes', origin: 'cli' as const };
    const req = { ...request({ text: 'private' }, env.root), stamp };
    expect(stampFromHeaders(cogitatorHeaders(req))).toEqual(stamp);
    const result = sup.submit({ ...req, route: 'raw', stamp: { sessionId: 'session' } });
    expect(result).toHaveProperty('id');
    expect(summarize).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(750);
    expect(summarize).toHaveBeenCalledTimes(1);
    expect(env.store.get((result as { id: string }).id)?.ledger?.summarySource).toBe('none');
  });

  it('patches a late name, preserves a caller name, and leaves failed requests unnamed', async () => {
    const env = makeEnv({ maxConcurrent: 0 }); cleanup.push(() => env.dispose());
    vi.useFakeTimers();
    const name = vi.fn(async () => {
      await new Promise(resolve => setTimeout(resolve, 1000));
      return '"Check release notes."';
    });
    const sup = new Supervisor({
      store: env.store, config: env.config, dir: env.dir, home: env.home, adapters: enabledAdapters(['exec']),
      routes: () => ROUTES, policy: () => JSON.parse(readFileSync(join(env.home, 'policy.json'), 'utf8')) as PolicyFile,
      usage: () => null, summarizer: { summarize: async () => '', name }, scopes: () => false,
    });
    const req = { ...request({ text: 'private' }, env.root), route: 'raw', stamp: { summary: 'Read notes' } };
    const late = sup.submit(req), caller = sup.submit({ ...req, stamp: { ...req.stamp, name: 'Review notes' } });
    if ('rejected' in late || 'rejected' in caller) throw new Error('Job submission failed.');
    const cursor = env.store.ledger.globalCursor();
    expect(env.store.get(late.id)?.ledger).toMatchObject({ name: '', nameSource: 'none' });
    expect(env.store.get(caller.id)?.ledger).toMatchObject({ name: 'Review notes', nameSource: 'caller' });
    await vi.advanceTimersByTimeAsync(750);
    expect(env.store.get(late.id)?.ledger?.name).toBe('');
    await vi.advanceTimersByTimeAsync(250);
    expect(name).toHaveBeenCalledTimes(1);
    expect(env.store.get(late.id)?.ledger).toMatchObject({ summary: 'Read notes', name: 'Check release notes', nameSource: 'local-model' });
    expect(env.store.ledger.changes(cursor).changes).toMatchObject([{ job: { localId: late.id, name: 'Check release notes' } }]);
    expect(env.store.ledger.list().cards?.jobs).toContainEqual(expect.objectContaining({ name: 'Check release notes' }));
    name.mockRejectedValueOnce(new Error('Unavailable'));
    const failed = sup.submit(req);
    if ('rejected' in failed) throw new Error('Job submission failed.');
    await vi.advanceTimersByTimeAsync(0);
    expect(env.store.get(failed.id)?.ledger).toMatchObject({ name: '', nameSource: 'none' });
    expect(name).toHaveBeenCalledTimes(2);
  });
  it.skipIf(process.platform !== 'win32')('reads the Windows named-pipe peer pid through the native job host', async () => {
    const pipe = `\\\\.\\pipe\\augur-peer-${process.pid}-${Date.now()}`;
    let accepted: net.Socket | undefined;
    const server = net.createServer(sock => { accepted = sock; });
    await new Promise<void>(resolve => server.listen(pipe, resolve));
    const client = net.connect(pipe);
    await new Promise<void>(resolve => client.on('connect', resolve));
    try {
      while (!accepted) await new Promise(resolve => setTimeout(resolve, 1));
      expect(await readPipePeer(accepted)).toMatchObject({ pid: process.pid });
      expect(await readProcess(process.pid)).toMatchObject({ pid: process.pid, parentPid: process.ppid });
    } finally { client.destroy(); accepted?.destroy(); await new Promise<void>(resolve => server.close(() => resolve())); }
  });
  it('walks process names without reading command lines or environment values', async () => {
    const read = vi.fn(async (pid: number) => pid === 2 ? { pid, parentPid: 1, name: 'node' } : { pid, parentPid: 0, name: 'claude.exe' });
    expect(await inferStamp({}, { pid: 2 }, read)).toMatchObject({ stamp: { pid: 2, parentPid: 1, origin: 'claude-code' }, attribution: { session: 'unknown', origin: 'inferred', process: 'inferred', host: 'inferred' } });
    const stamped = await inferStamp({ sessionId: 's', origin: 'hermes', pid: 9, host: 'remote' }, { pid: 2 }, read);
    expect(stamped.attribution).toEqual({ session: 'stamped', origin: 'stamped', process: 'stamped', host: 'stamped' });
    expect(stamped.stamp.pid).toBe(9);
  });
  it('degrades to unknown on denied or vanished processes and infers remote peers', async () => {
    const unknown = await inferStamp({}, { pid: 2 }, async () => { throw new Error('denied'); });
    expect(Object.values(unknown.attribution)).toEqual(['unknown', 'unknown', 'unknown', 'unknown']);
    expect(await inferStamp({}, { address: '192.0.2.1', userAgent: 'Hermes' })).toMatchObject({ stamp: { origin: 'hermes', host: '192.0.2.1' }, attribution: { origin: 'inferred', host: 'inferred' } });
    expect(pipePeer({ _handle: { getPeerPid: () => { throw new Error(); } } })).toEqual({});
    expect(await readProcess(-1)).toBeNull(); expect(await readProcess(1, 'unsupported' as NodeJS.Platform)).toBeNull();
  });
  it('bounds a hung summarizer and does not overwrite a caller summary or compacted row', async () => {
    vi.useFakeTimers(); let current = meta(); const patch = vi.fn((m: LedgerMetadata) => { current = m; });
    const hung = fillJobSummary('PRIVATE_PROMPT', { summarize: () => new Promise(() => {}) }, () => current, patch, 25);
    await vi.advanceTimersByTimeAsync(25); await hung; expect(patch).not.toHaveBeenCalled();
    await fillJobSummary('private', { summarize: async () => '  Read\nnotes  ' }, () => current, patch);
    expect(current).toMatchObject({ summary: 'Read notes', summarySource: 'local-model' });
    const summarize = vi.fn(async () => 'other'); await fillJobSummary('private', { summarize }, () => current, patch); expect(summarize).not.toHaveBeenCalled();
    current = { ...meta(), compacted: true }; await fillJobSummary('private', { summarize }, () => current, patch); expect(patch).toHaveBeenCalledTimes(1);
    await fillJobSummary('private', { summarize: async () => { throw new Error(); } }, () => meta(), patch); expect(patch).toHaveBeenCalledTimes(1);
  });
  it('uses a loopback summarize role, refuses redirects, and prevents role forwarding', async () => {
    const request = vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content: 'Read notes' } }] })));
    const summarizer = new LocalJobSummarizer('http://127.0.0.1:8470', request as typeof fetch);
    expect(await summarizer.summarize('private', new AbortController().signal)).toBe('Read notes');
    expect(request.mock.calls[0]).toBeDefined();
    const options = (request.mock.calls as unknown as Array<[string, RequestInit]>)[0]![1];
    expect(options).toMatchObject({ redirect: 'error', headers: { 'X-Cogitator-Via': 'augur-summary' } });
    expect(JSON.parse(options.body as string).model).toBe('summarize');
    expect(() => new LocalJobSummarizer('http://remote')).toThrow(/loopback/);
  });

  it('requests a local title with a separate timeout and leaves compacted rows alone', async () => {
    const request = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response(JSON.stringify({ choices: [{ message: { content: '"Review\nnotes."' } }] })));
    const summarizer = new LocalJobSummarizer('http://[::1]:8470', request);
    expect(await summarizer.name('private', new AbortController().signal)).toBe('Review notes');
    const [url, options] = request.mock.calls[0]!;
    expect(url).toBe('http://[::1]:8470/v1/chat/completions');
    expect(options).toMatchObject({ redirect: 'error', headers: { 'X-Cogitator-Via': 'augur-summary', 'X-Augur-Name': 'Write%20job%20metadata' } });
    expect(JSON.parse(options!.body as string)).toMatchObject({ model: 'summarize', messages: [{ role: 'system', content: expect.stringMatching(/plain ASCII title of at most 10 words.*verb phrase.*Omit names, quotations, credentials, and task data/) }, { role: 'user', content: 'private' }] });
    expect(() => new LocalJobSummarizer('http://remote', request)).toThrow(/loopback/);
    vi.useFakeTimers();
    request.mockImplementationOnce(() => new Promise(() => {}));
    const patch = vi.fn();
    const pending = fillJobName('private', summarizer, meta, patch);
    await vi.advanceTimersByTimeAsync(14_999);
    const signal = request.mock.calls[1]?.[1]?.signal;
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1); await pending;
    expect(signal?.aborted).toBe(true);
    await fillJobName('private', summarizer, () => ({ ...meta(), compacted: true }), patch);
    expect(patch).not.toHaveBeenCalled();
  });
});
