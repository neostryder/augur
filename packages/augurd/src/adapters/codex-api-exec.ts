import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { Adapter, RouteConfig } from '@augur/dispatch-protocol';
import { dataDir, scriptPath } from '../paths.js';
import { keyFileOnly, keyFilePath } from '../secrets.js';
import { codexExec, findMaintainedCodex } from './codex-exec.js';
import { optStr, resolveExecutable } from './util.js';

const KEY_READER = scriptPath(import.meta.url, 'provider-key');
const PROVIDER = 'model_providers.augur_openai_api';

function command(route: RouteConfig) {
  const exe = optStr(route.options, 'command') ?? findMaintainedCodex();
  return exe ? { command: exe, prefix: [] } : resolveExecutable('codex');
}

export const codexApiExec: Adapter = {
  ...codexExec,
  id: 'codex-api-exec',
  capabilities: { ...codexExec.capabilities, sessions: false, isolatesWorkspace: true, enforcesReadOnly: true },
  isolation: { root: () => join(dataDir(), 'codex-api') },
  attachmentKinds: () => ['text', 'image'],
  validate(route) {
    if (route.options?.keySource !== 'runtime-peer') return "The paired credential source is missing or invalid. Check that both routes name each other in runtimePeer, share a policy model, and use the same provider, and that the direct official text route has keySource set to store.";
    return codexExec.validate(route) ?? (command(route) ? null : 'codex was not found on PATH');
  },
  plan(request, route, ctx) {
    if (!ctx.runtimeKeyName || !ctx.workspace) throw new Error("The paired credential source is missing or invalid. Check that both routes name each other in runtimePeer, share a policy model, and use the same provider, and that the direct official text route has keySource set to store.");
    if (request.tools === 'none') throw new Error('Use the bare API runtime for a job without tools.');
    const exe = command(route);
    if (!exe) throw new Error('codex was not found on PATH');
    const keyArgs = [KEY_READER, ctx.runtimeKeyName, keyFilePath(), ...(keyFileOnly() ? ['--file-only'] : [])];
    const config = [
      '-c', 'approval_policy="never"',
      '-c', 'model_provider="augur_openai_api"',
      '-c', `${PROVIDER}.name="OpenAI API"`,
      '-c', `${PROVIDER}.base_url="https://api.openai.com/v1"`,
      '-c', `${PROVIDER}.wire_api="responses"`,
      '-c', `${PROVIDER}.requires_openai_auth=false`,
      '-c', `${PROVIDER}.supports_websockets=false`,
      '-c', `${PROVIDER}.auth.command=${JSON.stringify(process.execPath)}`,
      '-c', `${PROVIDER}.auth.args=${JSON.stringify(keyArgs)}`,
      '-c', 'cli_auth_credentials_store="ephemeral"',
      '-c', 'sandbox_workspace_write.writable_roots=[]',
    ];
    const effort = optStr(route.options, 'effort');
    const model = optStr(route.options, 'model');
    if (!model) throw new Error('route option model is required');
    const options = {
      model,
      ...(effort ? { effort } : {}),
      command: exe.command,
      sandbox: request.tools === 'read' ? 'read-only' : 'workspace-write',
      ambient: 'trim',
      prefixArgsJson: JSON.stringify([...exe.prefix, ...config]),
    };
    const attachments = ctx.attachments ?? [];
    const text = attachments.filter(file => file.kind === 'text').map(file => {
      const source = file.sourcePath ?? file.path;
      return `\n\n--- ${basename(source)} ---\n${readFileSync(source, 'utf8')}`;
    });
    const plan = codexExec.plan({ ...request, cwd: ctx.workspace }, { ...route, options }, { ...ctx, prompt: ctx.prompt + text.join('') });
    const images = attachments.filter(file => file.kind === 'image').map(file => `--image=${file.path}`);
    plan.args.splice(-1, 0, ...images);
    return plan;
  },
};
