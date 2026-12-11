import type { LedgerJob } from '@augur/dispatch-protocol';
import { JOBS_CARD_TEXT, LedgerModel, ledgerJobsSnapshot } from '@augur/view-model';
import { describe, expect, it } from 'vitest';
import { renderJobs, type JobsModel } from '../src/views/jobs';
import { jobAlertControls } from '../src/views/settings';

const job = (over: Partial<LedgerJob> = {}): LedgerJob => ({ id: 'node:1', node: 'node', localId: '1', kind: 'llm-request', state: 'running', stamp: { sessionId: 's', sessionTitle: 'Notes', origin: 'cli', pid: 12 }, attribution: { session: 'stamped', origin: 'inferred', process: 'stamped', host: 'unknown' }, summary: 'Read notes', summarySource: 'caller', route: 'local', model: null, activity: 'research', createdAt: 1000, startedAt: 2000, endedAt: null, durationMs: null, updatedAt: 2000, lastActivityAt: 2000, parentId: null, retryOf: null, retriedAs: null, usage: null, exitReason: null, compacted: false, ...over });
const model = (jobs: LedgerJob[] | null = []): JobsModel => { const ledger = new LedgerModel('s'); ledger.jobs = jobs; ledger.countsUpdatedAt = jobs === null ? null : 1000; return { ledger, service: { running: true, pid: 4242 }, serviceNote: '', busy: false }; };

