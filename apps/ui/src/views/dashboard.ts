import type { AwaitingItem } from '@augur/view-model';
import { credentialFailure, providerSessionIssues, type AppConfig, type Meter, type ProviderPlugin, type ProviderSnapshot, type Snapshot } from '@augur/core';
import type { UpdateState } from '../app';
import { series, type HistoryRow } from '../core';
import { BACKLOG_TEXT, COMPUTER_TEXT, HIGGSFIELD_TEXT, USAGE_TEXT, errorText, higgsfieldOffers, localCard, paceInfo, statusLabel, tightest as tightestMeter, openaiDays, usageRows, windowed } from '@augur/view-model';
import { ICON, ago, esc, money, sevOf, span, when } from '../util';
import { chart, dailySpendStrip } from './chart';
import { localCardBody } from './local';
import { pendingCount } from './rules';
import { renderProviderLogin, type SettingsModel } from './settings';
import { renderShare, type ShareView } from './share';

export interface DashboardModel {
  config: AppConfig;
  snapshot: Snapshot | null;
  history: HistoryRow[];
  plugins: Map<string, ProviderPlugin>;
  busy: boolean;
  twoColumns: boolean;
  expanded: string | null;
  dark: boolean;
  shellKind: 'desktop' | 'pwa';
  /** Phone only: whether a refresh is waiting on the paired desktop, or waited and got nothing. */
  desktopWait?: 'waiting' | 'timeout' | null;
  /** Set only by the desktop shell; the phone app never checks for updates. */
  update?: UpdateState;
  canWebSignIn?: boolean;
  paired?: boolean;
  attentionOnly?: boolean;
  signIn?: SettingsModel['signIn'];
  webSessionNotice?: string | null;
  share?: ShareView;
  heldCount?: number;
  gates?: Array<{ provider: string; state: 'open' | 'closed'; gap: number | null; window?: string | null; close: number; labels: string[] }>;
  /** Premium tasks an agent added that wait for the owner's approval. */
  awaiting?: AwaitingItem[];
  /** Why the last approval failed, shown under the waiting items. */
  awaitingNote?: string;
}

export function colorOf(model: DashboardModel, pid: string): string {
  const custom = (model.config.providers.find((p) => p.id === pid)?.settings?.color as string | undefined) || '';
  if (custom) return custom;
  const c = model.plugins.get(pid)?.color;
  return c ? (model.dark ? c.dark : c.light) : 'var(--muted)';
}

export function tightest(model: DashboardModel): { p: ProviderSnapshot; m: Meter } | null {
  return tightestMeter(model.config, model.snapshot);
}

function resetText(iso: string | null | undefined, now = Date.now()): string {
  const ms = Date.parse(iso ?? '') - now;
  if (!Number.isFinite(ms)) return '';
  if (ms <= 0) return 'Resetting now';
  return ms < 86400e3 ? `Resets in ${span(ms).replace(/(\d)([hm])/g, '$1 $2')}` : `Resets ${when(iso!, ms)}`;
}

function readAge(p: ProviderSnapshot): string {
  return p.fetchedAt ? `Last good reading ${ago(p.fetchedAt)}` : 'No previous reading';
}

type Credential = { id: string; label: string; kind: 'key' | 'web' | 'login' | 'cli' | 'desktop'; value: string; action: string; detail?: string };

function credentials(model: DashboardModel, p: ProviderSnapshot): Credential[] {
  const plugin = model.plugins.get(p.id);
  const web = plugin?.fields.find(f => f.kind === 'signin');
  const issue = p.credentialIssue ?? (plugin && p.error ? credentialFailure(plugin, p.error) : undefined);
  const sessions = providerSessionIssues(issue === p.credentialIssue ? p : { ...p, credentialIssue: issue });
  const out: Credential[] = [];
  if (sessions.includes('cli')) {
    const tool = p.id === 'claude' ? 'Claude Code' : 'Codex CLI';
    const detail = p.id === 'claude' ? 'claude auth login' : 'codex login';
    out.push({ id: 'cli', label: `${tool} sign-in required`, kind: model.shellKind === 'desktop' ? 'cli' : 'desktop', value: p.id, action: 'Sign in', detail });
  }
  if (sessions.includes('usage')) {
    const kind = model.signIn?.status[p.id] === 'own' ? 'login' : model.shellKind === 'desktop' ? 'cli' : 'desktop';
    out.push({ id: 'usage', label: 'Sign-in required', kind, value: p.id, action: 'Sign in', detail: readAge(p) });
  }
  if (sessions.includes('web') || sessions.includes('verification')) {
    const verification = sessions.includes('verification');
    out.push({ id: 'web', label: verification ? 'Browser verification required' : 'Web sign-in required',
      kind: web && model.canWebSignIn ? 'web' : 'desktop', value: web?.site ?? p.id, action: verification ? 'Open browser' : 'Sign in' });
  }
  const key = plugin?.fields.find(f => f.kind === 'secret');
  if (key && (issue === 'missing' || issue === 'rejected')) out.push({ id: 'key', label: issue === 'missing' ? 'Key missing' : 'Key rejected',
    kind: 'key', value: key.key, action: issue === 'missing' ? 'Add key' : 'Replace key', detail: readAge(p) });
  return out;
}

