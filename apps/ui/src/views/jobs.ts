import { LEDGER_KINDS, LEDGER_STATES, ORIGIN_KINDS, ledgerJobRow, ledgerTerminal, type JobsLiveRow } from '@augur/dispatch-protocol';
import { JOBS_CARD_TEXT, LEDGER_STATE_LABELS, LEDGER_TEXT as T, jobCard, jobsCards, ledgerJobsSnapshot, ledgerFacts, ledgerTime, type JobCard, type LedgerModel } from '@augur/view-model';
import { ICON, esc } from '../util';

export interface JobsModel {
  ledger: LedgerModel;
  service: { running: boolean; pid: number | null } | null;
  serviceNote: string;
  busy: boolean;
  rowFocus?: string;
  cancelConfirm?: string;
  cancelPending?: ReadonlySet<string>;
  inspectorNote?: string;
}

/** Jobs and Routes are two pages of the same area, so both carry this switch. */
const TAB_LABELS = { jobs: 'Jobs', routes: 'Routes', balance: 'Balance', service: 'Service' } as const;
export function dispatchTabs(active: keyof typeof TAB_LABELS): string {
  return `<div class="seg dtabs" role="tablist" aria-label="Dispatch">${(Object.keys(TAB_LABELS) as Array<keyof typeof TAB_LABELS>).map((v) =>
    `<button role="tab" aria-selected="${v === active}" class="${v === active ? 'on' : ''}" data-action="dispatch-tab" data-value="${v}">${TAB_LABELS[v]}</button>`).join('')}</div>`;
}

const link = (id: string, relation: string) => `<button id="job-${relation}-${esc(id)}" class="btn small ledger-link" data-job="${esc(id)}">${esc(id)}</button>`;
const cardLine = (card: JobCard, kind: JobCard['lines'][number]['kind']) => card.lines.find(line => line.kind === kind)?.text ?? '';
const rowId = (id: string) => `job-row-${id}`;

function stateOf(card: JobCard, pending: boolean) {
  const state = pending ? 'cancel_requested' : card.stalled ? 'stalled' : card.state;
  const label = state === 'needs_approval' ? 'Needs approval' : state === 'cancel_requested' ? 'Cancel requested'
    : Object.hasOwn(LEDGER_STATE_LABELS, state) ? LEDGER_STATE_LABELS[state as keyof typeof LEDGER_STATE_LABELS]
      : state.charAt(0).toUpperCase() + state.slice(1).replace(/[_-]/g, ' ');
  const tone = pending ? 'warn' : card.tone;
  const icon = tone === 'bad' ? ICON.crit : tone === 'warn' ? ICON.warn : tone === 'ok' ? ICON.jobs
    : state === 'running' ? ICON.refresh : ICON.info;
  return { label, tone, icon };
}

function chip(state: ReturnType<typeof stateOf>, id = ''): string {
  return `<span ${id ? `id="${esc(id)}" ` : ''}class="ledger-chip tone-${state.tone}"><span aria-hidden="true">${state.icon}</span>${esc(state.label)}</span>`;
}

