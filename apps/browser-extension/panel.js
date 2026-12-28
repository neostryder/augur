import { site } from './site.js';

const element = id => document.getElementById(id);
const error = element('error');
const send = async data => {
  error.hidden = true;
  try {
    const response = await chrome.runtime.sendMessage(data);
    if (response?.error) throw new Error(response.error);
  } catch (failure) {
    error.textContent = failure.message;
    error.hidden = false;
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

function approvals(requests) {
  element('approvals').hidden = !requests.length;
  return requests.map(([id, request]) => {
    const card = textNode('article', '', 'card request');
    const actions = textNode('div', '', 'actions');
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
    const job = `Job ${request.action.job.slice(0, 6)}`;
    const operation = request.action.action === 'press' ? 'press' : 'fill';
    card.append(textNode('strong', request.origin), textNode('p', request.interaction
      ? `${job} wants to ${operation} "${request.interaction.label}".`
      : `${job} may read this site and send page content to its model.`, 'detail'));
    if (request.action.action === 'fill') card.append(textNode('pre', request.action.text, 'preview'));
    card.append(actions);
    return card;
  });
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
    card.append(textNode('strong', `Job ${id.slice(0, 6)}`),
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
  element('message').textContent = state.message ?? '';
  element('message').hidden = !state.message;
  element('keep').checked = state.keepTabs;
  element('requests').replaceChildren(...approvals(Object.entries(state.requests)));
  const entries = Object.entries(state.jobs).sort(([, a], [, b]) => b.firstSeen - a.firstSeen).slice(0, 12);
  element('jobs').replaceChildren(...jobs(entries));
}

element('connection').addEventListener('click', () => send({ kind: 'connection', enabled: !current.enabled }));
element('keep').addEventListener('change', event => send({ kind: 'keep-tabs', enabled: event.target.checked }));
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
