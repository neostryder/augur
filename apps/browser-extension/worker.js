import { captureVisiblePage, site } from './site.js';
import { PAGE_CUE_PORT, showPageCues } from './page-cues.js';

const HOST = 'com.augur.browser';
const key = 'browserState';
const state = { jobs: {}, connected: false, enabled: false, keepTabs: false, pageCues: true, message: '', requests: {} };
let profile;
let port;
let timer;
let serial = 0;
let polling = false;
let reconnectDelay = 2_500;
let operations = Promise.resolve();
const pending = new Map();
const observed = new Map();
const cuePorts = new Map();
const debuggedTabs = new Map();
const indicatorRefreshes = new Map();
const ready = initialize();

async function initialize() {
  const preferences = await chrome.storage.local.get(['profile', 'enabled', 'keepTabs', 'pageCues']);
  const resume = (await chrome.storage.session.get(key))[key];
  profile = preferences.profile ?? crypto.randomUUID();
  if (!preferences.profile) await chrome.storage.local.set({ profile });
  state.jobs = resume?.jobs ?? {};
  state.enabled = preferences.enabled === true;
  state.keepTabs = preferences.keepTabs === true;
  state.pageCues = preferences.pageCues !== false;
  await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
  await chrome.alarms.create('reconnect', { periodInMinutes: 0.5 });
  if (state.enabled) connect();
  await publish();
}

function publish() {
  const history = Object.entries(state.jobs).filter(([, job]) => job.ended && !job.tabs.length)
    .sort(([, a], [, b]) => b.firstSeen - a.firstSeen);
  for (const [id] of history.slice(12)) delete state.jobs[id];
  const active = Object.values(state.jobs).filter(job => !job.ended).length;
  const tabs = Object.values(state.jobs).filter(job => !job.ended && job.status === 'active').reduce((count, job) => count + job.tabs.length, 0);
  const badge = Object.keys(state.requests).length ? '!' : active ? String(active) : '';
  chrome.action.setBadgeText({ text: badge }).catch(() => {});
  chrome.action.setBadgeBackgroundColor({ color: badge === '!' ? '#9d5b18' : '#5949ad' }).catch(() => {});
  const title = badge === '!' ? 'Augur Browser | Permission request needs your review'
    : tabs && state.connected ? `Augur Browser | Augur controls ${tabs} ${tabs === 1 ? 'tab' : 'tabs'}` : 'Augur Browser';
  chrome.action.setTitle({ title }).catch(() => {});
  return chrome.storage.session.set({ [key]: state });
}

function connect() {
  if (port || !state.enabled) return;
  port = chrome.runtime.connectNative(HOST);
  port.onMessage.addListener(message => {
    const waiter = pending.get(message.id);
    if (!waiter) return;
    pending.delete(message.id);
    clearTimeout(waiter.timer);
    if (message.error) waiter.reject(new Error(message.error));
    else waiter.resolve(message.result);
  });
  port.onDisconnect.addListener(() => {
    const error = chrome.runtime.lastError?.message;
    port = undefined;
    disconnected(error);
    if (state.enabled) schedule(backoff());
  });
  schedule(0);
}

function disconnected(message) {
  state.connected = false;
  void clearAllIndicators();
  state.message = message ? `${message} Check that Augur Desktop is running and its browser host is registered.` : '';
  for (const waiter of pending.values()) {
    clearTimeout(waiter.timer);
    waiter.reject(new Error('The browser host disconnected.'));
  }
  pending.clear();
  state.requests = {};
  void publish();
}

function schedule(delay) {
  clearTimeout(timer);
  timer = setTimeout(() => void poll(), delay);
}

function backoff() {
  const delay = reconnectDelay;
  reconnectDelay = Math.min(reconnectDelay * 2, 30_000);
  return delay;
}

function native(method, params) {
  return new Promise((resolve, reject) => {
    if (!port) return reject(new Error('The Augur browser host is disconnected.'));
    const id = ++serial;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error('Augur did not respond.'));
    }, 5_000);
    pending.set(id, { resolve, reject, timer });
    try { port.postMessage({ id, method, params: { profile, ...params } }); }
    catch (error) {
      clearTimeout(timer);
      pending.delete(id);
      reject(error);
    }
  });
}