function filters(m: LedgerModel): string {
  const input = (key: string, label: string, value = '', type = 'text') => `<label>${label}<input id="ledger-${key}" data-ledger-filter="${key}" type="${type}" value="${esc(value)}"></label>`;
  const select = (key: 'state' | 'kind' | 'origin', label: string, options: readonly string[]) => `<label>${label}<select id="ledger-${key}" data-ledger-filter="${key}"><option value="">All</option>${options.map(value => `<option value="${value}" ${m.filters[key]?.includes(value as never) ? 'selected' : ''}>${key === 'state' ? LEDGER_STATE_LABELS[value as keyof typeof LEDGER_STATE_LABELS] : value}</option>`).join('')}</select></label>`;
  const date = (at: number | undefined) => at === undefined ? '' : new Date(at - new Date(at).getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  const advanced = [m.filters.kind, m.filters.node, m.filters.origin, m.filters.route, m.filters.session, m.filters.from, m.filters.to].filter(value => value !== undefined).length;
  return `<div class="ledger-primary-filters">${input('text', T.text, m.filters.text, 'search')}${select('state', T.state, LEDGER_STATES)}</div>
    <details id="jobs-filters" class="ledger-filter-menu"><summary id="jobs-filter-toggle">Filters${advanced ? ` (${advanced})` : ''}</summary><div class="ledger-filters">${select('kind', T.kind, LEDGER_KINDS)}${input('node', T.node, m.filters.node)}${select('origin', T.origin, ORIGIN_KINDS)}${input('route', T.route, m.filters.route)}${input('session', T.sessionId, m.scope === 'session' ? m.session : m.filters.session)}${input('from', T.from, date(m.filters.from), 'datetime-local')}${input('to', T.to, date(m.filters.to), 'datetime-local')}<button id="jobs-clear" class="btn small" data-action="jobs-clear">Clear all</button></div></details>`;
}

function detail(m: JobsModel, source: JobsLiveRow | undefined, now: number): string {
  const ledger = m.ledger, d = ledger.detail;
  const back = `<button id="job-detail-back" class="btn small" data-action="job-close"><span aria-hidden="true">${ICON.back}</span>Back to jobs</button>`;
  if (!d) return `<div class="ledger-inspector-head">${back}</div><h2 id="job-detail-title" tabindex="-1">${esc(source?.name || 'Job details')}</h2><p role="${ledger.detailError ? 'alert' : 'status'}">${esc(ledger.detailError || T.loading)}</p>`;
  const job = d.job;
  const closed = ledgerTerminal(job.state);
  const card = jobCard(source ?? ledgerJobRow(job), now, closed, ledger.session);
  const pending = !closed && (m.cancelPending?.has(job.id) || card.state === 'cancel_requested');
  const fields = new Map(ledgerFacts(job, now));
  const facts = (labels: string[], extra: Array<[string, string]> = []) => `<dl class="ledger-facts">${[...labels.map(label => {
    const value = fields.get(label) ?? '-'; fields.delete(label); return [label, value];
  }), ...extra].map(([label, value]) => `<div><dt>${esc(label)}</dt><dd${label === 'Running time' ? ` data-ledger-elapsed="${esc(job.id)}"` : ''}>${esc(value)}</dd></div>`).join('')}</dl>`;
  const sections = [
    ['Timeline', facts(['Created', 'Started', 'Ended', 'Running time', 'Duration', 'Last activity', 'Updated'])],
    ['Usage', facts(['Input tokens', 'Output tokens', 'Cost (USD)'], Object.entries(job.usage ?? {}).filter(([key]) => !['inputTokens', 'outputTokens', 'costUsd'].includes(key)).map(([key, value]) => [key, String(value)]))],
    ['Execution', facts(['Route', 'Model', 'Node', 'Kind', 'Activity'], [['Job', cardLine(card, 'job')]])],
    ['Origin', `<p>${esc(cardLine(card, 'origin'))}</p>${facts(['Session', 'Session id', 'Session attribution', 'Origin', 'Origin kind', 'Origin attribution', 'Host', 'Host attribution', 'Process', 'Parent process', 'Process attribution'])}`],
    ['Activity and result', `<p class="ledger-output">${esc(cardLine(card, closed ? 'result' : 'activity'))}</p>${facts(['Summary', 'Summary source', 'Live activity', 'Exit reason'])}`],
    ['Metadata', facts([...fields.keys()])],
  ];
  const cancel = job.kind === 'augur-job' && !closed && !pending;
  const confirming = cancel && m.cancelConfirm === job.id;
  return `<div class="ledger-inspector-head">${back}${chip(stateOf(card, !!pending))}${job.compacted ? `<span class="jchip">${T.compacted}</span>` : ''}</div>
    <h2 id="job-detail-title" tabindex="-1">${esc(job.name || job.summary || job.id)}</h2><p class="ledger-job-id">${esc(job.id)}</p>
    <div class="actions"><button id="job-copy" class="btn small" data-action="job-copy">Copy job ID</button>${cancel ? `<button id="job-cancel" class="btn small" data-action="${confirming ? 'job-cancel' : 'job-ask-cancel'}" ${m.busy ? 'disabled' : ''}>${confirming ? 'Confirm cancel' : 'Cancel job'}</button>${confirming ? '<button id="job-keep" class="btn small" data-action="job-keep">Keep running</button>' : ''}` : ''}</div>
    ${m.inspectorNote ? `<p role="status">${esc(m.inspectorNote)}</p>` : ''}${ledger.detailError ? `<p role="alert">${esc(ledger.detailError)}</p>` : ''}
    ${sections.map(([title, content]) => `<section><h3>${title}</h3>${content}</section>`).join('')}
    <section><h3>Parent</h3>${job.parentId ? link(job.parentId, 'parent') : '<p>None</p>'}<h3>Children</h3>${d.children.length ? d.children.map(child => link(child.id, 'child')).join('') : '<p>None</p>'}<h3>Retries</h3>${d.retries.length ? d.retries.map(retry => link(retry.id, 'retry')).join('') : '<p>None</p>'}</section>`;
}

function row(card: JobCard, source: JobsLiveRow, m: JobsModel, focus: string | undefined): string {
  const id = esc(card.id), key = esc(rowId(card.id)), selected = m.ledger.selected === card.id;
  const state = stateOf(card, !card.closed && (m.cancelPending?.has(card.id) ?? false));
  const name = card.lines[0]!;
  const usage = source.usage, total = usage ? usage.inputTokens + usage.outputTokens : 0;
  const note = card.closed || card.tone === 'bad' ? cardLine(card, 'result') || source.reason || source.summary : source.summary;
  return `<button id="${key}" class="ledger-row ledger-grid" data-job="${id}" tabindex="${focus === card.id ? '0' : '-1'}" aria-pressed="${selected}" aria-labelledby="${key}-name ${key}-state ${key}-age">
    <span class="ledger-job"><span class="ledger-name${name.muted ? ' jsub' : ''}"><b>NAME:</b> <span id="${key}-name">${esc(name.text)}</span></span><span class="ledger-origin"><b>ORIGIN:</b> ${esc(cardLine(card, 'origin'))}</span>${note ? `<span>${esc(note)}</span>` : ''}<span class="ledger-route">${esc(source.route)}${source.activityLine ? ` | ${esc(source.activityLine)}` : ''}</span></span>
    <span class="ledger-state">${chip(state, rowId(card.id) + '-state')}</span>
    <span class="ledger-times"><span id="${key}-age" data-job-age="${id}">${esc(card.age)}</span><strong data-job-timing="${id}">${esc(card.duration)}</strong></span>
    <span class="ledger-usage">${usage ? `<span>${esc(cardLine(card, 'usage'))}</span><span class="ledger-usage-bar" aria-hidden="true"><span style="width:${total ? 100 * usage.inputTokens / total : 0}%"></span><span style="width:${total ? 100 * usage.outputTokens / total : 0}%"></span></span>` : 'Unreported'}</span>
    <span class="ledger-size">${usage ? `${total.toLocaleString()} tokens` : '-'}</span><span class="ledger-open" aria-hidden="true">Open</span></button>`;
}

export function renderJobs(m: JobsModel): string {
  const ledger = m.ledger;
  const now = Date.now(), snapshot = ledger.cards ?? ledgerJobsSnapshot(ledger.jobs ?? [], now);
  const cards = jobsCards(snapshot, { now, scope: ledger.scope, sessionId: ledger.session, expanded: ledger.closedExpanded });
  const sources = new Map([...snapshot.jobs, ...snapshot.recent].map(job => [job.id, job]));
  const needsAttention = (card: JobCard) => card.tone === 'bad' || card.stalled || card.state === 'needs_approval';
  const attention = [...cards.live, ...cards.recent].filter(needsAttention);
  const running = cards.live.filter(card => !needsAttention(card));
  const closed = cards.recent.filter(card => !needsAttention(card));
  const visible = [...attention, ...running, ...(cards.expanded ? closed : [])];
  const focus = visible.find(card => card.id === m.rowFocus)?.id ?? visible.find(card => card.id === ledger.selected)?.id ?? visible[0]?.id;
  const rows = (group: JobCard[]) => group.map(card => row(card, sources.get(card.id)!, m, focus)).join('');
  const list = `<div class="ledger-list" id="jobs-list">
    <div class="ledger-columns ledger-grid"><span>Job</span><span>State</span><span>Age / duration</span><span>Usage</span><span>Size</span><span>Actions</span></div>
    ${attention.length ? `<section aria-labelledby="jobs-attention-title"><h2 id="jobs-attention-title" class="ledger-band attention-band">Needs attention (${attention.length})</h2>${rows(attention)}</section>` : ''}
    <section aria-labelledby="jobs-running-title"><h2 id="jobs-running-title" class="ledger-band">Running (${running.length})</h2>${running.length ? rows(running) : `<p class="ledger-empty">${cards.empty}</p>`}</section>
    <section aria-labelledby="jobs-closed-toggle"><h2 class="ledger-band"><button id="jobs-closed-toggle" class="ledger-disclosure" data-action="jobs-closed" aria-expanded="${cards.expanded}" aria-controls="jobs-closed">Closed (${closed.length})<span aria-hidden="true">${ICON.chevron}</span></button></h2>
    <div id="jobs-closed" ${cards.expanded ? '' : 'hidden'}>${closed.length ? rows(closed) : `<p class="ledger-empty">${cards.noClosed}</p>`}</div></section></div>`;
  const countTime = ledger.countsUpdatedAt;
  const status = m.service?.running ? `Service running${m.service.pid ? ` (process ${m.service.pid})` : ''}.` : m.service === null ? 'Checking the service.' : 'Service stopped.';
  const selected = ledger.selected;
  return `<div class="rules-page jobs-page ledger-page${selected ? ' has-sel' : ''}"><header class="top"><button id="jobs-back" class="icon" data-action="back" aria-label="Back to usage">${ICON.back}</button><h1>Jobs</h1><span class="grow"></span><button id="jobs-refresh" class="icon" data-action="jobs-refresh" aria-label="Refresh jobs">${ICON.refresh}</button></header>
    ${dispatchTabs('jobs')}<div class="ledger-body"><section class="ledger-main" aria-label="Job list"><div class="ledger-service"><span>${esc(status)} ${esc(m.serviceNote)}</span>${m.service?.running === false ? '<button id="jobs-service-start" class="btn small" data-action="service-start">Start service</button>' : ''}</div>
    <div class="ledger-toolbar"><div class="seg" role="group" aria-label="${JOBS_CARD_TEXT.scope}">${(['session', 'all'] as const).map(scope => `<button id="jobs-scope-${scope}" class="${ledger.scope === scope ? 'on' : ''}" aria-pressed="${ledger.scope === scope}" data-action="jobs-scope" data-value="${scope}">${scope === 'session' ? JOBS_CARD_TEXT.scopeSession : JOBS_CARD_TEXT.scopeAll}</button>`).join('')}</div>${filters(ledger)}</div>
    <div class="ledger-counts" role="group" aria-label="Counts by state">${LEDGER_STATES.map(state => `<span>${LEDGER_STATE_LABELS[state]} <b>${countTime === null ? 'Unknown' : ledger.counts[state]}</b></span>`).join('')}${ledger.error && countTime !== null ? `<span>Counts last updated ${ledgerTime(countTime)}</span>` : ''}</div>
    ${ledger.nodes.length ? `<div class="ledger-nodes" role="group" aria-label="Node health">${ledger.nodes.map(node => `<span class="lchip ${node.unreachableSince === null ? '' : 'down'}"><i></i>${esc(node.node)}: ${node.unreachableSince === null ? T.reachable : T.unreachable}<span class="jsub">Last poll: ${(node.lastPollAt ?? node.lastSeenAt) === null ? T.never : ledgerTime(node.lastPollAt ?? node.lastSeenAt)}${node.unreachableSince === null ? '' : ` / Unreachable since: ${ledgerTime(node.unreachableSince)}`}</span>${node.gap ? `<span class="jsub">History gap since ${ledgerTime(node.gap.at)}</span>` : ''}</span>`).join('')}</div>` : ''}
    ${ledger.error ? `<div id="jobs-error" class="ledger-error"><p role="alert">${esc(ledger.error)}</p><button id="jobs-retry" class="btn small" data-action="jobs-refresh">Retry</button></div>` : ledger.loading && ledger.jobs !== null ? '<p class="help" role="status">Refreshing jobs.</p>' : ''}
    ${ledger.jobs === null ? ledger.error ? '' : `<p class="ledger-empty" role="status">${T.loading}</p>` : `${list}<div class="actions"><button id="jobs-first" class="btn small" data-action="jobs-first" ${ledger.page ? '' : 'disabled'}>${T.first}</button><button id="jobs-next" class="btn small" data-action="jobs-next" ${ledger.next ? '' : 'disabled'}>${T.next}</button></div>`}</section>
    ${selected ? `<aside id="job-inspector" class="ledger-inspector" aria-labelledby="job-detail-title">${detail(m, sources.get(selected), now)}</aside>` : ''}</div></div>`;
}