function credentialAction(p: ProviderSnapshot, c: Credential, place: 'card' | 'attention'): string {
  if (c.kind === 'desktop') return '<span class="chip caution">Sign in on desktop</span>';
  const id = place === 'card' ? `card-credential-${esc(p.id)}` : `attention-credential-${esc(p.id)}-${c.id}`;
  return `<button id="${id}" class="btn small caution" data-action="usage-credential" data-value="${esc(p.id)}" data-credential="${c.kind}" data-field-key="${esc(c.value)}" aria-label="${esc(p.name)}: ${esc(c.label)}">${c.action}</button>`;
}

export function ringOrder(meters: readonly Meter[]): { outer?: Meter; inner?: Meter } {
  const [outer, inner] = meters;
  // The chart center shows the first meter, so this code preserves the order of the two Claude API bars to match the outer ring.
  if (inner?.id !== 'monthly_budget' && outer?.windowSeconds != null && inner?.windowSeconds != null && inner.windowSeconds > outer.windowSeconds) return { outer: inner, inner: outer };
  return { outer, inner };
}

function ring(model: DashboardModel, pid: string, meters: Meter[], credentialFailed: boolean): string {
  if (!meters.length && !credentialFailed) return '';
  const { outer, inner } = ringOrder(meters);
  const arc = (m: Meter | undefined, r: number, width: number): string => {
    const pct = m?.usedPct;
    const track = `<circle cx="50" cy="50" r="${r}" stroke="var(--track)" stroke-width="${width}"/>`;
    if (credentialFailed) return track + `<circle cx="50" cy="50" r="${r}" stroke="var(--warn)" stroke-width="${width}" stroke-dasharray="2 5"/>`;
    if (pct == null) return track;
    const severity = sevOf(pct) || 'accent';
    const value = Math.min(100, Math.max(0, pct));
    const progress = value ? `<circle cx="50" cy="50" r="${r}" pathLength="100" stroke="var(--${severity})" stroke-width="${width}" stroke-linecap="round" stroke-dasharray="${value} 100" transform="rotate(-90 50 50)"/>` : '';
    const elapsed = m && windowed(m) ? paceInfo(m, model.history, pid).elapsedPct : null;
    if (elapsed == null) return track + progress;
    const angle = 3.6 * elapsed;
    return track + progress + `<line x1="50" x2="50" y1="${50 - r - 5}" y2="${50 - r + 5}" stroke="var(--ink)" stroke-width="1.5" transform="rotate(${angle} 50 50)"/>`;
  };
  const value = meters[0]?.usedPct;
  return `<div class="usage-ring" aria-hidden="true"><svg viewBox="0 0 100 100" fill="none">${arc(outer, 44, 7)}${inner ? arc(inner, 33, 5) : ''}</svg><span class="${credentialFailed ? 'caution' : ''}">${value == null ? (credentialFailed ? ICON.warn : '-') : `${Math.round(value)}<small>%</small>`}</span></div>`;
}

function meterHtml(model: DashboardModel, pid: string, m: Meter): string {
  const pct = m.usedPct;
  const sev = pct == null ? '' : sevOf(pct);
  const pc = paceInfo(m, model.history, pid);
  const key = `${pid}|${m.id}`;
  const open = model.expanded === key;
  const label = m.windowKind === 'session' && m.windowSeconds === 18000 && /^(?:Current session|Session|5h)$/i.test(m.label) ? 'Session (5 h)' : m.label;
  const reset = resetText(m.resetsAt);
  return `<div class="meter">
    <button class="usage-meter" id="meter-${esc(key)}" data-meter="${esc(key)}" aria-expanded="${open}">
      <span>${esc(label)}</span><b>${pct == null ? 'No reading' : Math.round(pct) + '%'}</b>${reset ? `<span class="meter-reset">${esc(reset)}</span>` : ''}
    </button>
    ${open ? `<div class="mfoot">${m.detail ? `<span>${esc(m.detail)}</span>` : ''}${pc.text ? `<span class="pace${pc.bad ? ' bad' : ''}">${esc(pc.text)}</span>` : ''}</div>${chart(model.history, pid, m)}` : ''}
    ${sev ? `<span class="sev ${sev}">${sev === 'crit' ? ICON.crit : ICON.warn}${sev === 'crit' ? 'Near limit' : 'High'}</span>` : ''}
  </div>`;
}