async function poll() {
  if (!state.enabled || polling) return;
  if (!port) {
    connect();
    return;
  }
  polling = true;
  try {
    const liveJobs = Object.entries(state.jobs).filter(([, job]) => !job.ended).map(([id]) => id);
    const { ended, action, update } = await native('browser_poll', { knownJobs: liveJobs });
    const statusChanged = !state.connected || Boolean(state.message);
    state.connected = true;
    state.message = '';
    reconnectDelay = 2_500;
    if (statusChanged) await publish();
    if (action || ended.length) enqueue(async () => {
      for (const id of ended) await finish(id);
      if (action) await handle(action);
    });
    if (statusChanged) enqueue(async () => {
      for (const job of Object.values(state.jobs)) {
        if (job.ended || job.status === 'stopped') continue;
        for (const id of job.tabs) {
          const tab = await ownedTab(job, id).catch(() => null);
          if (tab) {
            await navigationRules(id, job.origins);
            await refreshTabIndicators(job, id);
          }
        }
      }
    });
    if (update && !action && liveJobs.length === 0 && Object.keys(state.requests).length === 0) {
      const { installed } = await native('browser_update', {});
      if (installed) chrome.runtime.reload();
    }
  } catch (error) {
    state.connected = false;
    void clearAllIndicators();
    if (port) state.message = error.message;
    await publish();
  } finally {
    polling = false;
    if (state.enabled && port) schedule(state.connected ? 400 : backoff());
  }
}

function enqueue(task) {
  const next = operations.then(task);
  operations = next.catch(() => {});
  return next;
}

async function reply(action, ok, value) {
  await native('browser_reply', { id: action.id, ok, value });
}

function jobOf(id) {
  const job = state.jobs[id];
  if (!job || job.ended || job.status === 'stopped') throw new Error('Browser access is stopped for this job.');
  if (job.status === 'paused') throw new Error('Browser access is paused.');
  if (!state.connected || !state.enabled) throw new Error('The Augur connection is paused.');
  return job;
}

async function ownedTab(job, id) {
  if (!job.tabs.includes(id)) throw new Error('This tab belongs to a different job.');
  const tab = await chrome.tabs.get(id);
  if (tab.incognito || tab.groupId !== job.group) {
    await releaseTab(job, id);
    throw new Error('The tab was moved out of the job group. Browsing is paused.');
  }
  return tab;
}

async function navigationRules(tab, origins) {
  const previous = await chrome.declarativeNetRequest.getSessionRules();
  const removeRuleIds = previous.filter(rule => rule.condition.tabIds?.includes(tab)).map(rule => rule.id);
  if (!origins) {
    if (removeRuleIds.length) await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds });
    return;
  }
  const claimed = new Set(previous.map(rule => rule.id));
  let id = 1;
  while (claimed.has(id) || claimed.has(id + 1)) id += 2;
  const condition = { tabIds: [tab], resourceTypes: ['main_frame'] };
  const allow = origins.length ? [{
    id: id + 1, priority: 2, action: { type: 'allow' },
    condition: { ...condition, regexFilter: '^(?:' + origins.map(origin => origin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|') + ')(?:/|$)', isUrlFilterCaseSensitive: true },
  }] : [];
  await chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds,
    addRules: [
      { id, priority: 1, action: { type: 'block' }, condition },
      ...allow,
    ],
  });
}

async function releaseTab(job, id) {
  observed.delete(id);
  await clearTabIndicators(id);
  job.tabs = job.tabs.filter(tab => tab !== id);
  if (!job.ended && job.status !== 'stopped') job.status = 'paused';
  await Promise.all(job.tabs.map(clearTabIndicators));
  await navigationRules(id);
  await publish();
}

async function currentDocument(tabId) {
  const document = await chrome.webNavigation.getFrame({ tabId, frameId: 0 });
  if (!document?.documentId || !document.url) throw new Error('The tab has no active page.');
  return document;
}

function activeIndicators(job) {
  return state.enabled && state.connected && job && !job.ended && job.status === 'active';
}

function disconnectCue(tabId) {
  const cue = cuePorts.get(tabId);
  cuePorts.delete(tabId);
  cue?.disconnect();
}

