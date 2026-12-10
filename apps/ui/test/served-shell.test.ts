import { afterEach, describe, expect, it, vi } from 'vitest';
import { LedgerModel, type LedgerTransport } from '@augur/view-model';
import type { ResetEvent } from '@augur/core';
import { createBrowserShell, relayUrl, setRelayUrl } from '../src/shells/browser';
import { createServedShell } from '../src/shells/served';

const TOKEN = 'f'.repeat(64);
afterEach(() => { vi.unstubAllGlobals(); });

/** Page globals the served shell touches: the address, its history, local storage and a document that only listens. */
function page(hash = '', saved = '') {
  const store = new Map<string, string>(saved ? [['augur.webToken', saved]] : []);
  const replaced: string[] = [];
  vi.stubGlobal('location', { hash, pathname: '/', search: '' });
  vi.stubGlobal('history', { replaceState: (_s: unknown, _t: string, url: string) => { replaced.push(url); } });
  vi.stubGlobal('localStorage', { get length() { return store.size; }, key: (i: number) => [...store.keys()][i] ?? null, getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); }, removeItem: (k: string) => { store.delete(k); } });
  vi.stubGlobal('document', { addEventListener: () => undefined });
  return { store, replaced };
}

/** A response whose body the test feeds line by line and can end. */
function stream() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start(c) { controller = c; } });
  const enc = new TextEncoder();
  return { body, push: (m: unknown) => controller.enqueue(enc.encode(JSON.stringify(m) + '\n')), end: () => controller.close(), fail: () => controller.error(new Error('aborted')) };
}

