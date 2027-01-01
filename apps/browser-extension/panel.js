import { blanketPermission, site } from './site.js';
import { actionRuleId, spending } from './action-policy.js';

const permissionLabels = {
  read: 'Read pages', interact: 'Interact', signIn: 'Sign in', money: 'Spend money', tokens: 'Spend tokens',
};
const scopeLabels = { job: 'This job', schedule: 'Future runs of this task', all: 'All jobs in this profile' };
const approvalDrafts = new Map();

const element = id => document.getElementById(id);
const error = element('error');
const send = async data => {
  error.hidden = true;
  try {
    const response = await chrome.runtime.sendMessage(data);
    if (response?.error) throw new Error(response.error);
    return true;
  } catch (failure) {
    error.textContent = failure.message;
    error.hidden = false;
    return false;
  }
};
let current = {};

function textNode(tag, text, className) {
  const node = document.createElement(tag);
  node.textContent = text;
  if (className) node.className = className;
  return node;
}

function button(label, callback, className) {
  const control = textNode('button', label, className);
  control.type = 'button';
  control.addEventListener('click', callback);
  return control;
}

function attribution(card, rows) {
  const list = textNode('dl', '', 'attribution');
  for (const [label, value] of rows) {
    if (value) list.append(textNode('dt', label), textNode('dd', value));
  }
  card.append(list);
}

function approvals(requests) {
  element('approvals').hidden = !requests.length;
  return requests.map(([id, request]) => {
    const card = textNode('article', '', 'card request');
    const context = request.action.context ?? current.jobs?.[request.action.job]?.context ?? {};
    const idLabel = `Job ${request.action.job.slice(0, 6)}`;
    const operation = request.action.action === 'press' ? 'press' : 'fill';
    const plan = request.verified?.label ?? (request.interaction ? `${operation === 'press' ? 'Click' : 'Fill'} "${request.interaction.label}" in an existing Augur tab.`
      : request.action.action === 'open' ? 'Open a new background tab in the Augur group.'
      : request.action.action === 'navigate' ? 'Go to this site in an existing Augur tab.'
      : 'Read the current page in an Augur tab.');
    card.append(textNode('strong', request.origin));
    const path = request.path;
    attribution(card, [
      [request.verified ? 'Action' : 'Tab plan', plan],
      ['Account', request.verified?.account],
      ['Quoted amount', request.verified?.amount === undefined ? null : `${request.verified.amount} ${request.verified.unit}`],
      ['Destination path', path && path !== '/' ? path : null],
      ['Purpose (from job)', request.action.purpose],
      ['Job summary', context.summary && context.summary !== request.action.purpose ? context.summary : null],
      ['Job', context.name ? `${context.name} (${idLabel})` : idLabel],
      ['Scheduled task', context.schedule?.name],
      ['Route', context.route],
      ['Chat', context.chat || 'Not available'],
      [context.project ? 'Parent project' : context.workspace ? 'Workspace folder' : 'Parent project', context.project || context.workspace || 'Not available'],
      ['Parent job', context.parent],
    ]);
    if (!request.interaction && !request.verified) card.append(textNode('p', `${idLabel} may read this site and send page content to its model.`, 'detail'));
    if (request.action.action === 'fill') card.append(textNode('pre', request.action.text, 'preview'));
    if (request.reviewOutcome) card.append(textNode('p', 'Augur may have already carried out this action on the site. If it spends money or tokens, the amount is reserved against your limit.', 'detail'));
    const actions = textNode('div', '', 'actions');
    if (request.interaction) {
      card.append(textNode('p', 'Augur can press this button or fill this text field, but it does not know what the site will do afterward. Choose Allow once to permit only this press or entry.', 'detail'));
      actions.append(button('Allow once', () => send({ kind: 'decide', id, approved: true }), 'primary'));
    } else card.append(permissionForm(id, request, context));
    actions.append(button('Deny', () => send({ kind: 'decide', id, approved: false })));
    card.append(actions);
    return card;
  });
}

