import type { AppConfig, FeedAlert, UpdateState } from '@augur/core';
import { ALERTS_TEXT, shortAgo } from '@augur/view-model';
import { esc, ICON } from '../util';

export interface StripModel {
  pinned: boolean;
  /** The desktop panel can be pinned; the phone's strip carries only the bell. */
  canPin: boolean;
  alerts: FeedAlert[];
  open: boolean;
  now?: Date;
  shell?: { view: string; theme: AppConfig['layout']['theme']; pending: number; dispatch: boolean; update: UpdateState; canInstall?: boolean; busy: boolean; setup: boolean;
    /** Where Chat opens. Null in the desktop app leaves the button out, and a page the service serves falls back to the service's own chat page. */
    chatUrl?: string | null; served?: boolean;
    restart?: { busy: boolean; note?: string; error?: string } };
}

export const STRIP_TEXT = {
  hint: 'Pinned. Drag here to move.',
  pin: 'Pin Augur on top until you hide it',
  unpin: 'Unpin. Augur hides again when you click elsewhere.',
  bell: ALERTS_TEXT.heading,
  ...ALERTS_TEXT,
};

export const DESTINATIONS = [
  { view: 'dashboard', label: 'Usage', action: 'back' },
  { view: 'jobs', label: 'Jobs', action: 'jobs', dispatch: true },
  { view: 'routes', label: 'Routes', action: 'dispatch-tab', value: 'routes', dispatch: true },
  { view: 'balance', label: 'Balance', action: 'dispatch-tab', value: 'balance', dispatch: true },
  { view: 'rules', label: 'Rules', action: 'rules' },
  { view: 'service', label: 'Service', action: 'dispatch-tab', value: 'service', dispatch: true },
  { view: 'local', label: 'Local', action: 'local' },
  { view: 'chat', label: 'Chat', chat: true },
  { view: 'settings', label: 'Settings', action: 'settings' },
] as const;

const mark = '<svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><circle cx="12" cy="12" r="9" stroke="currentColor" stroke-width="1.7"/><path d="M8 17c4-3 6-5 6-8 0-2-2-3-4-2" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/><circle cx="18.5" cy="5.5" r="1.8" fill="currentColor"/></svg>';

/** The address the Chat button opens: the saved chat address, else the service's own chat page when this page is served by the service, else nothing, because a page in the desktop app has no service address of its own. */
export function chatLink(shell: Pick<NonNullable<StripModel['shell']>, 'chatUrl' | 'served'>): string | null {
  return shell.chatUrl || (shell.served ? './chat/' : null);
}

function navigation(shell: NonNullable<StripModel['shell']>): string {
  return `<nav class="shell-nav" aria-label="Main">${DESTINATIONS.map(d => {
    if ('dispatch' in d && !shell.dispatch) return '';
    if ('chat' in d) {
      const href = chatLink(shell);
      // An address with a host goes through the shell, which hands it to the system browser. The service's own relative page is an ordinary link.
      return href ? `<a id="nav-${d.view}" href="${esc(href)}"${/^https?:/i.test(href) ? ` data-open="${esc(href)}"` : ''} target="_blank" rel="noopener">${d.label}</a>` : '';
    }
    const badge = d.view === 'rules' && shell.pending ? ` <span class="chip caution" aria-label="${shell.pending} awaiting review">${shell.pending}</span>` : '';
    return `<button id="nav-${d.view}" data-action="${d.action}" ${'value' in d ? `data-value="${d.value}"` : ''} ${d.view === shell.view ? 'aria-current="page"' : ''}>${d.label}${badge}</button>`;
  }).join('')}</nav>`;
}