function statusBadge(p: ProviderSnapshot): string {
  const s = statusLabel(p);
  if (!s) return '';
  return `<span class="status ${esc(p.status!.indicator)}" title="${esc(s.description)}">${s.severe ? ICON.crit : ICON.warn}${s.label}</span>`;
}

/** Background facts (limits, rates, how a figure was made) sit behind a small mark instead of taking card space. */
function infoMark(lines: readonly string[]): string {
  const text = lines.join('\n');
  return `<span class="info" role="img" tabindex="0" title="${esc(text)}" aria-label="${esc(lines.join(' '))}">${ICON.info}</span>`;
}

function cardHtml(model: DashboardModel, pid: string): string {
  const p = model.snapshot?.providers[pid];
  const plugin = model.plugins.get(pid);
  const name = p?.name ?? plugin?.name ?? pid;
  const collapsed = model.config.layout.collapsed.includes(pid);
  const issue = p ? credentials(model, p)[0] : undefined;
  const rows = p ? usageRows(p, model.config.layout) : null;
  const meters = rows?.meters ?? [];
  const usage = p?.links?.usage ?? plugin?.links.usage;
  let body = '';
  const local = pid === 'cogitator' ? localCard(model.snapshot) : null;
  if (local) body += localCardBody(local);
  if (p && rows) {
    for (const m of meters.slice(2)) body += meterHtml(model, pid, m);
    const gate = model.gates?.find(x => x.provider === pid);
    if (gate) {
      const state = `${gate.state === 'open' ? 'Open' : 'Closed'}${gate.gap === null ? '' : `, ${Math.round(gate.gap)} points behind pace`}${gate.window ? `; ${esc(gate.window)}` : ''}`;
      const gated = `Gated: ${esc(gate.labels.join(', '))}`;
      body += `<div class="mfoot"><span class="grow">${gate.state === 'closed' && (gate.gap === null || gate.gap < gate.close) ? 'On pace' : 'Gate'}</span><span class="pace" title="${gated}">${state}</span></div>`;
    }
    const tiles = rows.money;
    if (tiles.length) {
      body += '<div class="money">' + tiles.map((x) => `<div class="tile"><div class="l">${esc(x.label)}</div>
        <div class="v">${esc(money(x.amount, x.currency))}${x.total != null ? `<small>of ${esc(money(x.total, x.currency))}</small>` : ''}</div>${x.detail ? `<div class="l">${esc(x.detail)}</div>` : ''}</div>`).join('') + '</div>';
    }
    const days = openaiDays(p);
    if (days.length) body += `<div class="mfoot">${dailySpendStrip(days)}</div>`;
    const offers = higgsfieldOffers(p);
    if (offers.length) body += `<details class="offer-list"><summary>${esc(HIGGSFIELD_TEXT.count(offers.length))}</summary><ul>${offers.map(offer => `<li>${esc(offer.name.replace(/\s+/g, ' '))} <span>${esc(offer.expires)}</span></li>`).join('')}</ul></details>`;
    const notes = rows.shown.map(esc).join(' &middot; ');
    if (rows.status && !local && !gate) body += `<div class="notes" role="status">${esc(rows.status)}</div>`;
    if (notes || rows.more.length) body += `<div class="notes">${notes}${rows.more.length ? `${notes ? ' ' : ''}${infoMark(rows.more)}` : ''}</div>`;
    if (p.error && !issue) body += `<div class="err">${ICON.warn}<span>${esc(errorText(p, ago))}</span></div>`;
  } else {
    body = `<div class="notes">${USAGE_TEXT.waiting}</div>`;
  }
  const login = model.signIn?.login?.provider === pid;
  const badge = issue ? `<span class="chip caution">${issue.label}</span>` : p?.stale ? '<span class="chip caution">Stale</span>' : p ? statusBadge(p) || `<span class="chip ${p.ok ? 'healthy' : 'failed'}">${p.ok ? (p.fetchedAt ? 'Current' : 'Waiting') : 'Refresh failed'}</span>` : '<span class="chip">Waiting</span>';
  return `<article class="card usage-card${collapsed ? ' collapsed' : ''}" id="provider-${esc(pid)}" data-pid="${esc(pid)}" tabindex="-1">
    <header><span class="handle" id="handle-${esc(pid)}" role="button" tabindex="0" title="Drag to reorder, or press Alt with the Up or Down arrow" aria-label="Reorder ${esc(name)}. Press Alt with the Up or Down arrow to move it.">${ICON.grip}</span>
      <span class="dot" style="background:${esc(colorOf(model, pid))}"></span><h3>${esc(name)}</h3><span class="grow"></span>
      ${usage ? `<a class="ext" id="usage-link-${esc(pid)}" href="${esc(usage)}" data-open="${esc(usage)}" title="Open ${esc(name)} usage page" aria-label="Open ${esc(name)} usage page">${ICON.ext}</a>` : ''}
      <button class="link" id="collapse-${esc(pid)}" data-collapse="${esc(pid)}" aria-expanded="${!collapsed}" aria-label="${collapsed ? 'Show' : 'Hide'} ${esc(name)} details">${ICON.chevron}</button></header>
    <div class="usage-reading">${ring(model, pid, meters, !!issue && (issue.id === 'usage' || issue.id === 'key'))}<div>
      <div class="usage-status">${badge}${p?.plan ? `<span>${esc(p.plan)}</span>` : ''}${p && issue ? credentialAction(p, issue, 'card') : ''}</div>
      ${meters.slice(0, 2).map(m => meterHtml(model, pid, m)).join('')}
      ${p?.fetchedAt || issue ? `<p class="age">${p!.stale || !p!.fetchedAt ? readAge(p!) : `Updated ${ago(p!.fetchedAt)}`}</p>` : ''}
    </div></div>
    ${login ? renderProviderLogin({ signIn: model.signIn ?? null }, pid, name) : ''}
    <div class="body">${body}</div></article>`;
}

