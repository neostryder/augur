import { blanketPermission, site } from './site.js';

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
    const actions = textNode('div', '', 'actions');
    const context = request.action.context ?? current.jobs?.[request.action.job]?.context ?? {};
    const allow = request.interaction ? (request.action.action === 'press' ? 'Press button' : 'Fill field') : 'Allow for this job';
    actions.append(button(allow, async () => {
      const { permission } = site(request.origin);
      let approved = Boolean(request.interaction);
      if (!approved) {
        try { approved = await chrome.permissions.request({ origins: [permission] }); }
        catch { approved = false; }
      }
      await send({ kind: 'decide', id, approved });
    }, 'primary'), button('Deny', () => send({ kind: 'decide', id, approved: false })));
    if (!request.interaction) {
      if (context.schedule) actions.append(button('Always allow reads for this schedule', () => rememberSite(id, request.origin, 'schedule')));
      actions.append(button('Always allow reads for all Augur jobs', () => rememberSite(id, request.origin, 'all')));
    }
    const idLabel = `Job ${request.action.job.slice(0, 6)}`;
    const operation = request.action.action === 'press' ? 'press' : 'fill';
    const plan = request.interaction ? `${operation === 'press' ? 'Click' : 'Fill'} "${request.interaction.label}" in an existing Augur tab.`
      : request.action.action === 'open' ? 'Open a new background tab in the Augur group.'
      : request.action.action === 'navigate' ? 'Go to this site in an existing Augur tab.'
      : 'Read the current page in an Augur tab.';
    card.append(textNode('strong', request.origin));
    const path = request.path;
    attribution(card, [
      ['Tab plan', plan],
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
    if (!request.interaction) card.append(textNode('p', `${idLabel} may read this site and send page content to its model.`, 'detail'));
    if (request.action.action === 'fill') card.append(textNode('pre', request.action.text, 'preview'));
    card.append(actions);
    return card;
  });
}

async function rememberSite(id, origin, scope) {
  error.hidden = true;
  try {
    if (!await chrome.permissions.request({ origins: [site(origin).permission] })) {
      throw new Error('The browser did not grant site access.');
    }
    await send({ kind: 'remember-site', id, scope });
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
