// @ts-check
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Ajv } from 'ajv';
import { canonical, hash, object, readSurface } from './api-surface.mts';

/** @typedef {import('./api-surface.mts').Json} Json */
/** @typedef {import('./api-surface.mts').Source} Source */
/** @typedef {import('./api-surface.mts').Surface} Surface */
/** @typedef {{from: string | null, to: string, breaking: unknown[], additive?: true, surfaceHash: string, surface: Surface}} Migration */
/** @typedef {{kind: 'breaking' | 'review', path: string}} Problem */
/** @typedef {Source & { files(): string[] }} Checkout */

const directory = 'migrations/api';
const baseline = '0.0.0-baseline.json';
const schemaName = 'migration.schema.json';
const versionPattern = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;
const jsonFiles = (/** @type {string[]} */ names) => names.filter(name => name.endsWith('.json') && name !== schemaName).sort();

/** @param {Json} before @param {Json} after @param {string} path @returns {Problem | undefined} */
function compareInput(before, after, path) {
  if (canonical(before) === canonical(after)) return;
  if (!object(before) || !object(after)) return { kind: 'review', path };
  if (typeof before.type === 'string' && typeof after.type === 'string' && before.type !== after.type) {
    return { kind: before.type === 'integer' && after.type === 'number' ? 'review' : 'breaking', path };
  }
  const { properties: oldProps, required: oldRequired, ...oldRules } = before;
  const { properties: newProps, required: newRequired, ...newRules } = after;
  if (oldRules.type !== 'object' || newRules.type !== 'object') return { kind: 'review', path };
  const oldFields = object(oldProps) ? oldProps : {};
  const newFields = object(newProps) ? newProps : {};
  const removed = Object.keys(oldFields).find(key => !Object.hasOwn(newFields, key));
  if (removed !== undefined) return { kind: 'breaking', path: `${path}.${removed}` };
  const required = Array.isArray(newRequired) ? newRequired : [];
  const addedRequired = required.find(key => !Array.isArray(oldRequired) || !oldRequired.includes(key));
  if (addedRequired !== undefined) return { kind: 'breaking', path: `${path}.${addedRequired}` };
  if (canonical(oldRules) !== canonical(newRules) || Object.keys(oldRules).some(key => !['type', 'additionalProperties', '$schema'].includes(key))) {
    return { kind: 'review', path };
  }
  /** @type {Problem | undefined} */
  let review;
  for (const [key, schema] of Object.entries(newFields)) {
    const field = `${path}.${key}`;
    if (Object.hasOwn(oldFields, key)) {
      const current = compareInput(/** @type {Json} */ (oldFields[key]), schema, field);
      if (current?.kind === 'breaking') return current;
      review ??= current;
    } else if (oldRules.additionalProperties !== false && canonical(schema) !== '{}' && schema !== true) {
      review ??= { kind: 'review', path: field };
    }
  }
  return review;
}

/** @param {Surface} before @param {Surface} after @returns {Problem | undefined} */
export function compareSurfaces(before, after) {
  /** @type {Problem | undefined} */
  let review;
  for (const group of /** @type {const} */ (['exports', 'methods', 'declarations'])) {
    for (const [key, value] of Object.entries(before[group])) {
      const path = `protocol.${group}.${key}`;
      if (!Object.hasOwn(after[group], key) && group !== 'declarations') return { kind: 'breaking', path };
      if (after[group][key] !== value) {
        if (key.endsWith('#PROTOCOL_VERSION')) return { kind: 'breaking', path };
        review ??= { kind: 'review', path };
      }
    }
  }
  for (const [name, schema] of Object.entries(before.tools)) {
    if (!Object.hasOwn(after.tools, name)) return { kind: 'breaking', path: `mcp.${name}` };
    const current = compareInput(schema, /** @type {Json} */ (after.tools[name]), `mcp.${name}.inputSchema`);
    if (current?.kind === 'breaking') return current;
    review ??= current;
  }
  return review;
}

/** @param {string} a @param {string} b */
function compareVersions(a, b) {
  const left = a.split('.').map(BigInt);
  const right = b.split('.').map(BigInt);
  for (const [index, part] of left.entries()) {
    const other = right[index] ?? 0n;
    if (part !== other) return part < other ? -1 : 1;
  }
  return 0;
}

/** @param {Checkout} checkout */
function migrations(checkout) {
  const schema = JSON.parse(checkout.read(`${directory}/${schemaName}`) ?? '{}');
  if (schema.$schema === undefined) throw new Error(`${directory}/${schemaName} is missing or has no schema dialect.`);
  const ajv = new Ajv({ allErrors: true, strict: true, strictTypes: false, strictRequired: false });
  const validate = ajv.compile(/** @type {import('ajv').Schema} */ (schema));
  /** @type {Map<string, Migration>} */
  const entries = new Map();
  for (const name of checkout.files()) {
    const path = `${directory}/${name}`;
    /** @type {unknown} */
    let value;
    try { value = JSON.parse(checkout.read(path) ?? ''); }
    catch { throw new Error(`${path} is not valid JSON.`); }
    if (!validate(value)) {
      const problem = ajv.errorsText(validate.errors, { dataVar: path });
      throw new Error(`${path} does not validate against ${schemaName}. ${problem}`);
    }
    const record = /** @type {Migration} */ (value);
    const expected = record.from === null ? baseline : `${record.to}.json`;
    if (name !== expected) throw new Error(`${path} must be named ${expected}.`);
    if (hash(record.surface) !== record.surfaceHash) throw new Error(`${path} has a surfaceHash that does not match its surface.`);
    entries.set(name, record);
  }
  const first = entries.get(baseline);
  if (!first) throw new Error(`${directory}/${baseline} is missing.`);
  const records = [...entries.values()].sort((a, b) => compareVersions(a.to, b.to));
  let latest = first;
  for (const record of records.slice(1)) {
    if (record.from !== latest.to || compareVersions(record.to, latest.to) <= 0) {
      throw new Error(`${record.to}.json must advance the migration chain from ${latest.to}.`);
    }
    const problem = record.additive && compareSurfaces(latest.surface, record.surface);
    if (problem && problem.kind === 'breaking') throw new Error(`${record.to}.json is marked additive but breaks ${problem.path}.`);
    latest = record;
  }
  return { latest, entries };
}