function permissionForm(id, request, context) {
  const verified = request.verified;
  const required = verified?.kind ?? 'read';
  const draft = approvalDrafts.get(id) ?? { scope: 'job', permissions: { [required]: true }, single: verified?.amount, daily: verified?.amount };
  approvalDrafts.set(id, draft);
  const form = textNode('form', '', 'permission-form');
  const group = textNode('fieldset', '');
  group.append(textNode('legend', 'Actions to allow'));
  for (const [permission, name] of Object.entries(permissionLabels)) {
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.checked = draft.permissions[permission] === true;
    checkbox.disabled = permission === required || !['read', 'interact', required].includes(permission);
    checkbox.addEventListener('change', () => { draft.permissions[permission] = checkbox.checked; });
    const label = textNode('label', '');
    label.append(checkbox, name);
    group.append(label);
  }
  form.append(group);
  const scope = document.createElement('select');
  for (const [value, label] of Object.entries(scopeLabels)) {
    if (value === 'schedule' && !context.schedule) continue;
    const option = textNode('option', label);
    option.value = value;
    scope.append(option);
  }
  scope.value = draft.scope;
  scope.addEventListener('change', () => { draft.scope = scope.value; });
  const scopeLabel = textNode('label', 'Applies to');
  scopeLabel.append(scope);
  form.append(scopeLabel);
  if (spending(required)) {
    for (const [name, label] of [['single', 'Limit per action'], ['daily', 'Limit per UTC day']]) {
      const field = document.createElement('input');
      field.type = 'number';
      field.min = '1';
      field.step = '1';
      field.required = true;
      field.value = draft[name];
      field.addEventListener('input', () => { draft[name] = field.valueAsNumber; });
      const row = textNode('label', `${label} (${verified.unit})`);
      row.append(field);
      form.append(row);
    }
  }
  if (request.reviewOutcome) {
    const confirm = document.createElement('input');
    confirm.type = 'checkbox';
    confirm.required = true;
    confirm.checked = draft.reviewed === true;
    confirm.addEventListener('change', () => { draft.reviewed = confirm.checked; });
    const label = textNode('label', '', 'outcome-confirmation');
    label.append(confirm, "Check the site's history before approving a second attempt.");
    form.append(label);
  }
  const approve = textNode('button', 'Save and allow', 'primary');
  approve.type = 'submit';
  form.append(approve);
  form.addEventListener('submit', event => {
    event.preventDefault();
    void savePermissionRequest(id, request.origin, draft);
  });
  return form;
}

async function savePermissionRequest(id, origin, draft) {
  error.hidden = true;
  try {
    if (!await chrome.permissions.request({ origins: [site(origin).permission] })) {
      throw new Error('The browser did not grant site access.');
    }
    await send({
      kind: 'approve-permissions', id, scope: draft.scope, permissions: draft.permissions,
      limits: { single: draft.single, daily: draft.daily }, reviewed: draft.reviewed === true,
    });
  } catch (failure) {
    error.textContent = failure.message;
    error.hidden = false;
  }
}

function siteRuleRow(origin, label, removeMessage) {
  const row = textNode('li', '', 'site');
  const content = textNode('span', origin);
  content.append(textNode('p', label));
  const remove = button('Remove rule', () => send(removeMessage));
  remove.setAttribute('aria-label', `Remove rule ${origin} (${label})`);
  row.append(content, remove);
  return row;
}

function jobs(entries) {
  element('empty').hidden = entries.length > 0;
  return entries.map(([id, job]) => {
    const card = textNode('article', '', 'card job');
    const actions = textNode('div', '', 'actions');
    const count = job.tabs.length;
    const status = job.ended ? 'Finished' : job.status === 'stopped' ? 'Browsing stopped' : job.status === 'paused' ? 'Paused' : job.activity;
    if (count) actions.append(button('Show tabs', () => send({ kind: 'focus', id })));
    if (!job.ended && job.status !== 'stopped') actions.append(
      button(job.status === 'paused' ? 'Resume' : 'Pause', () => send({ kind: 'pause', id })),
      button('Stop browsing', () => send({ kind: 'stop', id }), 'stop'));
    card.append(textNode('strong', job.context?.name || `Job ${id.slice(0, 6)}`),
      textNode('p', `${status} · ${count} ${count === 1 ? 'tab' : 'tabs'}`, 'detail'), actions);
    if (!job.ended && job.origins.length) {
      const sites = textNode('details', '', 'sites');
      sites.append(textNode('summary', `Approved sites (${job.origins.length})`));
      for (const origin of job.origins) {
        const row = textNode('div', '', 'site');
        const remove = button('Revoke', () => send({ kind: 'revoke', id, origin }));
        remove.setAttribute('aria-label', `Revoke ${origin}`);
        row.append(textNode('span', origin), remove);
        sites.append(row);
      }
      card.append(sites);
    }
    return card;
  });
}

