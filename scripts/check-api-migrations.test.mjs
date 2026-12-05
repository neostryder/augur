import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { canonical, hash, readSurface } from './api-surface.mts';
import { check, compareSurfaces, run, workingTree } from './check-api-migrations.mjs';

const script = fileURLToPath(new URL('./check-api-migrations.mjs', import.meta.url));
const schema = fileURLToPath(new URL('../migrations/api/migration.schema.json', import.meta.url));
const fixtures = fileURLToPath(new URL('../packages/mcp/node_modules/', import.meta.url));
const ipc = 'packages/dispatch-protocol/src/ipc.ts';
const core = 'packages/core/src/index.ts';
const mcp = 'packages/mcp/src/server.ts';
const migrations = 'migrations/api';
const baseline = `${migrations}/0.0.0-baseline.json`;
const migration = `${migrations}/1.0.0.json`;
const version = "export const AUGUR_API_VERSION = '0.0.0';";
const wire = 'export const PROTOCOL_VERSION = 1;';
const protocol = `${version}\n${wire}
import type { Count } from '@augur/core';
export type Reply = { count: Count; ok: boolean };
export interface Methods { ping: { params: undefined; result: Reply } }
`;
const register = `import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { CHOICES } from '@augur/core';
export function buildServer() {
  const server = new McpServer({ name: 'fixture', version: '0.0.0' });
  server.registerTool('read', { inputSchema: z.strictObject({ mode: z.enum(CHOICES).describe('Mode') }) }, () => {});
  return server;
}
`;
const coreTypes = "export type Count = number; export const CHOICES = ['short', 'long'] as const;";
const removed = { kind: 'removed', path: 'protocol.methods.ping', description: 'Remove calls to ping.', manual: true };
const renamed = { kind: 'renamed', path: 'mcp.read', description: 'Call get.', replace: { old: 'read', new: 'get' } };
const roots = [];
let original;

function write(root, path, contents) {
  const file = join(root, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, contents);
}

function fixture() {
  const root = mkdtempSync(join(fixtures, '.api-test-'));
  roots.push(root);
  write(root, 'packages/dispatch-protocol/src/index.ts', "export * from './ipc.js';\n");
  write(root, ipc, protocol);
  write(root, core, coreTypes);
  write(root, mcp, register);
  mkdirSync(join(root, migrations), { recursive: true });
  copyFileSync(schema, join(root, migrations, 'migration.schema.json'));
  if (original) record(root, baseline, { from: null, to: '0.0.0', breaking: [], ...original });
  return root;
}

const record = (root, path, value) => write(root, path, JSON.stringify(value));
const snapshot = async root => JSON.parse(await run(['--snapshot'], root));
const cli = root => spawnSync(process.execPath, [script], { cwd: root, encoding: 'utf8', windowsHide: true });

function expectExit(result, code, message) {
  assert.equal(result.error, undefined);
  assert.equal(result.status, code, result.stdout + result.stderr);
  assert.match(code ? result.stderr : result.stdout, message);
  assert.equal(code ? result.stdout : result.stderr, '');
}

before(async () => { original = await snapshot(fixture()); });
after(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });

test('the surface hash ignores comments, line endings, and property order', async () => {
  const root = fixture();
  write(root, ipc, protocol.replace('{ count: Count; ok: boolean }', '{\n  ok : boolean,\n  /* count */ count : Count;\n}').replaceAll('\n', '\r\n') + '\r\ntype Private = string;\r\n');
  write(root, mcp, register.replace("describe('Mode')", "describe('A revised description')").replace("'read'", '"read"'));
  write(root, core, coreTypes.replace("['short', 'long']", "['long', 'short']"));
  assert.deepEqual(await snapshot(root), original);
  assert.equal(hash({ b: 1, a: 2 }), hash({ a: 2, b: 1 }));
});

test('the surface tracks referenced declarations, enum values, and input constraints', async () => {
  const root = fixture();
  write(root, core, coreTypes.replace('Count = number', 'Count = string').replace("'long'", "'full'"));
  const modified = await snapshot(root);
  assert.notEqual(modified.surfaceHash, original.surfaceHash);
  assert.notEqual(canonical(modified.surface.declarations), canonical(original.surface.declarations));
  assert.deepEqual(modified.surface.tools.read.properties.mode.enum, ['full', 'short']);
  assert.equal(compareSurfaces(original.surface, modified.surface).kind, 'review');
});

