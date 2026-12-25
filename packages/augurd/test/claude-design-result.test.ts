import { describe, expect, it, vi } from 'vitest';
import { designAccount, designResult } from '../src/adapters/claude-design.js';
import { readClaudeDesignResult } from '../src/claude-design-result.js';

const sessionId = '11111111-1111-4111-8111-111111111111';
const auth = { loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty',
  email: 'synthetic@example.test', orgId: '22222222-2222-4222-8222-222222222222' };
const account = designAccount(auth)!;
const url = 'https://claude.ai/artifact/example-design-canvas';
const prefix = 'mcp__claude-artifacts__';
const assistant = (content: unknown, usage?: object) => ({ type: 'assistant' as const, uuid: 'message', session_id: sessionId,
  parent_tool_use_id: null, parent_agent_id: null, message: { id: 'assistant-id', content, usage } });
const user = (content: unknown) => ({ type: 'user' as const, uuid: 'result', session_id: sessionId,
  parent_tool_use_id: null, parent_agent_id: null, message: { content } });
const toolCall = (id: string, name: string, input: object) => ({ type: 'tool_use', id, name: prefix + name, input });
const result = (id: string, data: object, isError = false) => user([{ type: 'tool_result', tool_use_id: id, is_error: isError,
  content: [{ type: 'text', text: JSON.stringify(data) }] }]);
const publication = { slug: 'opaque-provider-slug', version: 'published-v2', url: url + '?viewer=private', folder_audience: 'owner', own_file_count: 2 };
const draft = [
  assistant([toolCall('list', 'list_types', {}), toolCall('create', 'create_from_type', { slug: 'template' })]),
  result('list', { types: [{ slug: 'template', title: 'Design', url: 'https://claude.ai/artifact/unrelated-url' }] }),
  result('create', { slug: publication.slug, version: 'draft-v1', url }),
];
const publish = assistant([toolCall('publish', 'publish_files', { slug: publication.slug, base_version: 'draft-v1', files: [{ path: 'manifest' }, { path: 'artboard' }] })],
  { input_tokens: 5, output_tokens: 8, cache_read_input_tokens: 9 });
const input = { sessionId, account, cwd: 'synthetic-design-workspace' };

describe('native Claude Design receipt', () => {
  it('accepts the private published version, drops viewer parameters, and deduplicates token usage', () => {
    expect(designResult([...draft, publish, publish, result('publish', publication)], sessionId)).toEqual({
      receipt: { url, version: 'published-v2', files: 2 },
      usage: { inputTokens: 14, outputTokens: 8, cachedReadTokens: 9, cachedWriteTokens: 0, source: 'reported' },
    });
  });

  it('accepts direct Design creation after a canvas manifest and artboards are published', () => {
    const create = [assistant([toolCall('create', 'create_from_type', { slug: 'opaque-template' })]), result('create', {
      slug: publication.slug, version: 'draft-v1', url, type: { slug: 'opaque-template' },
      files: ['artifact-type/reference/design-system-components.md', 'artifact-type/zoom-edit-1.json', 'index.html'],
    })];
    const files = [{ as: 'project/canvas.json' }, ...Array.from({ length: 12 }, (_, index) => ({ as: `project/Board-${index + 1}.dc.html` }))];
    const publishDirect = (entries: object[]) => assistant([toolCall('publish', 'publish_files', {
      slug: publication.slug, base_version: 'draft-v1', files: entries,
    })]);
    const receipt = result('publish', { ...publication, own_file_count: 13 });
    expect(designResult([...create, publishDirect(files), receipt], sessionId).receipt)
      .toEqual({ url, version: publication.version, files: 13 });
    expect(designResult([...create, publishDirect(files.slice(1)), receipt], sessionId).receipt).toBeNull();
    expect(designResult([...create, publishDirect([{ as: 'project/canvas.json' }, { as: 'project/../bad.dc.html' }]), receipt], sessionId).receipt).toBeNull();
    const otherTemplate = result('create', { slug: publication.slug, version: 'draft-v1', url, type: { slug: 'opaque-template' }, files: ['index.html'] });
    expect(designResult([create[0]!, otherTemplate, publishDirect(files), receipt], sessionId).receipt).toBeNull();
  });

  it('rejects empty, unrelated, public, stale, and failed receipts', () => {
    const answers = [
      draft,
      [...draft, assistant([{ type: 'text', text: url }])],
      [...draft, publish, result('other', publication)],
      [...draft, publish, result('publish', { ...publication, own_file_count: 0 })],
      [...draft, publish, result('publish', { ...publication, folder_audience: 'organization' })],
      [...draft, publish, result('publish', { ...publication, url: 'https://example.test/artifact/example-design-canvas' })],
      [...draft, publish, result('publish', { ...publication, version: 'draft-v1' })],
      [...draft, publish, result('publish', publication, true)],
      [...draft, publish, { ...result('publish', publication), session_id: 'another-session' }],
      [...draft, publish, { ...result('publish', publication), parent_agent_id: 'another-agent' }],
    ];
    for (const transcript of answers) expect(designResult(transcript, sessionId).receipt).toBeNull();
  });

  it('reads only the requested native session and exposes permission and stopped states', async () => {
    const messages = vi.fn(async () => [...draft, publish, result('publish', publication)]);
    const session = { cwd: input.cwd, kind: 'background', sessionId, state: 'blocked', waitingFor: 'permission prompt' };
    const reader = { auth: vi.fn(async () => auth), sessions: vi.fn(async () => [session]), messages, realDirectory: (cwd: string) => cwd };
    await expect(readClaudeDesignResult(input, {}, reader)).resolves.toEqual({ sessionId, state: 'waiting_for_permission' });
    expect(messages).not.toHaveBeenCalled();
    session.state = 'stopped';
    await expect(readClaudeDesignResult(input, {}, { ...reader, messages: async () => draft })).resolves.toEqual({ sessionId, state: 'stopped' });
    await expect(readClaudeDesignResult(input, {}, reader)).resolves.toMatchObject({ sessionId, state: 'published', artifact: { url } });
    expect(messages).toHaveBeenCalledWith(sessionId, input.cwd);
    await expect(readClaudeDesignResult({ ...input, cwd: 'different-workspace' }, {}, reader)).rejects.toThrow('could not be confirmed');
  });

  it('does not read sessions on the wrong account and withholds a result if the account changes', async () => {
    const sessions = vi.fn(async () => [{ cwd: input.cwd, kind: 'background', sessionId, state: 'done' }]);
    const messages = vi.fn(async () => [...draft, publish, result('publish', publication)]);
    const wrong = { ...auth, email: 'different@example.test' };
    const reader = { auth: vi.fn(async () => wrong), sessions, messages, realDirectory: (cwd: string) => cwd };
    await expect(readClaudeDesignResult(input, {}, reader)).rejects.toThrow('does not match');
    expect(sessions).not.toHaveBeenCalled();
    await expect(readClaudeDesignResult(input, {}, { ...reader, auth: vi.fn().mockResolvedValueOnce(auth).mockResolvedValueOnce(wrong) }))
      .rejects.toThrow('changed');
    expect(designAccount({ ...auth, authMethod: 'api_key' })).toBeNull();
  });
});
