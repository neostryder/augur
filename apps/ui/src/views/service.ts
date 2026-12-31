import { dispatchTabs } from './jobs';
import type { GatewayAdminResult, LedgerDeliveryState } from '@augur/dispatch-protocol';
import { DATA_TIERS } from '@augur/core';
import { ICON, esc } from '../util';
import { APPROVAL_LEVELS, APPROVAL_TEXT, CLASSIFIER_TEXT, MODE_TEXT } from '@augur/view-model';

export { CLASSIFIER_TEXT, MODE_TEXT };

const ASK_CONFIRMS = 'Before saving a new Ask command, Augur shows the full command in a dialog for you to confirm.';

/** One setting as `augur config --json` reports it. */
export interface ConfigLine {
  key: string; label: string; help: string; kind: 'number' | 'bool' | 'choice' | 'list' | 'text' | 'command'; choices?: string[]; min?: number; max?: number;
  weakens: boolean; value: string; default: string;
}

export interface ServiceModel {
  gateway?: GatewayAdminResult;
  gatewayError?: string;
  gatewayBusy?: boolean;
  delivery?: LedgerDeliveryState[];
  /** Null until the settings have been read. */
  lines: ConfigLine[] | null;
  service: { running: boolean; pid: number | null } | null;
  runJobs: boolean;
  agentApproval: 'all' | 'risky' | 'none';
  note: string;
  error: string;
  busy: boolean;
  /** True where the app can ask the owner to confirm a new Ask command. */
  askEditable?: boolean;
  /** Set when the app could not reach the bundled command at all. */
  unavailable: string;
}

function gatewaySettings(m: ServiceModel): string {
  const gateway = m.gateway;
  if (!gateway && !m.gatewayError) return '';
  const disabled = m.gatewayBusy ? 'disabled' : '';
  return `<section class="card"><h2>Gateway</h2>${m.gatewayError ? `<p role="alert">${esc(m.gatewayError)}</p>` : ''}${gateway ? `
    <p>${gateway.port ? `Configured at ${esc(gateway.host)}:${gateway.port}.` : 'The gateway listener is off.'}</p>
    <div class="row rtrow"><label for="gateway-tier">Key data tier</label><select id="gateway-tier" ${disabled}>${DATA_TIERS.map(tier => `<option>${tier}</option>`).join('')}</select>
    <button class="btn small" data-action="gateway-add" ${disabled}>Add key</button></div>
    ${gateway.keys.map(key => `<div class="row rtrow"><span class="grow">${esc(key.id)} (${esc(key.tier)})</span><button class="btn small" data-action="gateway-rotate" data-value="${esc(key.id)}" ${disabled}>Rotate</button><button class="btn small" data-action="gateway-revoke" data-value="${esc(key.id)}" ${disabled}>Revoke</button></div>`).join('')}
    ${gateway.created ? `<div class="row rtrow"><label for="gateway-key">Copy this key now. Augur shows it once.</label><input id="gateway-key" type="text" readonly value="${esc(gateway.created.token)}" autocomplete="off"><button class="btn small" data-action="gateway-dismiss">Done</button></div>` : ''}
    <div class="row rtrow"><label for="gateway-secret">Shared signing secret</label><input type="password" id="gateway-secret" autocomplete="new-password"><button class="btn small" data-action="gateway-secret" ${disabled}>Save secret</button></div>
    ${gateway.links.map(link => `<div class="row rtrow"><span class="grow">${esc(link.name)} (${esc(link.externalId)})</span><button class="btn small" data-action="gateway-unlink" data-value="${esc(link.id)}" ${disabled}>Unlink</button></div>`).join('')}` : ''}</section>`;
}

/** The mode switch, used on the Service page and in first-run setup. */
export function modeChooser(runJobs: boolean): string {
  return `<div class="seg" role="radiogroup" aria-label="What Augur does for agents">${([['usage', 'Usage only'], ['jobs', 'Also run jobs']] as const).map(([v, label]) => {
    const on = (v === 'jobs') === runJobs;
    return `<button role="radio" aria-checked="${on}" class="${on ? 'on' : ''}" data-action="dispatch-mode" data-value="${v}">${label}</button>`;
  }).join('')}</div><p class="help">${esc(runJobs ? MODE_TEXT.jobs : MODE_TEXT.usage)}</p>`;
}

/** The agent approval level: how much of what an agent asks to change in the rules waits for the owner. */
export function approvalChooser(level: 'all' | 'risky' | 'none'): string {
  return `<div class="seg" role="radiogroup" aria-label="${esc(APPROVAL_TEXT.heading)}">${APPROVAL_LEVELS.map(([v, label]) => {
    const on = v === level;
    return `<button role="radio" aria-checked="${on}" class="${on ? 'on' : ''}" data-action="agent-approval" data-value="${v}">${esc(label)}</button>`;
  }).join('')}</div><p class="help">${esc(APPROVAL_TEXT[level])} ${esc(APPROVAL_TEXT.where)}</p>`;
}

