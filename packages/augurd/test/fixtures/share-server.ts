import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ShareGrant, ShareRequest, ShareStatus } from '@augur/dispatch-protocol';

type Grant = ShareGrant & Partial<Pick<ShareStatus, 'state' | 'serving' | 'detail'>>;

export async function fakeShareServer() {
  const invites = new Set<string>();
  const key = randomUUID(), clientId = randomUUID(), clientSecret = randomUUID();
  const person = 'Share member';
  let device = '', url = '';
  const requests: ShareRequest[] = [];
  const state = {
    grants: [{ id: 'chat', kind: 'role', class: 'low', state: 'ready', serving: 'primary' }] as Grant[],
    models: [] as Array<{ id: string; endpoint: string }>,
    requests, revoked: false, paused: false, backup: false, access: true,
    usage: undefined as unknown,
    jobError: null as { status: number; code?: string } | null,
    redeemed: 0, deletes: 0, reads: 0,
    calls: [] as Array<{ path: string; model: string; priority?: string; access: boolean }>,
  };
  const json = (res: ServerResponse, status: number, value: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(value));
  };
  const bytes = async (req: IncomingMessage) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    return Buffer.concat(chunks);
  };
  const body = async (req: IncomingMessage): Promise<Record<string, string>> => JSON.parse((await bytes(req)).toString('utf8')) as Record<string, string>;
  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const path = req.url ?? '';
    const access = req.headers['cf-access-client-id'] === clientId && req.headers['cf-access-client-secret'] === clientSecret;
    if (path === '/v1/cogitator/share/redeem' && req.method === 'POST') {
      const input = await body(req);
      if (req.headers.authorization || access || !input.code || !invites.delete(input.code)) return json(res, 400, { error: { code: 'invalid_invite' } });
      state.redeemed++;
      state.revoked = false;
      device = input.device ?? '';
      return json(res, 200, { cogitator_share: 2, url, person, device, key, access: state.access ? { client_id: clientId, client_secret: clientSecret } : null, grants: state.grants });
    }
    if (req.headers.authorization !== 'Bearer ' + key || (state.access && !access) || state.revoked) return json(res, 401, { error: { code: 'device_revoked' } });
    if (path === '/v1/cogitator/share/me' && req.method === 'DELETE') {
      state.deletes++;
      state.revoked = true;
      res.writeHead(204).end();
      return;
    }
    if (state.paused) return json(res, 503, { error: { code: 'share_paused' } });
    if (path === '/v1/cogitator/share/me') {
      state.reads++;
      const status = state.grants.map(({ id, kind, state = 'ready', serving = 'primary', detail = '' }) => ({ id, kind, state, serving, detail }));
      const grants = state.grants.map(({ id, kind, class: priority }) => ({ id, kind, class: priority }));
      return json(res, 200, { person, device, grants, status, usage: state.usage });
    }
    if (path === '/v1/cogitator/capabilities') {
      return json(res, 200, { schema: 1, roles: state.grants.filter(grant => grant.kind === 'role').map(grant => ({ id: grant.id })), models: state.models, media: [] });
    }
    if (path === '/v1/cogitator/share/requests') {
      if (req.method === 'GET') return json(res, 200, { requests: requests.map(({ ownerNote, ...request }) => ({ ...request, owner_note: ownerNote ?? null })) });
      const input = await body(req);
      const request: ShareRequest = { id: randomUUID(), want: input.want ?? '', state: 'pending', ...(input.note ? { note: input.note } : {}) };
      requests.push(request);
      return json(res, 201, request);
    }
    const input = req.headers['content-type']?.startsWith('multipart/form-data')
      ? Object.fromEntries([...(await new Response(new Uint8Array(await bytes(req)), { headers: { 'content-type': req.headers['content-type'] } }).formData())].filter(([, value]) => typeof value === 'string')) as Record<string, string>
      : await body(req);
    const model = input.model ?? '';
    const priority = req.headers['x-cogitator-class'];
    state.calls.push({ path, model, access, ...(typeof priority === 'string' ? { priority } : {}) });
    if (state.jobError) return json(res, state.jobError.status, { error: { code: state.jobError.code } });
    if (!state.grants.some(grant => grant.id === model)) return json(res, 403, { error: { code: 'model_not_shared', message: key + clientSecret } });
    if (state.backup) res.setHeader('x-cogitator-degraded', 'true');
    if (path === '/v1/chat/completions') return json(res, 200, { choices: [{ message: { content: 'shared reply' } }] });
    if (path === '/v1/embeddings') return json(res, 200, { data: [{ embedding: [1, 2, 3] }] });
    if (path === '/v1/audio/transcriptions') return json(res, 200, { text: 'shared transcript' });
    if (path === '/v1/audio/speech') { res.writeHead(200, { 'content-type': 'audio/wav' }); res.end(Buffer.from('RIFF\x04\x00\x00\x00WAVE', 'ascii')); return; }
    if (path === '/v1/images/generations') return json(res, 200, { data: [{ b64_json: 'aW1hZ2U=' }] });
    json(res, 404, {});
  };
  const server = createServer((req, res) => { void handle(req, res).catch(() => json(res, 500, {})); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('The fake share server did not get a port.');
  url = 'http://127.0.0.1:' + address.port;
  const invite = (hostOnly = false) => {
    const code = 'cgs1.' + Buffer.from(hostOnly ? new URL(url).host : url).toString('base64url') + '.' + randomUUID();
    invites.add(code);
    return code;
  };
  return { url, state, invite, credentials: { key, clientId, clientSecret }, close: () => new Promise<void>(resolve => server.close(() => resolve())) };
}
