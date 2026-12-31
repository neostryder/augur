import type { ProviderPlugin, Meter } from '../types.js';
import { json, obj, num, round, iso, windowKind } from '../util.js';

/** `grok models` prints one model per line, after a * or a -. */
export function parseGrokModels(text: string): Array<{ id: string }> {
  return [...text.matchAll(/^\s*[*-]\s+([A-Za-z0-9][\w.-]*)/gm)].map(m => ({ id: m[1]! }));
}

/** Builds the Grok Bot usage bar from the fields the cursor.com script reports. The bar is marked inactive so that it does not count against the Grok CLI's remaining headroom when Augur picks models. */
export function grokBotMeter(status: unknown): Meter | null {
  const s = obj(status), used = num(s.usagePercent);
  if (used === null || s.hasLimit !== true) return null;
  const end = iso(s.resetsAt), seconds = (Date.parse(String(s.resetsAt)) - Date.parse(String(s.periodStart))) / 1000;
  return { id: 'grokbot_scoped', label: TEXT.meter, usedPct: round(used), resetsAt: end, active: false,
    windowSeconds: Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds) : null, windowKind: 'weekly',
    detail: s.doubled === true ? TEXT.doubled : null };
}

const TEXT = {
  toggle: 'Read the Grok Bot limit from cursor.com',
  toggleHelp: 'Shows how much of the weekly Grok Bot limit is used and when it resets, read from the cursor.com usage page. Sign in once below with the account Grok Bot uses.',
  signin: 'Grok Build account',
  signinHelp: 'Sign in to cursor.com once with the account Grok Bot uses so Augur can read its weekly limit. This is your Grok Build account, formerly a Cursor account.',
  meter: 'Weekly Grok Bot limit',
  doubled: 'Doubled for holiday',
};

export const grok: ProviderPlugin = {
  id: 'grok', color: { light: '#4a3aa7', dark: '#9085e9' }, name: 'SpaceXSI', needsLocalLogin: true, labelPrefix: 'xai',
  links: { usage: 'https://grok.com/?_s=usage', status: 'https://status.x.ai/' },
  fields: [
    { key: 'web', label: TEXT.toggle, kind: 'toggle', help: TEXT.toggleHelp },
    { key: 'signin', label: TEXT.signin, kind: 'signin', site: 'grokbot', help: TEXT.signinHelp },
  ],
  detect: async host => !!(await host.readHomeFile?.('.grok/auth.json')),
  async fetch(host, settings, options) {
    const load = async () => {
      const text = await host.readHomeFile?.('.grok/auth.json');
      if (!text) throw new Error('Not signed in. Sign in to the Grok CLI on this computer.');
      return obj(Object.values(obj(JSON.parse(text)))[0]);
    };
    let auth = await load();
    if (!auth.expires_at || Date.parse(auth.expires_at) <= (host.now?.() ?? new Date()).getTime() + 120000) {
      if (!host.run) throw new Error('The Grok login expired. Open the Grok CLI once to renew it.');
      await host.run('grok', ['models'], 60000);
      auth = await load();
    }
    const data = obj(await json(host, { url: 'https://cli-chat-proxy.grok.com/v1/billing?format=credits', headers: { Authorization: `Bearer ${auth.key}` } }));
    const c = obj(data.config), period = obj(c.currentPeriod);
    const seconds = (Date.parse(period.end) - Date.parse(period.start)) / 1000;
    const kind = windowKind(Number.isFinite(seconds) ? seconds : null);
    const weekly = kind === 'weekly' || period.type === 'USAGE_PERIOD_TYPE_WEEKLY';
    const products = Array.isArray(c.productUsage) ? c.productUsage.map(obj) : [];
    const omittedWeeklyZero = !Object.hasOwn(c, 'creditUsagePercent')
      && c.isUnifiedBillingUser === true
      && period.type === 'USAGE_PERIOD_TYPE_WEEKLY' && kind === 'weekly'
      && period.start === c.billingPeriodStart && period.end === c.billingPeriodEnd
      && obj(c.onDemandCap).val === 0 && obj(c.onDemandUsed).val === 0
      && (c.productUsage === undefined || (Array.isArray(c.productUsage) && products.length === 0));
    const meters: Meter[] = [{ id: 'supergrok', label: `${weekly ? 'Weekly' : 'Monthly'} SuperGrok limit`, usedPct: omittedWeeklyZero ? 0 : round(num(c.creditUsagePercent)),
      resetsAt: iso(period.end), windowSeconds: Number.isFinite(seconds) ? seconds : null, windowKind: weekly ? 'weekly' : 'monthly',
      detail: products.filter(p => num(p.usagePercent) !== null).map(p => `${p.product} ${p.usagePercent}%`).join(', ') || null }];
    if (products.length > 1) for (const p of products) meters.push({ id: `product_${String(p.product ?? '').toLowerCase()}`, label: String(p.product ?? ''),
      usedPct: round(num(p.usagePercent)), resetsAt: iso(period.end), windowSeconds: seconds, windowKind: weekly ? 'weekly' : 'monthly' });
    const money = [{ id: 'prepaid', label: 'Extra usage credits', amount: round((num(obj(c.prepaidBalance).val) ?? 0) / 100, 2), currency: 'USD' }];
    const cap = num(obj(c.onDemandCap).val);
    if (cap) money.push({ id: 'ondemand', label: 'On-demand used', amount: round((num(obj(c.onDemandUsed).val) ?? 0) / 100, 2), currency: 'USD', total: round(cap / 100, 2) } as typeof money[number]);
    if (settings?.web !== true || !host.webSession) return { meters, money, plan: 'SuperGrok' };
    // The SuperGrok reading from the CLI is already complete at this point, so a cursor.com failure only leaves out the Grok Bot bar.
    const web = await host.webSession('grokbot', { fresh: options?.force === true }).catch(() => null);
    let notes: Record<string, unknown> | undefined;
    if (web?.signedIn === false) {
      if (web.reason === 'challenge') notes = { grokBotChallenge: true };
      else if (web.reason === 'signin') notes = { grokBotSignIn: true };
    } else if (web?.signedIn === true) {
      const meter = grokBotMeter(web.status);
      if (meter) meters.push(meter);
      notes = { webSessions: { grokbot: true } };
    }
    return { meters, money, plan: 'SuperGrok', ...(notes ? { notes } : {}) };
  },
  async listModels(host) {
    if (!host.run) return [];
    const out = await host.run('grok', ['models'], 60000);
    if (out.code !== 0) throw new Error('The Grok CLI could not list its models.');
    return parseGrokModels(out.stdout);
  }
};