async function clearTabIndicators(tabId) {
  indicatorRefreshes.delete(tabId);
  disconnectCue(tabId);
  const entry = debuggedTabs.get(tabId);
  if (!entry) return;
  debuggedTabs.delete(tabId);
  if (entry.attached) await chrome.debugger.detach({ tabId }).catch(() => {});
}

function clearAllIndicators() {
  return Promise.all([...new Set([...cuePorts.keys(), ...debuggedTabs.keys(), ...indicatorRefreshes.keys()])].map(clearTabIndicators));
}

async function refreshTabIndicators(job, tabId) {
  if (!activeIndicators(job)) return clearTabIndicators(tabId);
  const refresh = {};
  indicatorRefreshes.set(tabId, refresh);
  const stillActive = () => indicatorRefreshes.get(tabId) === refresh && activeIndicators(job) && job.tabs.includes(tabId);
  const stillOnPage = async document => {
    const [tab, current] = await Promise.all([ownedTab(job, tabId), currentDocument(tabId)]);
    return stillActive() && tab.status === 'complete' && !tab.pendingUrl && current.documentId === document.documentId;
  };
  try {
    const document = await currentDocument(tabId);
    const target = site(document.url);
    if (!job.origins.includes(target.origin) || !await chrome.permissions.contains({ origins: [target.permission] }) ||
        !await stillOnPage(document) || !stillActive()) return clearTabIndicators(tabId);
    if (!debuggedTabs.has(tabId)) {
      const entry = { attached: false };
      debuggedTabs.set(tabId, entry);
      let attached = false;
      try {
        await chrome.debugger.attach({ tabId }, '1.3');
        attached = true;
      } catch {
        if (debuggedTabs.get(tabId) === entry) debuggedTabs.delete(tabId);
      }
      if (!stillActive()) {
        // A cleanup can land before the browser finishes attaching.
        if (attached) await chrome.debugger.detach({ tabId }).catch(() => {});
        return;
      }
      if (debuggedTabs.get(tabId) === entry) entry.attached = true;
      if (!await stillOnPage(document) || !stillActive()) return clearTabIndicators(tabId);
    }
    if (state.pageCues && !cuePorts.has(tabId)) {
      await chrome.scripting.executeScript({
        target: { tabId, documentIds: [document.documentId] }, func: showPageCues,
        args: [target.origin, PAGE_CUE_PORT, 'Augur is controlling this page'],
      });
    }
  } catch {
    await clearTabIndicators(tabId);
  } finally {
    if (indicatorRefreshes.get(tabId) === refresh) indicatorRefreshes.delete(tabId);
  }
}

chrome.runtime.onConnect.addListener(connection => {
  if (connection.name !== PAGE_CUE_PORT) return;
  const tab = connection.sender?.tab;
  const owner = Object.values(state.jobs).find(job => job.tabs.includes(tab?.id));
  if (connection.sender?.id !== chrome.runtime.id || connection.sender?.frameId !== 0 || tab?.incognito ||
      !activeIndicators(owner) || !state.pageCues || !tab || tab.groupId !== owner.group) {
    connection.disconnect();
    return;
  }
  disconnectCue(tab.id);
  cuePorts.set(tab.id, connection);
  connection.onDisconnect.addListener(() => { if (cuePorts.get(tab.id) === connection) cuePorts.delete(tab.id); });
});

chrome.debugger.onDetach.addListener(({ tabId }, reason) => {
  if (!debuggedTabs.delete(tabId)) return;
  disconnectCue(tabId);
  if (reason !== 'canceled_by_user') return;
  const job = Object.values(state.jobs).find(item => item.tabs.includes(tabId));
  if (!activeIndicators(job)) return;
  job.status = 'paused';
  void enqueue(async () => {
    await Promise.all(job.tabs.map(clearTabIndicators));
    await publish();
  });
});

chrome.webNavigation.onBeforeNavigate.addListener(({ tabId, frameId }) => {
  if (frameId === 0) void clearTabIndicators(tabId);
});

chrome.webNavigation.onCompleted.addListener(({ tabId, frameId }) => {
  if (frameId !== 0) return;
  void ready.then(() => enqueue(async () => {
    const job = Object.values(state.jobs).find(item => item.tabs.includes(tabId));
    if (job) await refreshTabIndicators(job, tabId);
  }));
});