describe('the browser relay', () => {
  it('can distinguish a saved relay from the page origin and will not follow provider request redirects', async () => {
    page();
    vi.stubGlobal('location', { hostname: 'phone.example', origin: 'https://phone.example' });
    const destination = 'https://relay.example';
    expect(relayUrl()).toBe('https://phone.example');
    expect(relayUrl('')).toBe('');
    setRelayUrl(destination);
    expect(relayUrl('')).toBe(destination);
    const fetcher = vi.fn(async () => Response.json({ status: 200, headers: {}, body: '{}' }));
    vi.stubGlobal('fetch', fetcher);
    const shell = createBrowserShell();
    const req = { url: 'https://openrouter.ai/api/v1/credits' };
    await shell.host.http(req);
    expect(fetcher).toHaveBeenCalledExactlyOnceWith(destination + '/fetch', expect.objectContaining({ redirect: 'error' }));
    setRelayUrl('not a URL');
    await expect(shell.host.http(req)).rejects.toThrow('Enter a valid relay address in settings.');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});

describe('the browser reset ledger', () => {
  it('keeps earlier entries when a later append runs out of storage', async () => {
    const { store } = page(), shell = createBrowserShell();
    const at = '2026-10-03T23:00:00.000Z';
    const first: ResetEvent = { v: 1, id: 'codex.weekly.' + at, kind: 'reset', provider: 'codex', meter: 'weekly', label: 'Weekly',
      at, since: '2026-10-03T22:00:00.000Z', usedBefore: 83, usedAfter: 0, resetsAtBefore: null, resetsAtAfter: null,
      windowSeconds: 604800, scheduled: false, earlySeconds: 0, atLimit: false, creditsBefore: null, creditsAfter: null, status: null, plan: null };
    await shell.appendResets([first]);
    const second = { ...first, id: first.id.replace('03T', '04T'), at: at.replace('03T', '04T') };
    const third = { ...first, id: first.id.replace('03T', '05T'), at: at.replace('03T', '05T') };
    localStorage.setItem = (key: string, value: string) => { if (key.endsWith(third.id)) throw new Error('Storage full'); store.set(key, value); };
    await expect(shell.appendResets([second, third])).rejects.toThrow('Storage full');
    store.set('augur.resets.bad', '{');
    expect(await shell.loadResets()).toEqual([first, second]);
  });
});

describe('the served shell', () => {
  it('streams ledger changes from the processed cursor and ignores ready and ping lines', async () => {
    page('', TOKEN); const s = stream();
    const fetcher = vi.fn(async () => new Response(s.body, { status: 200 })); vi.stubGlobal('fetch', fetcher);
    const changed = vi.fn(), closed = vi.fn();
    const watch = await createServedShell().watchLedger!('12', changed, closed);
    expect(fetcher.mock.calls[0]).toMatchObject(['/api/dispatch/changes?since=12', { headers: { Authorization: `Bearer ${TOKEN}` }, cache: 'no-store' }]);
    s.push({ t: 'ready', cursor: '99' }); s.push({ t: 'ping' });
    s.push({ t: 'change', change: { cursor: '13', channel: 'jobs' } });
    await vi.waitFor(() => expect(changed).toHaveBeenCalledExactlyOnceWith('13'));
    expect(closed).not.toHaveBeenCalled();
    watch.close(); s.end();
    await new Promise(resolve => setTimeout(resolve, 0)); expect(closed).not.toHaveBeenCalled();
  });

  it.each(['refused', 'dropped'])('falls back to polling after a %s ledger stream and resumes from its last cursor', async mode => {
    page('', TOKEN); const s = stream(); let offline = mode === 'refused';
    const cursors: string[] = [], openings: string[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (url.startsWith('/api/dispatch/changes')) { openings.push(url); return offline ? new Response('', { status: 503 }) : new Response(s.body); }
      const { method, params } = JSON.parse(init.body as string);
      if (method === 'ledger_changes') { cursors.push(params.since); return Response.json({ result: { changes: [], cursor: mode === 'dropped' ? '43' : '7', more: false } }); }
      return Response.json({ result: method === 'ledger_list' ? { jobs: [], next: null } : method === 'ledger_counts' ? {} : [] });
    });
    const shell = createServedShell(), model = new LedgerModel();
    const transport = { call: shell.ledgerCall!, watch: shell.watchLedger! } as LedgerTransport;
    await model.start(transport);
    if (mode === 'dropped') {
      s.push({ t: 'ready', cursor: '99' }); s.push({ t: 'change', change: { cursor: '42', channel: 'jobs' } });
      await vi.waitFor(() => expect(model.cursor).toBe('42'));
      s.end(); await new Promise(resolve => setTimeout(resolve, 0)); offline = true;
      await model.poll(transport);
      expect(cursors).toEqual(['42']); expect(openings.at(-1)).toBe('/api/dispatch/changes?since=42');
    } else {
      expect(cursors).toEqual(['0']); await model.poll(transport);
      expect(cursors).toEqual(['0', '7']); expect(openings.at(-1)).toBe('/api/dispatch/changes?since=7');
    }
    model.stop();
  });

  it('posts ledger calls with the web token and reports a failed poll', async () => {
    page('', TOKEN);
    const fetcher = vi.fn(async () => Response.json({ result: { changes: [], cursor: '12', more: false } }));
    vi.stubGlobal('fetch', fetcher);
    const shell = createServedShell();
    expect(await shell.ledgerCall!('ledger_changes', { since: '11' })).toMatchObject({ cursor: '12' });
    expect(fetcher.mock.calls[0]).toMatchObject(['/api/dispatch', { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}` }, body: JSON.stringify({ method: 'ledger_changes', params: { since: '11' } }) }]);
    fetcher.mockResolvedValueOnce(Response.json({ error: 'The ledger is offline.' }, { status: 503 }));
    await expect(shell.ledgerCall!('ledger_changes', { since: '12' })).rejects.toThrow('offline');
    expect(shell.watchLedger).toBeTypeOf('function');
  });
  it('keeps the token from the link, removes it from the address, and sends it only as a header', async () => {
    const { store, replaced } = page(`#token=${TOKEN}`);
    const s = stream(), seen: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      seen.push({ url, init });
      if (url === '/api/watch') return new Response(s.body, { status: 200 });
      return Response.json({ result: 'dismissed' });
    });
    const shell = createServedShell();
    expect(shell.served).toBe(true);
    expect(shell.kind).toBe('desktop');
    expect(store.get('augur.webToken')).toBe(TOKEN);
    expect(replaced).toEqual(['/']);
    const lines: Array<Record<string, unknown>> = [];
    const link = await shell.engineLink!((l) => lines.push(JSON.parse(l) as Record<string, unknown>));
    expect(seen[0]!.url).toBe('/api/watch');
    expect((seen[0]!.init.headers as Record<string, string>).Authorization).toBe(`Bearer ${TOKEN}`);
    s.push({ t: 'ready', state: { config: {} } });
    await vi.waitFor(() => expect(lines).toContainEqual({ t: 'ready', state: { config: {} } }));
    await link.send(JSON.stringify({ t: 'call', id: 7, method: 'dismiss', args: [['a']] }));
    expect(seen[1]!.url).toBe('/api/call');
    expect(JSON.parse(seen[1]!.init.body as string)).toEqual({ method: 'dismiss', args: [['a']] });
    expect(lines).toContainEqual({ t: 'result', id: 7, result: 'dismissed' });
    s.end();
    await vi.waitFor(() => expect(lines).toContainEqual({ t: 'exit' }));
  });

  it('turns an error answer into a failed call, and a refused token into a cleared token and a restart', async () => {
    const { store } = page('', TOKEN);
    const s = stream();
    let callStatus = 400;
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      // A real fetch ends its body when the page aborts it.
      if (url === '/api/watch') { init.signal?.addEventListener('abort', () => s.fail()); return new Response(s.body, { status: 200 }); }
      return callStatus === 401 ? new Response('{}', { status: 401 }) : Response.json({ error: 'Unknown engine command start' }, { status: 400 });
    });
    const lines: Array<Record<string, unknown>> = [];
    const link = await createServedShell().engineLink!((l) => lines.push(JSON.parse(l) as Record<string, unknown>));
    await link.send(JSON.stringify({ t: 'call', id: 1, method: 'start', args: [] }));
    expect(lines).toContainEqual({ t: 'result', id: 1, error: 'Unknown engine command start' });
    callStatus = 401;
    await link.send(JSON.stringify({ t: 'call', id: 2, method: 'dismiss', args: [] }));
    expect(lines).toContainEqual({ t: 'result', id: 2, error: 'The web token was refused. Enter the current one.' });
    expect(store.has('augur.webToken')).toBe(false);
    await vi.waitFor(() => expect(lines.filter((l) => l.t === 'exit')).toHaveLength(1));
  });

  it('says to wait when too many wrong tokens were tried', async () => {
    page('', TOKEN);
    vi.stubGlobal('fetch', async () => new Response('', { status: 429 }));
    await expect(createServedShell().engineLink!(() => undefined)).rejects.toThrow(/Too many wrong tokens/);
  });
});