function refresh(state) {
  if (!state) return;
  current = state;
  for (const id of approvalDrafts.keys()) if (!state.requests[id]) approvalDrafts.delete(id);
  element('connection').textContent = state.enabled ? 'Disconnect' : 'Connect';
  element('status').dataset.state = state.connected ? 'connected' : state.enabled ? 'waiting' : 'off';
  element('status-text').textContent = state.connected ? 'Connected to Augur' : state.enabled ? 'Waiting for Augur' : 'Disconnected';
  const controlled = Object.values(state.jobs).filter(job => !job.ended && job.status === 'active').reduce((count, job) => count + job.tabs.length, 0);
  element('control-status').textContent = state.connected && controlled ? `Augur controls ${controlled} ${controlled === 1 ? 'tab' : 'tabs'}` : '';
  element('control-status').hidden = !element('control-status').textContent;
  element('message').textContent = state.message ?? '';
  element('message').hidden = !state.message;
  const policy = state.readPolicy ?? { default: 'ask', rules: {} };
  element('read-default').value = policy.default;
  const entriesByOrigin = Object.entries(policy.rules).sort(([a], [b]) => a.localeCompare(b));
  element('site-rules').replaceChildren(
    ...entriesByOrigin.map(([origin, rule]) => siteRuleRow(origin,
      element('rule-policy').querySelector(`option[value="${rule}"]`).textContent, { kind: 'read-policy', origin, rule: null })),
    ...Object.entries(policy.schedules ?? {}).flatMap(([schedule, entry]) => [...entry.origins].sort().map(origin =>
      siteRuleRow(origin, entry.name, { kind: 'remove-schedule-site', origin, schedule }))),
    ...(state.actionRules ?? []).map(rule => {
      const scope = rule.scheduleName ?? scopeLabels[rule.scope];
      const details = [permissionLabels[rule.kind], scope, rule.account, rule.operation === '*' ? '' : rule.operation,
        spending(rule.kind) ? `${rule.single} ${rule.unit} / action, ${rule.daily} ${rule.unit} / UTC day` : ''];
      return siteRuleRow(rule.origin, details.filter(Boolean).join(' | '), { kind: 'remove-action-rule', id: actionRuleId(rule) });
    }),
  );
  element('page-cues').checked = state.pageCues !== false;
  element('requests').replaceChildren(...approvals(Object.entries(state.requests)));
  const entries = Object.entries(state.jobs).sort(([, a], [, b]) => b.firstSeen - a.firstSeen).slice(0, 12);
  element('jobs').replaceChildren(...jobs(entries));
}

element('connection').addEventListener('click', () => send({ kind: 'connection', enabled: !current.enabled }));
async function saveReadPolicy(rule, value) {
  error.hidden = true;
  try {
    const target = value === undefined ? null : site(value);
    if (rule === 'allow' && !await chrome.permissions.request({ origins: [target?.permission ?? blanketPermission] })) {
      throw new Error('The browser did not grant site access.');
    }
    return await send({ kind: 'read-policy', rule, ...(target ? { origin: target.origin } : {}) });
  } catch (failure) {
    error.textContent = failure.message;
    error.hidden = false;
    return false;
  }
}

element('read-default').addEventListener('change', async event => {
  const select = event.target;
  if (!await saveReadPolicy(select.value)) select.value = current.readPolicy?.default ?? 'ask';
});
element('site-rule').addEventListener('submit', async event => {
  event.preventDefault();
  const origin = element('rule-origin');
  if (await saveReadPolicy(element('rule-policy').value, origin.value)) origin.value = '';
});
element('page-cues').addEventListener('change', event => send({ kind: 'page-cues', enabled: event.target.checked }));
element('theme').addEventListener('change', async event => {
  const theme = event.target.value;
  document.documentElement.dataset.theme = theme;
  await chrome.storage.local.set({ theme });
});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'session' && changes.browserState) refresh(changes.browserState.newValue);
});
const [{ theme }, { browserState }] = await Promise.all([chrome.storage.local.get('theme'), chrome.storage.session.get('browserState')]);
element('theme').value = theme ?? 'system';
document.documentElement.dataset.theme = element('theme').value;
refresh(browserState);