chrome.permissions.onRemoved.addListener(({ origins }) => {
  if (!origins?.length) return;
  const cleared = clearAllIndicators();
  void ready.then(() => enqueue(async () => {
    await cleared;
    for (const job of Object.values(state.jobs)) for (const tab of job.tabs) await refreshTabIndicators(job, tab);
  }));
});

async function requireSite(action, target, rememberRequest) {
  const job = jobOf(action.job);
  if (job.origins.includes(target.origin) && await chrome.permissions.contains({ origins: [target.permission] })) return true;
  if (!rememberRequest) throw new Error('Open the Augur side panel to approve this site.');
  state.requests[action.id] = { action, origin: target.origin, path: new URL(target.url).pathname, expires: Date.now() + 75_000 };
  await publish();
  setTimeout(() => enqueue(() => decide(action.id, false)), 75_000);
  return false;
}

async function requestInteraction(action, tab, page) {
  const job = jobOf(action.job);
  const snapshot = observed.get(tab.id);
  const control = snapshot?.controls.find(item => item.control === action.control && item.kind === action.action);
  if (!control || snapshot.documentId !== page.documentId || !job.origins.includes(site(page.url).origin)) {
    throw new Error('Read the current page before using a control.');
  }
  state.requests[action.id] = {
    action, origin: site(page.url).origin, path: new URL(page.url).pathname, expires: Date.now() + 75_000,
    interaction: { label: control.label, documentId: page.documentId },
  };
  await publish();
  setTimeout(() => enqueue(() => decide(action.id, false)), 75_000);
}

async function handle(action) {
  if (!state.jobs[action.job]) {
    state.jobs[action.job] = { tabs: [], origins: [], firstSeen: Date.now(), activity: 'Waiting for browser', status: 'active' };
  }
  const job = state.jobs[action.job];
  if (action.context) job.context = action.context;
  try {
    const value = await perform(action, true);
    if (value !== undefined) await reply(action, true, value);
  } catch (error) {
    await reply(action, false, error.message);
  } finally {
    await publish();
  }
}

async function perform(action, rememberRequest) {
  const job = jobOf(action.job);
  const tab = action.action === 'open' ? null : await ownedTab(job, action.tab);
  if (action.action === 'close') {
    await native('browser_claim', { id: action.id });
    await ownedTab(job, tab.id);
    await clearTabIndicators(tab.id);
    await chrome.tabs.remove(tab.id);
    await navigationRules(tab.id);
    observed.delete(tab.id);
    job.tabs = job.tabs.filter(id => id !== tab.id);
    job.activity = 'Closed tab';
    return { closed: true };
  }
  if (action.action === 'press' || action.action === 'fill') {
    await requestInteraction(action, tab, await currentDocument(tab.id));
    return undefined;
  }
  if (action.action === 'read' && (tab.status !== 'complete' || tab.pendingUrl)) throw new Error('The page is still loading. Try reading it again when ready.');
  const document = action.action === 'read' ? await currentDocument(tab.id) : null;
  const target = site(document?.url ?? action.url);
  if (!await requireSite(action, target, rememberRequest)) return undefined;
  await native('browser_claim', { id: action.id });
  jobOf(action.job);
  job.activity = target.origin;
  if (action.action === 'open') {
    const group = job.group !== undefined && job.tabs.length
      ? await chrome.tabGroups.get(job.group).catch(() => null) : null;
    if (job.tabs.length && !group) throw new Error('The job tab group was removed.');
    const created = await chrome.tabs.create({
      active: false, url: 'about:blank', ...(group ? { windowId: group.windowId } : {}),
    });
    try {
      job.group = await chrome.tabs.group({ tabIds: [created.id], ...(group ? { groupId: job.group } : {}) });
      job.tabs.push(created.id);
      if (!group) {
        const label = job.context?.name || job.context?.chat || job.context?.project;
        const id = action.job.slice(0, 6);
        const title = label ? `Augur | ${label.slice(0, 44)} (${id})` : `Augur ${id}`;
        await chrome.tabGroups.update(job.group, { title, color: 'purple', collapsed: true });
      }
      await navigationRules(created.id, job.origins);
      await publish();
      await chrome.tabs.update(created.id, { url: target.url });
      return { tab: created.id, origin: target.origin };
    } catch (error) {
      await chrome.tabs.remove(created.id).catch(() => {});
      await navigationRules(created.id).catch(() => {});
      job.tabs = job.tabs.filter(id => id !== created.id);
      throw error;
    }
  }
  await ownedTab(job, tab.id);
  if (action.action === 'navigate') {
    observed.delete(tab.id);
    await clearTabIndicators(tab.id);
    await navigationRules(tab.id, job.origins);
    await chrome.tabs.update(tab.id, { url: target.url });
    return { tab: tab.id, origin: target.origin };
  }
  await refreshTabIndicators(job, tab.id);
  await ownedTab(jobOf(action.job), tab.id);
  jobOf(action.job);
  const [result] = await chrome.scripting.executeScript({
    target: { tabId: tab.id, documentIds: [document.documentId] }, func: captureVisiblePage, args: [target.origin],
  });
  await ownedTab(job, tab.id);
  if (!result?.result) throw new Error('The page changed before its contents could be read.');
  observed.set(tab.id, { documentId: document.documentId, controls: result.result.controls });
  return result.result;
}