function shellActions(shell: NonNullable<StripModel['shell']>): string {
  const mode = shell.theme.charAt(0).toUpperCase() + shell.theme.slice(1);
  const themeIcon = shell.theme === 'light' ? ICON.sun : shell.theme === 'dark' ? ICON.moon : ICON.auto;
  const version = shell.update.available?.version;
  const updating = shell.update.status === 'installing';
  const canInstall = !!shell.canInstall && !shell.update.available?.managedBy;
  const retry = canInstall && shell.update.status === 'error';
  const direct = retry || (canInstall && shell.update.status === 'available');
  const action = updating ? 'Installing' : retry ? 'Retry installing' : direct ? 'Install and restart' : 'Update available for';
  const label = updating ? 'Installing' : retry ? 'Retry' : 'Update<span class="update-long"> available</span>';
  const update = version && shell.update.status !== 'current' ? `<button class="update-pill" id="shell-update" data-action="${direct ? 'update-install' : 'open-updates'}" aria-label="${action} Augur ${esc(version)}">${ICON.update}<span>${label}</span></button>` : '';
  const restart = shell.restart ? `<button class="strip-btn shell-restart" id="shell-restart" data-action="service-restart" aria-label="${shell.restart.busy ? 'Restarting service' : 'Restart service'}" aria-busy="${shell.restart.busy}"${shell.restart.busy ? ' disabled' : ''}>${shell.restart.busy ? 'Restarting' : 'Restart'}</button>` : '';
  return `<button class="strip-btn shell-search" id="shell-search" data-action="search" aria-keyshortcuts="Control+k Meta+k" aria-label="Search (Ctrl+K or Command+K)" title="Search (Ctrl+K or Command+K)">${ICON.search}<span>Search</span></button>${update}${restart}
    <button class="strip-btn" id="shell-theme" data-action="theme" title="${mode} theme. Change theme" aria-label="${mode} theme. Change theme">${themeIcon}</button>
    <button class="strip-btn refresh" id="shell-refresh" data-action="refresh" aria-keyshortcuts="F5" title="Refresh now (F5)" aria-label="${shell.busy ? 'Refreshing usage' : 'Refresh now'}" aria-busy="${shell.busy}">${ICON.refresh}</button>`;
}

function alertRow(a: FeedAlert, now: Date): string {
  return `<li class="alert-row ${a.severity}"><span class="sev" aria-hidden="true"></span>
    <div class="alert-text"><div class="alert-title">${esc(a.title)}<span class="alert-age">${shortAgo(a.raisedAt, now)}</span></div><div class="alert-body">${esc(a.body)}</div></div>
    <button class="strip-btn small" id="dismiss-${esc(a.id)}" data-action="dismiss-alert" data-value="${esc(a.id)}" title="${STRIP_TEXT.dismiss}" aria-label="${STRIP_TEXT.dismiss}: ${esc(a.title)}">${ICON.close}</button></li>`;
}

/** The title strip above every page. While pinned, the strip's row is the handle that moves the window. The bell opens the alert list under it. */
export function renderStrip(m: StripModel): string {
  const now = m.now ?? new Date();
  const label = m.pinned ? STRIP_TEXT.unpin : STRIP_TEXT.pin;
  const n = m.alerts.length;
  const bellLabel = n ? `${STRIP_TEXT.bell}: ${n}` : STRIP_TEXT.bell;
  const row = `<div class="strip-row"><span class="name" ${m.pinned ? `title="${STRIP_TEXT.hint}"` : ''}>${m.pinned ? `<span class="grip">${ICON.grip}</span>` : ''}${mark}Augur</span>
    ${m.shell && !m.shell.setup ? navigation(m.shell) : '<span class="grow"></span>'}<div class="shell-tools">
    ${m.shell && !m.shell.setup ? shellActions(m.shell) : ''}
    <button id="shell-bell" class="strip-btn bell${m.open ? ' on' : ''}" data-action="bell" aria-expanded="${m.open}" title="${bellLabel}" aria-label="${bellLabel}">${ICON.bell}${n ? `<span class="badge">${n > 99 ? '99+' : n}</span>` : ''}</button>
    ${m.canPin ? `<button id="shell-pin" class="strip-btn pin${m.pinned ? ' on' : ''}" data-action="pin" aria-pressed="${m.pinned}" title="${label}" aria-label="${label}">${ICON.pin}</button>` : ''}</div></div>`;
  const restart = m.shell?.restart;
  const feedback = restart?.error ? `<p class="rnote bad restart-note" role="alert">${esc(restart.error)}</p>`
    : restart?.note ? `<p class="rnote restart-note" role="status">${esc(restart.note)}</p>` : '';
  if (!m.open) return row + feedback;
  const list = n
    ? `<ul class="alert-list">${m.alerts.map((a) => alertRow(a, now)).join('')}</ul>`
    : `<p class="alert-empty">${STRIP_TEXT.empty}</p>`;
  return `${row}${feedback}<div class="alerts-panel" role="region" aria-label="${STRIP_TEXT.heading}">
    <div class="alerts-head"><span>${STRIP_TEXT.heading}</span><span class="grow"></span>${n > 1 ? `<button class="text-btn" id="dismiss-all" data-action="dismiss-all">${STRIP_TEXT.dismissAll}</button>` : ''}</div>
    ${list}${n ? `<p class="alerts-foot">${STRIP_TEXT.foot}</p>` : ''}</div>`;
}