function subLine(model: DashboardModel): string {
  if (model.desktopWait === 'waiting') return 'Waiting for a reading from your desktop.';
  if (model.desktopWait === 'timeout') return 'Your desktop sent nothing new in 4 minutes.';
  if (model.busy) return 'Refreshing usage';
  const at = model.paired ? model.config.sync?.seenAt : model.snapshot?.generatedAt;
  return at ? `${model.paired ? 'Synced' : 'Refreshed'} ${ago(at)}` : 'Waiting for the first reading';
}

export function renderDashboard(model: DashboardModel): string {
  const enabled = model.config.providers.filter(p => p.enabled);
  const snapshots = enabled.flatMap(({ id }) => model.snapshot?.providers[id] ?? []);
  const issues = new Set<string>();
  const attention: string[] = [];
  const row = (label: string, detail: string, button: string) =>
    `<li><span class="attention-icon" aria-hidden="true">${ICON.warn}</span><div><b>${esc(label)}</b>${detail ? `<span>${esc(detail)}</span>` : ''}</div>${button}</li>`;
  let signIns = 0;
  for (const p of snapshots) {
    const providerCredentials = credentials(model, p);
    if (!providerCredentials.length) continue;
    issues.add(p.id);
    if (providerCredentials.some(c => c.kind !== 'key')) signIns++;
    for (const c of providerCredentials) attention.push(row(`${p.name}: ${c.label}`, c.detail ?? '', credentialAction(p, c, 'attention')));
  }
  for (const p of snapshots) {
    const status = statusLabel(p);
    if (issues.has(p.id) || (!p.error && !status)) continue;
    issues.add(p.id);
    attention.push(row(`${p.name}: ${p.error ? 'Refresh failed' : status!.label}`, p.error ? errorText(p, ago) : status!.description,
      p.error ? `<button class="btn small" id="retry-${esc(p.id)}" data-action="usage-retry" data-value="${esc(p.id)}" aria-label="Retry ${esc(p.name)} refresh">Retry</button>`
        : p.links?.status ? `<a class="btn small" href="${esc(p.links.status)}" data-open="${esc(p.links.status)}">View status</a>` : ''));
  }
  const pending = pendingCount(model.config);
  if (model.heldCount) attention.push(row(`${model.heldCount} ${model.heldCount === 1 ? 'policy change awaits' : 'policy changes await'} approval`, '', '<button class="btn small" id="review-edits" data-action="rules">Review changes</button>'));
  if (pending) attention.push(row(`${pending} ${pending === 1 ? 'rule needs' : 'rules need'} review`, '', '<button class="btn small" id="review-rules" data-action="rules" data-value="needs">Review</button>'));
  for (const item of model.awaiting ?? []) attention.push(row(BACKLOG_TEXT.item(item), '', `<button class="btn small" id="approve-${esc(item.id)}" data-action="backlog-approve" data-backlog="${esc(item.id)}">${BACKLOG_TEXT.approve}</button>`));

  const headline = signIns ? 'Provider sign-ins need attention.'
    : attention.length ? `${attention.length === 1 ? 'One item needs' : `${attention.length} items need`} your attention.`
    : !enabled.length ? 'Choose what to track.' : snapshots.length < enabled.length ? 'Waiting for usage readings.' : 'Everything is calm.';
  const highest = tightest(model);
  const next = snapshots.filter(p => p.ok).flatMap(p => usageRows(p, model.config.layout).meters.map(m => ({ p, m, at: Date.parse(m.resetsAt ?? '') })))
    .filter(x => x.at > Date.now()).sort((a, b) => a.at - b.at)[0];
  const stat = (value: string, label: string, tone = '') => `<div><b class="${tone}">${esc(value)}</b><span>${esc(label)}</span></div>`;
  const version = model.update?.version?.trim();
  const filtered = model.attentionOnly ? enabled.filter(p => issues.has(p.id)) : enabled;
  return `<div class="usage">
  <section class="usage-hero"><div><div class="usage-eyebrow">Usage${version ? ` <span class="build" title="${esc(COMPUTER_TEXT.version(version))}">${esc(version)}</span>` : ''}</div><h1>${esc(headline)}</h1><p>${esc(subLine(model))}</p></div>
    ${attention.length ? `<section class="card attention" aria-labelledby="attention-title"><h2 id="attention-title">Needs attention <span class="chip caution">${attention.length}</span></h2><ul>${attention.join('')}</ul>${model.awaitingNote ? `<p class="rnote" role="status">${esc(model.awaitingNote)}</p>` : ''}</section>` : ''}</section>
  ${model.webSessionNotice ? `<p class="rnote" role="status">${esc(model.webSessionNotice)}</p>` : ''}
  <section class="card usage-band" aria-label="At a glance">
    ${stat(`${snapshots.filter(p => p.ok && !issues.has(p.id)).length} of ${enabled.length}`, 'Providers healthy')}
    ${highest ? `<div><b class="${sevOf(highest.m.usedPct!)}">${Math.round(highest.m.usedPct!)}%</b><button id="usage-highest" data-action="usage-highest" data-value="${esc(`${highest.p.id}|${highest.m.id}`)}">${highest.p.stale ? 'Last reading' : 'Highest use'}, ${esc(highest.p.name)} ${esc(highest.m.label)}</button></div>` : stat(model.snapshot ? 'Unknown' : 'Pending', 'Highest use')}
    ${next ? stat(resetText(next.m.resetsAt).replace(/^Resets (?:in )?/, ''), `Next reset, ${next.p.name} ${next.m.label}`) : stat('Unknown', 'Next reset')}
    ${model.share?.state === 'connected' ? stat(String(model.share.data.grants.filter(g => g.kind === 'role' && g.state === 'ready').length), 'Share roles ready') : ''}
  </section>
  ${renderShare(model.share)}
  <section aria-labelledby="usage-providers"><header class="usage-section-head"><h2 id="usage-providers">Providers</h2><span class="sub">${filtered.length} shown</span><span class="grow"></span>
    ${enabled.length ? `<div class="seg" role="group" aria-label="Provider filter"><button id="usage-all" data-action="usage-filter" data-value="all" aria-pressed="${!model.attentionOnly}">All</button><button id="usage-needs" data-action="usage-filter" data-value="needs" aria-pressed="${!!model.attentionOnly}">Needs attention ${issues.size}</button></div>
    <label class="usage-hidden"><input type="checkbox" id="usage-hidden" data-show-hidden-rows ${model.config.layout.showHiddenRows ? 'checked' : ''}>${USAGE_TEXT.showHiddenRows}</label>` : ''}</header>
  ${enabled.length ? `<div class="cards${model.twoColumns ? ' two' : ''}" id="cards">${filtered.map(p => cardHtml(model, p.id)).join('')}</div>${filtered.length ? '' : '<p class="empty-state">No providers need attention.</p>'}`
    : '<div class="empty-state"><button class="btn primary" data-action="settings">Choose providers</button></div>'}</section></div>`;
}
