import type { Host, ProviderPlugin } from '../types.js';

async function readStatus(host: Host): Promise<{ credits: number; plan: string | null }> {
  if (!host.run) throw new Error('Higgsfield CLI not found. Install it, then refresh.');
  let result: Awaited<ReturnType<NonNullable<Host['run']>>>;
  try { result = await host.run('higgsfield', ['account', 'status', '--json'], 15000); }
  catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') throw new Error('Higgsfield CLI not found. Install it, then refresh.');
    throw new Error('Command failed');
  }
  if (result.code !== 0) {
    if (/not authenticated|not signed in|session expired/i.test(result.stderr)) throw new Error('Not signed in.');
    throw new Error('Command failed');
  }
  let data: Record<string, unknown>;
  try { data = JSON.parse(result.stdout); } catch { throw new Error('No credit balance to show: the Higgsfield CLI returned an account status the dashboard could not read. Refresh to request it again.'); }
  if (!data || typeof data.credits !== 'number' || !Number.isFinite(data.credits) || data.credits < 0) {
    throw new Error('No credit balance to show: the Higgsfield CLI returned an account status the dashboard could not read. Refresh to request it again.');
  }
  return { credits: data.credits, plan: typeof data.subscription_plan_type === 'string' ? data.subscription_plan_type : null };
}

export const higgsfield: ProviderPlugin = {
  id: 'higgsfield', name: 'Higgsfield', needsLocalLogin: true,
  links: { usage: 'https://higgsfield.ai/me/settings/subscription' }, fields: [
    { key: 'web', label: 'Show unlimited offers from Higgsfield website', kind: 'toggle', help: 'Shows active unlimited model offers, with conditions and expiration, from the Higgsfield website account signed in through Augur. The Higgsfield CLI signs in separately, so use the same account for both.' },
    { key: 'signin', label: 'Sign in to Higgsfield website', kind: 'signin', site: 'higgsfield', help: "Opens Higgsfield's subscription page in an Augur window. Sign in with the same account you use for the Higgsfield CLI." },
  ],
  detect: async host => { try { await readStatus(host); return true; } catch { return false; } },
  async fetch(host, settings, options) {
    let data: Awaited<ReturnType<typeof readStatus>> | null = null;
    let creditError: Error | null = null;
    try { data = await readStatus(host); } catch (error) { creditError = error instanceof Error ? error : new Error('Command failed'); }
    const web = settings.web === true && host.webSession ? await host.webSession('higgsfield', { fresh: options?.force === true }).catch(() => null) : null;
    const validOffers = web?.signedIn === true && Array.isArray(web.offers) ? web.offers.filter((offer: unknown) => {
      if (!offer || typeof offer !== 'object') return false;
      const row = offer as Record<string, unknown>;
      return typeof row.name === 'string' && typeof row.starts === 'string' && typeof row.expires === 'string' && typeof row.status === 'string' && row.status.toLowerCase() === 'active';
    }) : [];
    const offers = validOffers.slice(0, 50).map((offer: { name: string; starts: string; expires: string }) => ({ name: offer.name.slice(0, 240), starts: offer.starts.slice(0, 240), expires: offer.expires.slice(0, 240) }));
    const reason = web?.reason === 'challenge' || web?.reason === 'signin' ? web.reason : 'unread';
    if (!data && web?.signedIn !== true) {
      const message = creditError?.message ?? 'Command failed';
      if (settings.web !== true) throw new Error(message);
      const webError = reason === 'challenge' ? 'Website offers unknown: Cloudflare is asking for a check. Open the Higgsfield subscription page in Augur and complete it.'
        : reason === 'signin' ? 'Website offers unknown: the Higgsfield website is signed out. Sign in with the same account you use for the Higgsfield CLI.'
        : 'The Higgsfield CLI does not report free-model promotions for your account. Check Higgsfield for current offers.';
      throw new Error(`${message} ${webError}`);
    }
    const notes = web?.signedIn === true && offers.length ? { webSessions: { higgsfield: true }, higgsfieldOffers: offers, higgsfieldOffersPartial: web.complete !== true || validOffers.length > offers.length }
        : web?.signedIn === true ? { webSessions: { higgsfield: true }, higgsfieldOffersState: 'unread' }
        : settings.web === true ? { higgsfieldOffersState: reason } : { higgsfieldPromotionsUnavailable: true };
    return { plan: data?.plan ?? null, meters: [], money: data ? [{ id: 'available_credits', label: 'Total available credits', amount: data.credits, currency: 'credits' }] : [],
      notes: { ...notes, ...(creditError ? { higgsfieldCreditsError: creditError.message } : {}) } };
  },
};