async function performInteraction(action, job, request) {
  const tab = await ownedTab(job, action.tab);
  const page = await currentDocument(tab.id);
  const target = site(page.url);
  if (page.documentId !== request.interaction.documentId || target.origin !== request.origin ||
      !job.origins.includes(target.origin) || !await chrome.permissions.contains({ origins: [target.permission] })) {
    throw new Error('The page or site permission changed. Read the page again.');
  }
  await native('browser_claim', { id: action.id });
  await ownedTab(jobOf(action.job), tab.id);
  await navigationRules(tab.id, job.origins);
  await refreshTabIndicators(job, tab.id);
  await ownedTab(jobOf(action.job), tab.id);
  const interaction = { kind: action.action, control: action.control, label: request.interaction.label };
  const source = { target: { tabId: tab.id, documentIds: [page.documentId] }, func: captureVisiblePage };
  if (cuePorts.has(tab.id)) {
    const [preview] = await chrome.scripting.executeScript({
      ...source, args: [target.origin, { ...interaction, preview: true }],
    }).catch(() => []);
    if (preview?.result) await new Promise(resolve => setTimeout(resolve, 160));
    await ownedTab(jobOf(action.job), tab.id);
  }
  observed.delete(tab.id);
  jobOf(action.job);
  const [result] = await chrome.scripting.executeScript({
    ...source, args: [target.origin, { ...interaction, text: action.text }],
  });
  if (!result?.result?.changed) throw new Error('The page or control changed. Read the page again.');
  job.activity = action.action === 'press' ? 'Pressed approved button' : 'Filled approved field';
  return { changed: true };
}

async function decide(id, approved) {
  const request = state.requests[id];
  if (!request) return;
  delete state.requests[id];
  const { action, origin, expires } = request;
  try {
    const job = jobOf(action.job);
    if (!approved || Date.now() >= expires) throw new Error('Site permission was denied or expired.');
    if (request.interaction) {
      await reply(action, true, await performInteraction(action, job, request));
      return;
    }
    if (!await chrome.permissions.contains({ origins: [site(origin).permission] })) throw new Error('The browser did not grant site access.');
    if (action.action === 'read') await ownedTab(job, action.tab);
    const current = action.action === 'read' ? (await currentDocument(action.tab)).url : action.url;
    if (site(current).origin !== origin) throw new Error('The site changed while approval was pending.');
    if (!job.origins.includes(origin)) job.origins.push(origin);
    await reply(action, true, await perform(action, false));
  } catch (error) {
    await reply(action, false, error.message).catch(() => {});
  } finally {
    await publish();
  }
}

async function finish(id) {
  const job = state.jobs[id];
  if (!job || job.ended) return;
  job.ended = true;
  await Promise.all(job.tabs.map(clearTabIndicators));
  for (const [request, entry] of Object.entries(state.requests)) if (entry.action.job === id) delete state.requests[request];
  if (!state.keepTabs) await closeOwned(job);
  else for (const tab of job.tabs) await navigationRules(tab);
  await publish();
}

