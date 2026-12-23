import { describe, expect, it } from 'vitest';
import { buildPolicyFile, emptyPolicy, fieldPath, importPolicy, setField } from '@augur/core';
import type { RouteConfig } from '@augur/dispatch-protocol';
import { withClaudeSubscriptionRoutes, withCurrentLabels } from '../src/sources.js';

const now = new Date('2026-10-01T00:00:00Z');
function policy() {
  const stored = emptyPolicy();
  importPolicy(stored, { providers: { copilot: { defaults: { dataTier: 'internal' }, models: { 'copilot/opus': { id: 'claude-opus-5.5', rule: {} } } } } }, now);
  setField(stored, fieldPath('copilot', 'copilot/opus', 'status'), 'confirmed', 'test', now);
  stored.providers.copilot!.models['copilot/opus']!.aliases = ['copilot/claude-opus-5.5'];
  return buildPolicyFile(stored, [{ id: 'copilot', name: 'Copilot', metered: true }], now);
}
const route = (model: string): RouteConfig => ({ model, adapter: 'copilot-exec', options: { model: 'claude-opus-5.5' } });

describe('route labels', () => {
  it('follow a renamed model and leave the route name and options alone', () => {
    const routes = withCurrentLabels({ 'copilot-opus': route('copilot/claude-opus-5.5'), other: route('mystery/model') }, policy());
    expect(routes!['copilot-opus']).toEqual(route('copilot/opus'));
    expect(routes!.other!.model).toBe('mystery/model');
  });
  it('pass through when there is no policy yet', () => {
    const only = { a: route('copilot/claude-opus-5.5') };
    expect(withCurrentLabels(only, null)).toBe(only);
    expect(withCurrentLabels(null, policy())).toBeNull();
  });
});

describe('Claude subscription routes', () => {
  it('fills in confirmed Claude models and retains explicit routes', () => {
    const stored = emptyPolicy();
    importPolicy(stored, { providers: { claude: { models: {
      'claude/opus': { id: 'opus-approved', rule: {} },
      'claude/sonnet': { id: 'sonnet-approved', rule: {} },
      'claude/haiku': { id: 'haiku-pending', rule: {} },
    } } } }, now);
    for (const label of ['claude/opus', 'claude/sonnet']) {
      setField(stored, fieldPath('claude', label, 'status'), 'confirmed', 'test', now);
    }
    const rules = buildPolicyFile(stored, [{ id: 'claude', name: 'Claude', metered: true }], now);
    const custom = { model: 'claude/sonnet', adapter: 'claude-exec', options: { model: 'sonnet-pinned', maxTurns: 100 } };
    const effective = withClaudeSubscriptionRoutes({ 'custom-sonnet': custom }, rules);
    expect(effective).toEqual({
      'claude-opus': { model: 'claude/opus', adapter: 'claude-exec', options: { model: 'opus-approved' } },
      'custom-sonnet': custom,
    });
    expect(withClaudeSubscriptionRoutes(null, rules)?.['claude-sonnet']?.options?.model).toBe('sonnet-approved');
  });
});
