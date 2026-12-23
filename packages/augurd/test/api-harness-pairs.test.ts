import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { routeSecretName, type JobRequest, type PlanContext, type RouteConfig } from '@augur/dispatch-protocol';
import { enabledAdapters, claudeExec } from '../src/adapters/index.js';
import { codexApiExec } from '../src/adapters/codex-api-exec.js';
import { runtimeCredential } from '../src/route-runtimes.js';

const bare: RouteConfig = {
  model: 'openai-api/fixture', adapter: 'openai-api', runtimePeer: 'code',
  options: { baseUrl: 'https://api.openai.com/v1', keySource: 'store', model: 'fixture-current' },
};
const code: RouteConfig = {
  model: bare.model, adapter: 'codex-api-exec', runtimePeer: 'bare',
  options: { command: process.execPath, keySource: 'runtime-peer' },
};

describe('API harness pairs', () => {
  it('inherits the model pin and stored key name from a reciprocal API route', () => {
    expect(runtimeCredential('code', code, { code, bare })).toEqual({ model: 'fixture-current', keyName: routeSecretName('bare') });
    const updated = { ...bare, options: { ...bare.options, model: 'fixture-next' } };
    expect(runtimeCredential('code', code, { code, bare: updated })?.model).toBe('fixture-next');
    expect(runtimeCredential('bare', bare, { code, bare })).toBeUndefined();
  });

  it.each([
    { runtimePeer: undefined },
    { model: 'openai-api/other' },
    { adapter: 'anthropic-api' },
    { options: { ...bare.options, baseUrl: 'https://api.openai.com.example.org/v1' } },
    { options: { ...bare.options, baseUrl: 'http://api.openai.com/v1' } },
    { options: { ...bare.options, keySource: 'env' } },
    { options: { ...bare.options, mode: 'images' } },
  ])('rejects an incompatible key source %j', change => {
    expect(runtimeCredential('code', code, { code, bare: { ...bare, ...change } })).toBeNull();
  });

  const request: JobRequest = {
    route: 'code', activity: 'write_code', dataTier: 'public', tools: 'write', output: 'patch_only',
    cwd: process.cwd(), prompt: { text: 'fixture' }, caller: { kind: 'other', label: 'test' },
  };
  const ctx: PlanContext = {
    jobDir: process.cwd(), workspace: join(process.cwd(), 'copy'), prompt: 'fixture', runtimeKeyName: routeSecretName('bare'),
  };
  it('runs Codex against the official API using a credential command and an isolated workspace', () => {
    const route = { ...code, options: { ...code.options, model: 'fixture-current' } };
    expect(enabledAdapters(['codex-exec', 'openai-api']).get('codex-api-exec')).toBe(codexApiExec);
    expect(enabledAdapters(['codex-exec']).has('codex-api-exec')).toBe(false);
    const plan = codexApiExec.plan(request, route, ctx);
    expect(plan.cwd).toBe(ctx.workspace);
    expect(plan.env).toEqual({});
    expect(plan.args).toContain('model_providers.augur_openai_api.base_url="https://api.openai.com/v1"');
    expect(plan.args).toContain('model_providers.augur_openai_api.requires_openai_auth=false');
    expect(plan.args).toContain('workspace-write');
    expect(plan.args).toContain('fixture-current');
    expect(plan.args.some(arg => arg.startsWith('model_providers.augur_openai_api.auth.args=') && arg.includes(routeSecretName('bare')))).toBe(true);
    expect(codexApiExec.plan({ ...request, tools: 'read' }, route, ctx).args).toContain('read-only');
    expect(() => codexApiExec.plan({ ...request, tools: 'none' }, route, ctx)).toThrow('bare API runtime');
    expect(() => codexApiExec.plan(request, route, { ...ctx, runtimeKeyName: undefined })).toThrow('credential source');
  });

  it('uses the paired Anthropic key without falling back to another account', () => {
    const route: RouteConfig = { ...code, adapter: 'claude-exec', model: 'claude-api/fixture', options: { ...code.options, model: 'fixture-current' } };
    const api: RouteConfig = { ...bare, model: route.model, adapter: 'anthropic-api', options: { ...bare.options, baseUrl: 'https://api.anthropic.com' } };
    const credentials = runtimeCredential('code', route, { code: route, bare: api });
    const plan = claudeExec.plan({ ...request, tools: 'read', output: 'text_only' }, route, { ...ctx, runtimeKeyName: credentials?.keyName });
    expect(plan.args).toContain(routeSecretName('bare'));
    expect(plan.args).not.toContain('--fallback-key-name');
    expect(plan.args).not.toContain('--subscription');
    expect(plan.args).toContain('--bare');
  });
});
