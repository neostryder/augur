import { describe, expect, it } from 'vitest';
import { codexProviderAuth, codexProviderConfig, codexProviderProof } from '../src/codex-provider.js';
import { ClaudeResponsesStream, claudeResponses } from '../src/codex-responses.js';
import { GatewayStore } from '../src/gateway-store.js';

const fixture = {
  port: 8767, tier: 'internal', dailyUsd: 1, dailyRequests: 10, contextTokens: 8192, outputTokens: 512,
  routes: { sample: { wire: 'claude', upstreamModel: 'fixture', rate: { inputPerM: 2, outputPerM: 10 } } },
};

describe('Codex provider policy', () => {
  it('requires an explicit route, rejects an unbound rate, and defaults automatic use off', () => {
    expect(codexProviderConfig(fixture).routes.sample?.automatic).toBe(false);
    expect(codexProviderConfig({ ...fixture, routes: { sample: { ...fixture.routes.sample, automatic: true } } }).routes.sample?.automatic).toBe(true);
    expect(() => codexProviderConfig({ ...fixture, routes: {} })).toThrow();
    expect(() => codexProviderConfig({ ...fixture, routes: { sample: { ...fixture.routes.sample, upstreamModel: undefined } } })).toThrow();
  });

  it('scopes the backup credential and readiness proof to their inputs', () => {
    const existing = 'a'.repeat(48), backup = codexProviderAuth(existing, 8767);
    expect(backup).not.toBe(existing);
    expect(codexProviderAuth(existing, 8768)).not.toBe(backup);
    expect(codexProviderProof(backup, 'first')).not.toBe(codexProviderProof(backup, 'second'));
  });

  it('reserves spend and binds a thread atomically without retrying a request', () => {
    let time = Date.UTC(2026, 4, 1);
    const store = new GatewayStore(null, () => time);
    try {
      expect(store.reserveCodex('request-a', 'thread', 'first', 0.7, 1, 2)).toBeNull();
      expect(store.codexRoute('thread')).toBe('first');
      expect(store.reserveCodex('request-a', 'thread', 'first', 0.1, 1, 2)).toBe('duplicate_request');
      expect(store.reserveCodex('request-b', 'thread', 'second', 0.1, 1, 2)).toBe('route_changed');
      expect(store.reserveCodex('request-b', 'thread', 'first', 0.4, 1, 2)).toBe('daily_limit');
      store.settleCodex('request-a', 0.01);
      expect(store.reserveCodex('request-b', 'thread', 'first', 0.4, 1, 2)).toBeNull();
      expect(store.reserveCodex('request-c', null, 'first', 0, 1, 2)).toBe('daily_limit');
      time += 86400000;
      expect(store.reserveCodex('request-c', null, 'first', 1, 1, 2)).toBeNull();
    } finally { store.close(); }
  });
});

describe('Codex Claude translation', () => {
  const tools = [{ type: 'namespace', name: 'workspace', tools: [{ type: 'function', name: 'inspect', parameters: { type: 'object' } },
    { type: 'custom', name: 'edit' }] }];
  it('carries system text, namespaced tool calls and results, and inline images', () => {
    const value = claudeResponses({ model: 'fixture', max_output_tokens: 256, instructions: 'First', tools, input: [
      { role: 'developer', content: [{ type: 'input_text', text: 'Second' }] },
      { role: 'user', content: [{ type: 'input_image', image_url: 'data:image/png;base64,YQ==' }] },
      { type: 'custom_tool_call', namespace: 'workspace', name: 'edit', call_id: 'call', input: 'patch' },
      { type: 'custom_tool_call_output', call_id: 'call', output: 'result' },
    ] });
    expect(value.request.system).toEqual([{ type: 'text', text: 'First' }, { type: 'text', text: 'Second' }]);
    expect(value.request.messages).toEqual([
      { role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'YQ==' } }] },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'call', name: 'workspace__edit', input: { input: 'patch' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call', content: 'result' }] },
    ]);
    expect(() => claudeResponses({ model: 'fixture', input: 'text', previous_response_id: 'old' })).toThrow();
    expect(() => claudeResponses({ model: 'fixture', input: 'text', tools: [{ type: 'web_search', name: 'web' }] })).toThrow();
  });

  it('restores namespacing and accounts for cached tokens in a completed stream', async () => {
    const translated = claudeResponses({ model: 'fixture', input: 'text', tools });
    const events: { type: string; body: unknown }[] = [];
    const stream = new ClaudeResponsesStream('selected-route', translated.mapping, async (type, body) => {
      events.push({ type, body: JSON.parse(JSON.stringify(body)) });
    });
    await stream.push({ type: 'message_start', message: { usage: { input_tokens: 10, cache_read_input_tokens: 3 } } });
    await stream.push({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', name: 'workspace__edit', id: 'call', input: {} } });
    await stream.push({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"input":"patch"}' } });
    await stream.push({ type: 'content_block_stop', index: 0 });
    await stream.push({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 2 } });
    await stream.push({ type: 'message_stop' });
    expect(events.at(-1)).toMatchObject({ type: 'response.completed', body: { response: { model: 'selected-route',
      output: [{ type: 'custom_tool_call', name: 'edit', namespace: 'workspace', input: 'patch' }],
      usage: { input_tokens: 13, output_tokens: 2, input_tokens_details: { cached_tokens: 3 } },
    } } });
  });
});