/** @param {string} root @returns {Checkout} */
export function workingTree(root) {
  return {
    root,
    exists: path => existsSync(join(root, path)),
    directoryExists: path => statSync(join(root, path), { throwIfNoEntry: false })?.isDirectory() ?? false,
    read(path) { return this.exists(path) ? readFileSync(join(root, path), 'utf8') : undefined; },
    files() { return this.exists(directory) ? jsonFiles(readdirSync(join(root, directory))) : []; },
  };
}

/** @param {Checkout} checkout @param {string} ref @returns {Checkout} */
function baseTree(checkout, ref) {
  /** @param {string[]} args */
  const git = args => execFileSync('git', args, { cwd: checkout.root, encoding: 'utf8', windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
  const commit = git(['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`]).trim();
  const tracked = new Set(git(['ls-tree', '-rz', '--name-only', commit, '--', 'packages', directory]).split('\0'));
  const changed = new Set(git(['diff', '--name-only', '--no-renames', '-z', commit, '--', 'packages', directory]).split('\0'));
  /** @type {Set<string>} */
  const directories = new Set();
  for (const path of tracked) {
    let end = path.lastIndexOf('/');
    while (end >= 0 && !directories.has(path.slice(0, end))) {
      directories.add(path.slice(0, end));
      end = path.lastIndexOf('/', end - 1);
    }
  }
  /** @type {Map<string, string | undefined>} */
  const cache = new Map();
  return {
    root: checkout.root,
    exists: path => tracked.has(path),
    directoryExists: path => directories.has(path),
    read(path) {
      if (!tracked.has(path)) return undefined;
      if (!changed.has(path)) return checkout.read(path);
      if (!cache.has(path)) cache.set(path, git(['show', `${commit}:${path}`]));
      return cache.get(path);
    },
    files: () => jsonFiles([...tracked].filter(path => path.startsWith(`${directory}/`)).map(path => path.slice(directory.length + 1)).filter(name => !name.includes('/'))),
  };
}

/** @param {Checkout} checkout @param {Checkout | undefined} base @param {{version: string, surface: Surface}} current */
export async function check(checkout, base, { version, surface }) {
  const surfaceHash = hash(surface);
  const { latest, entries } = migrations(checkout);
  if (latest.to !== version) throw new Error(`AUGUR_API_VERSION ${version} requires a matching migration. The latest entry is ${latest.to}.`);
  const stale = compareSurfaces(latest.surface, surface);
  const missing = (/** @type {Problem} */ problem) => new Error(`The API surface changed at ${problem.path} without a migration for the new surface. Advance AUGUR_API_VERSION and add ${directory}/<version>.json${problem.kind === 'review' ? ' (use additive: true with an empty breaking list for a compatible change)' : ''}.`);
  if (stale) throw missing(stale);

  if (base) {
    if (base.exists(`${directory}/${baseline}`)) {
      const prior = migrations(base);
      for (const [name, entry] of prior.entries) {
        if (canonical(entries.get(name)) !== canonical(entry)) throw new Error(`${directory}/${name} is already recorded and must stay unchanged.`);
      }
      const previous = await readSurface(base);
      const change = compareSurfaces(previous.surface, surface);
      const added = entries.size > prior.entries.size;
      if (change && !added) throw missing(change);
      if (added && latest.surfaceHash !== surfaceHash) throw new Error(`${version}.json must record the current surfaceHash and surface.`);
      if (added && change?.kind === 'breaking' && latest.additive) throw new Error(`${version}.json is marked additive but breaks ${change.path}.`);
    } else if (entries.size !== 1 || latest.surfaceHash !== surfaceHash) {
      throw new Error(`${baseline} must record the current surface when migration tracking starts.`);
    }
  }

  return `API migrations: ${version} ${latest.surfaceHash === surfaceHash ? 'matches its recorded surface' : 'has only additive surface changes'}.`;
}

/** @param {string[]} args @param {string} root */
export async function run(args, root) {
  const ref = args[0] === '--base' ? args[1] : undefined;
  const snapshot = args.length === 1 && args[0] === '--snapshot';
  if (!snapshot && args.length && !(args.length === 2 && ref)) throw new Error('Usage: check-api-migrations.mjs [--snapshot | --base <git-ref>]');
  const checkout = workingTree(root);
  const current = await readSurface(checkout);
  if (!versionPattern.test(current.version)) throw new Error('AUGUR_API_VERSION must be an exported major.minor.patch string.');
  if (snapshot) return JSON.stringify({ surfaceHash: hash(current.surface), surface: JSON.parse(canonical(current.surface)) }, null, 2);
  return check(checkout, ref && !/^0+$/.test(ref) ? baseTree(checkout, ref) : undefined, current);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try { console.log(await run(process.argv.slice(2), process.cwd())); }
  catch (error) {
    console.error(`API migrations: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