test('new exports, RPC methods, MCP tools, and optional closed input fields are additive', async () => {
  const root = fixture();
  write(root, ipc, protocol.replace('result: Reply } }', 'result: Reply }; status: { params: undefined; result: boolean } }') + '\nexport type Extra = string;');
  write(root, mcp, register.replace(".describe('Mode')", ".describe('Mode'), cursor: z.string().optional()").replace('  return server;', "  server.registerTool('extra', {}, () => {});\n  return server;"));
  const modified = await snapshot(root);
  assert.notEqual(modified.surfaceHash, original.surfaceHash);
  assert.equal(compareSurfaces(original.surface, modified.surface), undefined);
  expectExit(cli(root), 0, /0\.0\.0 has only additive surface changes/);
});

test('the checker reports missing migrations for removed surfaces and required inputs', async () => {
  const root = fixture();
  expectExit(cli(root), 0, /0\.0\.0 matches its recorded surface/);
  write(root, mcp, register.replace("'read'", "'get'"));
  expectExit(cli(root), 1, /changed at mcp\.read without a migration/);
  write(root, mcp, register.replace(".describe('Mode')", ".describe('Mode'), page: z.number()"));
  expectExit(cli(root), 1, /changed at mcp\.read\.inputSchema\.page without a migration/);
  write(root, mcp, register);
  write(root, ipc, protocol.replace('ping: { params: undefined; result: Reply }', ''));
  expectExit(cli(root), 1, /changed at protocol\.methods\.ping without a migration/);
});

test('an unclassified change requires an explicit additive entry and a version advance', async () => {
  const root = fixture();
  write(root, ipc, protocol.replace('ok: boolean', 'ok: boolean; cursor?: string'));
  expectExit(cli(root), 1, /use additive: true with an empty breaking list/);
  write(root, ipc, protocol.replace('0.0.0', '1.0.0').replace('ok: boolean', 'ok: boolean; cursor?: string'));
  expectExit(cli(root), 1, /AUGUR_API_VERSION 1\.0\.0 requires a matching migration/);
  record(root, migration, { from: '0.0.0', to: '1.0.0', additive: true, breaking: [], ...await snapshot(root) });
  expectExit(cli(root), 0, /1\.0\.0 matches its recorded surface/);
});

test('a breaking release accepts both hint types and rejects a false additive claim', async () => {
  const root = fixture();
  write(root, ipc, protocol.replace('0.0.0', '1.0.0').replace('ping: { params: undefined; result: Reply }', ''));
  write(root, mcp, register.replace("'read'", "'get'"));
  const change = { from: '0.0.0', to: '1.0.0', ...await snapshot(root) };
  record(root, migration, { ...change, breaking: [], additive: true });
  expectExit(cli(root), 1, /marked additive but breaks protocol\.methods\.ping/);
  record(root, migration, { ...change, breaking: [removed, renamed] });
  expectExit(cli(root), 0, /1\.0\.0 matches its recorded surface/);
});

test('invalid fields, incorrect hashes, and gaps in the migration chain fail', async () => {
  const root = fixture();
  const change = { from: '0.0.0', to: '1.0.0', ...original };
  for (const invalid of [{ ...removed, kind: 'other' }, { ...renamed, manual: true }, { ...removed, manual: undefined }]) {
    record(root, migration, { ...change, breaking: [invalid] });
    await assert.rejects(run([], root), /does not validate against migration\.schema\.json/);
  }
  record(root, migration, { ...change, breaking: [] });
  expectExit(cli(root), 1, /1\.0\.0\.json does not validate against migration\.schema\.json/);
  record(root, migration, { ...change, breaking: [removed], surfaceHash: '0'.repeat(64) });
  await assert.rejects(run([], root), /surfaceHash that does not match/);
  record(root, migration, { ...change, from: '0.9.0', breaking: [removed] });
  await assert.rejects(run([], root), /must advance the migration chain from 0\.0\.0/);
  write(root, migration, '{');
  await assert.rejects(run([], root), /1\.0\.0\.json is not valid JSON/);
});

test('the base comparison protects previously accepted additions and recorded history', async () => {
  const base = fixture();
  const root = fixture();
  const extended = register.replace('  return server;', "  server.registerTool('extra', {}, () => {});\n  return server;");
  write(base, mcp, extended);
  const source = workingTree(root);
  const prior = workingTree(base);
  const originalSurface = await readSurface(source);
  await assert.rejects(check(source, prior, originalSurface), /changed at mcp\.extra without a migration/);

  write(root, mcp, extended);
  record(root, baseline, { from: null, to: '0.0.0', breaking: [], ...await snapshot(root) });
  await assert.rejects(check(source, prior, await readSurface(source)), /0\.0\.0-baseline\.json is already recorded/);
});
