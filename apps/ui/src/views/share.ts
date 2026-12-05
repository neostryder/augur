import type { ShareResult, ShareStatus } from '@augur/dispatch-protocol';
import { ago, esc } from '../util';

export type ShareView =
  | { state: 'disconnected' | 'checking' | 'unavailable'; canCheck: boolean }
  | { state: 'connected'; data: Extract<ShareResult, { action: 'status' }>; checkedAt: string; kind: 'role' | 'model' };

function shareTile(grant: ShareStatus): string {
  const state = grant.state.charAt(0).toUpperCase() + grant.state.slice(1);
  return `<li class="share-tile"><h3>${esc(grant.id)}</h3><span class="share-state ${grant.state}"><i aria-hidden="true"></i>${state}</span>
    ${grant.serving ? `<span>Serving ${grant.serving}</span>` : ''}
    ${grant.usage ? `<dl><div><dt>24 h</dt><dd>${grant.usage.day.toLocaleString()}</dd></div><div><dt>7 d</dt><dd>${grant.usage.week.toLocaleString()}</dd></div></dl>` : ''}
    ${grant.detail ? `<span>${esc(grant.detail)}</span>` : ''}</li>`;
}

export function renderShare(view?: ShareView): string {
  const heading = '<h2 id="share-title">Cogitator share</h2>';
  if (view?.state !== 'connected') {
    const checking = view?.state === 'checking';
    return `<section class="card usage-share" aria-labelledby="share-title"><header class="usage-section-head">${heading}<span class="chip">${checking ? 'Checking connection' : 'Not connected'}</span>
      ${view?.state === 'unavailable' && view.canCheck ? '<button class="btn small" id="share-retry" data-action="share-retry">Retry</button>' : ''}</header></section>`;
  }
  const { data, kind } = view;
  const groups = { role: data.grants.filter(g => g.kind === 'role'), model: data.grants.filter(g => g.kind === 'model') };
  const tileList = (grants: ShareStatus[]) => `<ul class="share-grid">${grants.map(shareTile).join('')}</ul>`;
  const grants = groups[kind];
  return `<section class="card usage-share" aria-labelledby="share-title"><header class="usage-section-head">${heading}<span class="chip healthy">Connected</span>
    <span class="sub">Joined as ${esc(data.person)} &middot; checked ${esc(ago(view.checkedAt))}</span><span class="grow"></span>
    <div class="seg" role="group" aria-label="Share grants">${(['role', 'model'] as const).map(k => `<button id="share-${k}" data-action="share-kind" data-value="${k}" aria-pressed="${k === kind}">${k === 'role' ? 'Roles' : 'Models'} ${groups[k].length}</button>`).join('')}</div>
    <button class="btn small" id="share-request" data-action="share-request">Request access</button></header>
    ${grants.length ? tileList(grants.slice(0, 3)) : '<p>No grants in this view.</p>'}
    ${grants.length > 3 ? `<details id="share-more-${kind}"><summary>Show ${grants.length - 3} more</summary>${tileList(grants.slice(3))}</details>` : ''}</section>`;
}