async function closeOwned(job) {
  for (const id of job.tabs) {
    observed.delete(id);
    await clearTabIndicators(id);
    const tab = await ownedTab(job, id).catch(() => null);
    if (tab) await chrome.tabs.remove(id).catch(() => {});
    await navigationRules(id).catch(() => {});
  }
  job.tabs = [];
}

chrome.tabs.onRemoved.addListener(id => {
  void ready.then(() => enqueue(async () => {
    observed.delete(id);
    await clearTabIndicators(id);
    const owner = Object.values(state.jobs).find(job => job.tabs.includes(id));
    if (owner) {
      owner.tabs = owner.tabs.filter(tab => tab !== id);
      await navigationRules(id);
      await publish();
    }
  }));
});

chrome.tabs.onUpdated.addListener((id, change) => {
  if (change.groupId === undefined && change.status !== 'complete') return;
  const owner = Object.values(state.jobs).find(job => job.tabs.includes(id));
  if (owner && change.groupId !== undefined && owner.group !== change.groupId) void clearTabIndicators(id);
  void ready.then(() => enqueue(async () => {
    const job = Object.values(state.jobs).find(item => item.tabs.includes(id));
    if (!job) return;
    if (change.groupId !== undefined && job.group !== change.groupId) await releaseTab(job, id);
    else if (change.status === 'complete') await refreshTabIndicators(job, id);
  }));
});

chrome.alarms.onAlarm.addListener(() => { void ready.then(() => { if (state.enabled && !port) connect(); }); });
chrome.runtime.onInstalled.addListener(() => { void ready; });
chrome.runtime.onStartup.addListener(() => { void ready; });

chrome.runtime.onMessage.addListener((message, sender, send) => {
  if (sender.url !== chrome.runtime.getURL('panel.html')) return false;
  ready.then(() => enqueue(async () => {
    if (message.kind === 'connection') {
      state.enabled = message.enabled === true;
      await chrome.storage.local.set({ enabled: state.enabled });
      if (state.enabled) connect();
      else {
        clearTimeout(timer);
        port?.disconnect();
        port = undefined;
        disconnected();
        for (const job of Object.values(state.jobs)) {
          for (const tab of job.tabs) await navigationRules(tab);
        }
      }
    } else if (message.kind === 'keep-tabs') {
      state.keepTabs = message.enabled === true;
      await chrome.storage.local.set({ keepTabs: state.keepTabs });
    } else if (message.kind === 'page-cues') {
      state.pageCues = message.enabled === true;
      await chrome.storage.local.set({ pageCues: state.pageCues });
      if (!state.pageCues) for (const id of cuePorts.keys()) disconnectCue(id);
      else for (const job of Object.values(state.jobs)) for (const id of job.tabs) await refreshTabIndicators(job, id);
    } else if (message.kind === 'decide') {
      await decide(message.id, message.approved);
    } else {
      const job = state.jobs[message.id];
      if (!job) throw new Error('This job has no browser tabs.');
      if (message.kind === 'focus') {
        const tab = await ownedTab(job, job.tabs[0]);
        await chrome.tabGroups.update(job.group, { collapsed: false });
        await chrome.windows.update(tab.windowId, { focused: true });
        await chrome.tabs.update(tab.id, { active: true });
      } else if (message.kind === 'pause' && !job.ended && job.status !== 'stopped') {
        job.status = job.status === 'paused' ? 'active' : 'paused';
        for (const id of job.tabs) await refreshTabIndicators(job, id);
      } else if (message.kind === 'revoke' && !job.ended && job.origins.includes(message.origin)) {
        job.origins = job.origins.filter(origin => origin !== message.origin);
        for (const id of job.tabs) {
          const tab = await ownedTab(job, id).catch(() => null);
          if (tab) {
            await navigationRules(id, job.origins);
            await refreshTabIndicators(job, id);
          }
        }
      } else if (message.kind === 'stop') {
        job.status = 'stopped';
        await Promise.all(job.tabs.map(clearTabIndicators));
        for (const [id, request] of Object.entries(state.requests)) if (request.action.job === message.id) await decide(id, false);
        if (!state.keepTabs) await closeOwned(job);
        else for (const tab of job.tabs) await navigationRules(tab);
      }
    }
    await publish();
  })).then(() => send({ ok: true }), error => send({ error: error.message }));
  return true;
});