describe('the ledger Jobs page', () => {
  it('offers service start when stopped and displays errors independently of the cached list', () => {
    const m = model([job()]); m.service = { running: false, pid: null }; m.ledger.error = 'The node is offline.';
    const html = renderJobs(m); expect(html).toContain('data-action="service-start"'); expect(html).toContain('The node is offline.'); expect(html).toContain('Read notes');
  });

  it('renders the default session scope, filters, zero counts, and node health', () => {
    const m = model([job({ state: 'stalled' })]); m.ledger.counts.stalled = 1;
    m.ledger.nodes = [{ node: 'alpha', cursor: '1', lastSeenAt: 1000, unreachableSince: 2000, gap: { at: 3000, from: '0', to: '1', retentionDays: 7 } }];
    const html = renderJobs(m);
    expect(html).toContain('aria-pressed="true" data-action="jobs-scope" data-value="session"');
    for (const filter of ['state', 'kind', 'node', 'origin', 'route', 'session', 'from', 'to', 'text']) expect(html).toContain('data-ledger-filter="' + filter + '"');
    expect(html).toContain('Stalled <b>1</b>'); expect(html).toContain('Failed <b>0</b>'); expect(html).toContain('Unreachable since:'); expect(html).toContain('Last poll:');
    expect(html).toContain('History gap since ' + new Date(3000).toLocaleString());
    m.ledger.nodes[0]!.gap = null;
    expect(renderJobs(m)).not.toContain('History gap since');
  });

  it('renders loading, empty, missing detail, and paging states', () => {
    expect(renderJobs(model(null))).toContain('Loading jobs.'); expect(renderJobs(model())).toContain(JOBS_CARD_TEXT.emptyScope);
    const m = model([job()]); m.ledger.next = 'next'; m.ledger.page = 'page'; m.ledger.selected = 'missing'; m.ledger.detailError = 'This job is no longer available.';
    const html = renderJobs(m); expect(html).toContain('data-action="jobs-next" >'); expect(html).toContain('data-action="jobs-first" >'); expect(html).toContain('This job is no longer available.');
  });

  it('shows unknown counts and Retry for a first failure, and dates cached counts', () => {
    const m = model(null); m.ledger.error = 'The node is offline.';
    let html = renderJobs(m);
    expect(html).toContain('Failed <b>Unknown</b>'); expect(html).toContain('>Retry</button>'); expect(html).not.toContain('Loading jobs.');
    m.ledger.jobs = [job()]; m.ledger.countsUpdatedAt = 1000; html = renderJobs(m);
    expect(html).toContain('Counts last updated ' + new Date(1000).toLocaleString()); expect(html).toContain('Read notes');
  });

  it('shows metadata, live activity, attribution, usage, and chain links without reading result or log fields', () => {
    const j = Object.assign(job({ name: 'Review <files>', nameSource: 'caller', activityLine: 'Reading <files>', state: 'stalled', compacted: true, parentId: 'node:parent', usage: { inputTokens: 2, outputTokens: 3, costUsd: 0.1, source: 'reported', cachedReadTokens: 1 } }), { prompt: 'PRIVATE_PROMPT', answer: 'PRIVATE_ANSWER', stdout: 'PRIVATE_LOG' });
    const m = model([j]); m.ledger.selected = j.id; m.ledger.detail = { job: j, parent: job({ id: 'node:parent' }), children: [job({ id: 'node:child' })], retries: [job({ id: 'node:retry' })] };
    const html = renderJobs(m);
    expect(html).toContain('<h2 id="job-detail-title" tabindex="-1">Review &lt;files&gt;</h2>');
    for (const text of ['Timeline', 'Activity and result', 'Reading &lt;files&gt;', 'Stalled', 'Compacted', 'Session attribution', 'Process attribution', 'Input tokens', 'Cost (USD)', 'cachedReadTokens', 'data-job="node:child"', 'data-job="node:retry"', 'data-ledger-elapsed="node:1"', 'Copy job ID', 'role="tablist"']) expect(html).toContain(text);
    expect(html).not.toContain('PRIVATE_'); expect(html).not.toContain('job-cancel');
  });

  it('uses local execution ids for cancellation and removes it for terminal or remote work', () => {
    const m = model(), local = job({ id: 'augur:abc', localId: 'abc', kind: 'augur-job' });
    m.ledger.selected = local.id; m.ledger.detail = { job: local, parent: null, children: [], retries: [] };
    expect(renderJobs(m)).toContain('data-action="job-ask-cancel"');
    m.cancelConfirm = local.id;
    expect(renderJobs(m)).toContain('data-action="job-cancel"');
    m.cancelPending = new Set([local.id]);
    expect(renderJobs(m)).toContain('Cancel requested'); expect(renderJobs(m)).not.toContain('Confirm cancel');
    m.ledger.detail.job = { ...local, state: 'done', endedAt: 4000, durationMs: 2000 };
    expect(renderJobs(m)).not.toContain('job-cancel');
  });

  it('renders alert switches, thresholds, and a key reference field', () => {
    const html = jobAlertControls({ stalled: true, failed: false, overUsualTime: true, usualMultiple: 3, minSamples: 8, stallMinutes: 10, webhookUrl: '', webhookFormat: 'cresset', webhookKeyName: 'ledger-alerts.token' });
    for (const key of ['stalled', 'failed', 'overUsualTime', 'usualMultiple', 'minSamples', 'webhookUrl', 'webhookFormat', 'webhookKeyName']) expect(html).toContain('data-job-alert="ledgerAlerts.' + key + '"');
    expect(html).toContain('data-job-alert="stallMinutes"'); expect(html).toContain('ledger-alerts.token');
    expect(html).toContain('>Augur job alert</option>'); expect(html).toContain('<option value="event" selected>Event payload</option>');
    expect(html).toContain('An event webhook takes priority over desktop notifications.');
    expect(html).not.toMatch(/cresset/i);
  });

  it.each(['', 'Review files'])('starts running and closed rows with the name "%s"', name => {
    const m = model([job({ activityLine: 'Reading <files>', usage: { inputTokens: 2, outputTokens: 3, source: 'reported' } })]);
    m.ledger.setScope('all'); m.ledger.jobs = [job()];
    const nameFields = { name, nameSource: name ? 'caller' as const : 'none' as const };
    m.ledger.cards = ledgerJobsSnapshot([job({ ...nameFields, activityLine: 'Reading <files>', usage: { inputTokens: 2, outputTokens: 3, source: 'reported' } }), job({ ...nameFields, id: 'done', state: 'done', endedAt: 4000 })], Date.now());
    const html = renderJobs(m);
    for (const id of ['node:1', 'done']) {
      expect(html).toContain(`<span class="ledger-job"><span class="ledger-name${name ? '' : ' jsub'}"><b>NAME:</b> <span id="job-row-${id}-name">${name || JOBS_CARD_TEXT.notNamed}</span></span><span class="ledger-origin"><b>ORIGIN:</b>`);
      expect(html).toContain(`aria-labelledby="job-row-${id}-name job-row-${id}-state job-row-${id}-age"`);
    }
    expect(html).toContain('Notes'); expect(html).toContain('Reading &lt;files&gt;');
    expect(html).toContain('All sessions'); expect(html).toContain('data-ledger-filter="origin"');
    expect(html).toContain('aria-expanded="false"'); expect(html).toContain('id="jobs-closed" hidden');
    expect(html).toContain('Closed (1)'); expect(html).toContain('5 tokens');
    m.ledger.closedExpanded = true;
    expect(renderJobs(m)).toContain('aria-expanded="true"');
    expect(renderJobs(m)).not.toContain('id="jobs-closed" hidden');
    m.ledger.cards.updatedAt = Date.now() - 60001;
    expect(renderJobs(m)).toContain(JOBS_CARD_TEXT.empty);
    expect(renderJobs(m)).not.toContain('Reading &lt;files&gt;');
    expect(renderJobs(m)).toContain('data-job="done"');
  });

  it('puts failed jobs and decisions in the first band even when Closed is folded', () => {
    const m = model([job()]);
    m.ledger.cards = ledgerJobsSnapshot([job(), job({ id: 'failed', state: 'failed', failureReason: 'Permission denied', endedAt: 4000 }), job({ id: 'done', state: 'done', endedAt: 4000 })], Date.now());
    m.ledger.cards.jobs = [...m.ledger.cards.jobs, { ...m.ledger.cards.jobs[0]!, id: 'approval', state: 'needs_approval' }];
    const html = renderJobs(m);
    expect(html).toMatch(/Needs attention \(2\)[\s\S]*Running \(1\)[\s\S]*Closed \(1\)/);
    expect(html).toMatch(/Needs approval[\s\S]*Permission denied[\s\S]*id="jobs-closed" hidden/);
    expect(html).toContain('class="ledger-columns ledger-grid"');
    expect(html).toContain('class="ledger-row ledger-grid"');
  });
});
