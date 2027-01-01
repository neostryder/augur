export function site(value) {
  const url = new URL(value);
  const local = ['localhost', '127.0.0.1'].includes(url.hostname);
  if (url.username || url.password || url.hostname.includes('*') ||
      (url.protocol !== 'https:' && !(local && url.protocol === 'http:'))) {
    throw new Error('Use HTTPS, or HTTP for a local development site.');
  }
  return { url: url.href, origin: url.origin, permission: `${url.protocol}//${url.hostname}/*` };
}

export const blanketPermission = 'https://*/*';

export function readPolicy(policy, origin, schedule) {
  const rule = policy.rules[origin];
  if (rule === 'deny') return rule;
  if (schedule && policy.schedules?.[schedule]?.origins.includes(origin)) return 'allow';
  return rule ?? (origin.startsWith('https://') ? policy.default : 'ask');
}

export function updateReadPolicy(policy, { origin, rule, schedule }) {
  if (schedule) {
    if (!/^[a-f0-9]{64}$/.test(schedule.id) || (rule !== 'allow' && rule !== null)) throw new TypeError();
    const key = site(origin).origin;
    const schedules = { ...policy.schedules };
    const previous = schedules[schedule.id];
    const origins = new Set(previous?.origins);
    if (rule === 'allow') origins.add(key);
    else origins.delete(key);
    if (origins.size) schedules[schedule.id] = { name: schedule.name ?? previous?.name, origins: [...origins] };
    else delete schedules[schedule.id];
    return { ...policy, schedules };
  }
  if (origin === undefined) {
    if (rule !== 'allow' && rule !== 'ask') throw new TypeError();
    return { ...policy, default: rule };
  }
  if (rule !== 'allow' && rule !== 'deny' && rule !== null) throw new TypeError();
  const key = site(origin).origin;
  const rules = { ...policy.rules };
  if (rule === null) delete rules[key];
  else rules[key] = rule;
  return { ...policy, rules };
}

export function captureVisiblePage(expectedOrigin, interaction) {
  if (location.origin !== expectedOrigin) return null;
  const enabled = node => node.isConnected && node.getClientRects().length && !node.disabled &&
    !node.closest('[inert], [aria-hidden="true"]') && getComputedStyle(node).visibility === 'visible';
  const labelOf = node => (node.getAttribute('aria-label') || [...(node.labels ?? [])].map(label => label.innerText).join(' ') ||
    node.innerText || node.getAttribute('placeholder') || '').trim().slice(0, 150);
  const kindOf = node => {
    if (node instanceof HTMLButtonElement) {
      const target = node.getAttribute('formtarget') ?? node.form?.getAttribute('target');
      return (node.form && node.type !== 'button') || (target && target !== '_self') ? null : 'press';
    }
    if (!(node instanceof HTMLTextAreaElement) && !(node instanceof HTMLInputElement && ['text', 'search', 'url'].includes(node.type))) return null;
    if (node.readOnly || /password|passcode|captcha|security.?code|verif|token|credit|cc-|card|one-time/i.test(
      [node.name, node.id, node.autocomplete, labelOf(node)].join(' '),
    )) return null;
    return 'fill';
  };
  if (interaction) {
    const entry = globalThis.augurDocumentControls?.get(interaction.control);
    if (!entry || !enabled(entry.node) || kindOf(entry.node) !== interaction.kind || labelOf(entry.node) !== interaction.label ||
        (entry.destination !== undefined && entry.destination !== (entry.node.getAttribute('formaction') || entry.node.form?.action || location.href))) return null;
    if (interaction.preview) return globalThis.augurPageCues?.pointAt(entry.node) ?? false;
    if (interaction.kind === 'press') entry.node.click();
    else {
      const prototype = entry.node instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(prototype, 'value').set.call(entry.node, interaction.text);
      entry.node.dispatchEvent(new Event('input', { bubbles: true }));
      entry.node.dispatchEvent(new Event('change', { bubbles: true }));
    }
    return { changed: true };
  }
  const controls = [];
  const observed = new Map();
  for (const node of document.querySelectorAll('button,input,textarea')) {
    if (controls.length === 48) break;
    if (!enabled(node)) continue;
    const kind = kindOf(node);
    const label = labelOf(node);
    if (!kind || !label) continue;
    const control = crypto.randomUUID();
    const destination = kind === 'press' ? node.getAttribute('formaction') || node.form?.action || location.href : undefined;
    observed.set(control, { node, destination });
    controls.push({ control, label, kind });
  }
  globalThis.augurDocumentControls = observed;
  const text = document.body?.innerText ?? '';
  const links = [...document.links]
    .filter(link => link.getClientRects().length && link.textContent?.trim())
    .slice(0, 60)
    .map(link => ({ text: link.textContent.trim().slice(0, 150), href: link.href.slice(0, 300) }));
  return { title: document.title.slice(0, 200), origin: location.origin, text: text.slice(0, 18_000), links, controls };
}

export async function executeBrowserSiteCommand(expectedOrigin, command) {
  if (location.origin !== expectedOrigin) return false;
  if (command.type === 'request') {
    const url = new URL(command.path, location.origin);
    if (url.origin !== expectedOrigin) return false;
    const response = await fetch(url.href, {
      method: 'POST', mode: 'same-origin', credentials: 'same-origin', redirect: 'error',
      ...(command.body === undefined ? {} : { body: command.body, headers: { 'Content-Type': 'application/json' } }),
    });
    return response.ok;
  }
  const [node, duplicate] = document.querySelectorAll(command.selector);
  if (!node || duplicate || !node.getClientRects().length || node.disabled ||
      node.closest('[inert], [aria-hidden="true"]') || getComputedStyle(node).visibility !== 'visible') return false;
  const label = (node.getAttribute('aria-label') || [...(node.labels ?? [])].map(label => label.innerText).join(' ') ||
    node.innerText || node.getAttribute('placeholder') || '').trim();
  if (label !== command.label) return false;
  if (command.type === 'press' && node instanceof HTMLButtonElement && node.type === 'button') {
    node.click();
    return true;
  }
  const textInput = node instanceof HTMLInputElement && ['text', 'search', 'url'].includes(node.type);
  if (command.type !== 'fill' || (!textInput && !(node instanceof HTMLTextAreaElement)) || node.readOnly ||
      node.form?.querySelector('input[type="password"]') ||
      /password|passcode|captcha|security.?code|verif|token|credit|cc-|card|one-time/i.test([node.name, node.id, node.autocomplete, label].join(' '))) return false;
  const prototype = textInput ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
  Object.getOwnPropertyDescriptor(prototype, 'value').set.call(node, command.text);
  node.dispatchEvent(new Event('input', { bubbles: true }));
  node.dispatchEvent(new Event('change', { bubbles: true }));
  return true;
}