/** Who answers the questions behind augur pick --task, with what each choice does with task text. Used in first-run setup. */
export function classifierChooser(current: string): string {
  const choices: Array<[string, string]> = [['none', 'None'], ['laya', 'Laya'], ['jev', 'Jev']];
  return `<div class="seg" role="radiogroup" aria-label="Task classifier">${choices.map(([v, label]) =>
    `<button role="radio" aria-checked="${v === current}" class="${v === current ? 'on' : ''}" data-action="dispatch-classifier" data-value="${v}">${label}</button>`).join('')}</div>
    <p class="help">${esc(CLASSIFIER_TEXT[current] ?? '')}</p>`;
}

function control(l: ConfigLine, locked: boolean): string {
  const id = `cfg-${l.key}`, attrs = `id="${id}" data-cfg="${esc(l.key)}" ${locked ? 'disabled' : ''}`;
  if (l.kind === 'bool') return `<label class="switch"><input type="checkbox" ${attrs} ${l.value === 'true' ? 'checked' : ''} aria-label="${esc(l.label)}"><span></span></label>`;
  if (l.kind === 'choice') return `<select ${attrs}>${(l.choices ?? []).map((c) => `<option value="${esc(c)}" ${c === l.value ? 'selected' : ''}>${esc(c)}</option>`).join('')}</select>`;
  if (l.kind === 'list') {
    const on = new Set(l.value.split(',').filter(Boolean));
    return `<div class="cfglist" ${attrs.replace(' disabled', '')}>${(l.choices ?? []).filter((c) => c !== 'exec' || on.has('exec')).map((c) =>
      `<label><input type="checkbox" data-cfg-item="${esc(l.key)}" value="${esc(c)}" ${on.has(c) ? 'checked' : ''} ${locked ? 'disabled' : ''}> ${esc(c)}</label>`).join('')}</div>`;
  }
  if (l.kind === 'text' || l.kind === 'command') return `<input type="text" ${attrs} value="${esc(l.value)}" spellcheck="false" autocomplete="off">`;
  return `<input type="number" ${attrs} value="${esc(l.value)}" min="${l.min ?? 0}" max="${l.max ?? ''}">`;
}

function settingRow(l: ConfigLine, askEditable: boolean): string {
  // A setting that lowers the service's checks, or a list that carries the exec adapter, is changed by hand so the page cannot switch it.
  // The Ask command runs a program, so it is editable only where a native dialog confirms it.
  const confirmed = l.key === 'askCommand' && askEditable;
  const locked = l.weakens || (l.kind === 'command' && !confirmed) || (l.key === 'adapters' && l.value.split(',').includes('exec'));
  return `<div class="row rtrow"><label for="cfg-${esc(l.key)}"><span>${esc(l.label)}${l.value !== l.default ? ' <i>(changed)</i>' : ''}</span><small>${esc(l.help)}${locked ? ' Change it with augur config set, or in config.json.' : ''}${confirmed ? ` ${ASK_CONFIRMS}` : ''}</small></label>${control(l, locked)}</div>`;
}

export function renderService(m: ServiceModel): string {
  const s = m.service;
  const status = m.unavailable ? `<div class="card rbanner bad"><span class="grow"><b>The dispatch service is not available.</b> ${esc(m.unavailable)}</span></div>`
    : `<div class="card rbanner ${s?.running ? 'ok' : ''}"><span class="grow">${s === null ? 'Checking the service.' : s.running ? `Service running${s.pid ? ` (process ${s.pid})` : ''}.` : 'Service stopped.'}${m.note ? ` <span class="rnote" role="status">${esc(m.note)}</span>` : ''}</span>
      ${s?.running ? `<button class="btn small" data-action="service-restart" ${m.busy ? 'disabled' : ''}>Restart</button>` : ''}</div>`;
  const decision = m.lines?.find((l) => l.key === 'decision.backend')?.value ?? 'none';
  const rows = m.lines ? m.lines.map((l) => settingRow(l, m.askEditable === true)).join('') : '<div class="rempty big">Reading the settings.</div>';
  return `<div class="rules-page jobs-page"><header class="top"><button class="icon" data-action="back" title="Back to usage" aria-label="Back to usage">${ICON.back}</button>
    <div><h1>Service</h1><div class="sub">The dispatch service on this computer</div></div><span class="grow"></span></header>
    ${dispatchTabs('service')}
    ${(m.delivery ?? []).length ? `<div class="card"><h2>Job alert delivery</h2>${m.delivery!.map(sink => `<p class="help" ${sink.error ? 'role="status"' : ''}>${esc(sink.sink)}: ${sink.pending} pending, ${sink.delivered} delivered, ${sink.failed} failed.${sink.error ? ` ${esc(sink.error)}` : ''}</p>`).join('')}</div>` : ''}
    <div class="card"><div class="rsec" style="margin-top:0">What Augur does for agents</div>${modeChooser(m.runJobs)}</div>
    <div class="card"><div class="rsec" style="margin-top:0">${esc(APPROVAL_TEXT.heading)}</div>${approvalChooser(m.agentApproval)}</div>
    ${gatewaySettings(m)}
    ${m.runJobs ? `${status}${m.error ? `<div class="rnote bad" role="alert">${esc(m.error)}</div>` : ''}
    <div class="card"><div class="rsec" style="margin-top:0">Settings</div><p class="help">A running service reads these when it next starts.</p>${rows}
      <div class="rnote">${esc(CLASSIFIER_TEXT[decision] ?? '')}</div></div>` : ''}</div>`;
}
