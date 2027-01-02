import { describe, expect, it } from 'vitest';
import { higgsfield, type Host } from '../src/index.js';
import { isHiggsfieldStatus } from '../src/hosts/higgsfield-command.js';

const host = (stdout: string, code = 0, stderr = ''): Host => ({
  platform: 'windows', http: async () => ({ status: 200, body: '', headers: {} }), secret: async () => null,
  run: async (command, args) => {
    expect(command).toBe('higgsfield');
    expect(args).toEqual(['account', 'status', '--json']);
    return { stdout, code, stderr };
  },
});

describe('Higgsfield usage', () => {
  it('reads a zero credit balance without exporting account identity', async () => {
    const result = await higgsfield.fetch(host('{"credits":0,"subscription_plan_type":"ultra","email":"private@example.test"}'), {});
    expect(result.money).toEqual([{ id: 'available_credits', label: 'Total available credits', amount: 0, currency: 'credits' }]);
    expect(result.notes).toEqual({ higgsfieldPromotionsUnavailable: true });
    expect(JSON.stringify(result)).not.toContain('private@example.test');
  });
  it.each(['{}', '{"credits":null}', '{"credits":-1}', 'invalid'])('rejects invalid credit data %s', async raw => {
    await expect(higgsfield.fetch(host(raw), {})).rejects.toThrow();
  });
  it('never includes a CLI error payload in the returned error', async () => {
    await expect(higgsfield.fetch(host('', 1, 'credential-value'), {})).rejects.not.toThrow('credential-value');
  });
  it('only permits the read-only status command', () => {
    expect(isHiggsfieldStatus('higgsfield', ['account', 'status', '--json'])).toBe(true);
    expect(isHiggsfieldStatus('higgsfield', ['generate', 'create', '--json'])).toBe(false);
    expect(isHiggsfieldStatus('higgsfield', ['account', 'status', '--json', '--help'])).toBe(false);
  });
  it('reports active offers from the website separately from CLI credits', async () => {
    const h = host('{"credits":12.5}');
    h.webSession = async () => ({ signedIn: true, complete: true, offers: [{ name: 'Example Unlimited\n7-day, 2K quality', starts: 'Jan 2, 2027', expires: 'Jan 9, 2027', status: 'Active' }] });
    const result = await higgsfield.fetch(h, { web: true });
    expect(result.money[0]?.amount).toBe(12.5);
    expect(result.notes).toMatchObject({ webSessions: { higgsfield: true }, higgsfieldOffersPartial: false,
      higgsfieldOffers: [{ name: 'Example Unlimited\n7-day, 2K quality', expires: 'Jan 9, 2027' }] });
  });
  it('marks a capped offer list as incomplete', async () => {
    const h = host('{"credits":1}');
    h.webSession = async () => ({ signedIn: true, complete: true, offers: Array.from({ length: 51 }, (_, i) => ({ name: `Model ${i}`, starts: 'Jan 1', expires: 'Jan 9', status: 'Active' })) });
    const result = await higgsfield.fetch(h, { web: true });
    expect(result.notes?.higgsfieldOffers).toHaveLength(50);
    expect(result.notes?.higgsfieldOffersPartial).toBe(true);
  });
  it.each(['signin', 'challenge', 'unread'])('preserves credits when website offers are %s', async reason => {
    const h = host('{"credits":12.5}'); h.webSession = async () => ({ signedIn: false, reason });
    const result = await higgsfield.fetch(h, { web: true });
    expect(result.money[0]?.amount).toBe(12.5);
    expect(result.notes).toEqual({ higgsfieldOffersState: reason });
  });
  it('treats an unreadable empty website response as unknown', async () => {
    const h = host('{"credits":12.5}'); h.webSession = async () => ({ signedIn: true, offers: null });
    expect((await higgsfield.fetch(h, { web: true })).notes).toEqual({ webSessions: { higgsfield: true }, higgsfieldOffersState: 'unread' });
  });
  it('keeps website offers visible when the CLI is unavailable', async () => {
    const h = host('');
    h.run = async () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); };
    h.webSession = async () => ({ signedIn: true, complete: true, offers: [{ name: 'Example', starts: 'Jan 2, 2027', expires: 'Jan 9, 2027', status: 'Active' }] });
    const result = await higgsfield.fetch(h, { web: true });
    expect(result.money).toEqual([]);
    expect(result.notes).toMatchObject({ higgsfieldCreditsError: 'Higgsfield CLI not found. Install it, then refresh.', higgsfieldOffers: [{ name: 'Example' }] });
  });
  it('does not misreport a timeout as a missing CLI', async () => {
    const h = host(''); h.run = async () => { throw new Error('timed out'); };
    await expect(higgsfield.fetch(h, {})).rejects.toThrow('Command failed');
  });
  it('reports a website challenge along with a CLI failure', async () => {
    const h = host(''); h.run = async () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); };
    h.webSession = async () => ({ signedIn: false, reason: 'challenge' });
    await expect(higgsfield.fetch(h, { web: true })).rejects.toThrow(/CLI not found.*Cloudflare/);
  });
});
