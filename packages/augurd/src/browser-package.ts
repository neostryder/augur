import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { atomicWrite } from './home-files.js';
import { withFileLock } from './file-lock.js';

const PACKAGE_FILES = /^[\w-]+\.(?:html|css|js|json|png|md|ps1)$/i;
const HASH = /^[a-f0-9]{64}$/;
const STAMP = 'bundle.json';
const digest = (value: Buffer) => createHash('sha256').update(value).digest('hex');

/** Copies extension files from the installed desktop bundle into the enrolled unpacked directory. */
export class BrowserPackage {
  private readonly source: string;
  private readonly target: string;
  private readonly preference: string;

  constructor(serviceDirectory: string) {
    const service = realpathSync(serviceDirectory);
    this.source = join(service, 'browser-extension');
    const install = dirname(service);
    this.target = join(install, 'browser-extension');
    this.preference = join(install, 'browser-hosts', 'managed-extension.json');
  }

  available(origin: string): boolean {
    try {
      if (!this.enrolled(origin)) return false;
      const next = this.stamp(this.source);
      try { return this.stamp(this.target) !== next; }
      catch { return true; }
    } catch { return false; }
  }

  install(origin: string): boolean {
    return withFileLock(this.preference, () => this.replace(origin), { keepLive: true });
  }

  private replace(origin: string): boolean {
    if (!this.available(origin)) return false;
    const manifest = this.stamp(this.source);
    const index: unknown = JSON.parse(manifest);
    if (!index || typeof index !== 'object' || Array.isArray(index)) throw new Error('The installed extension bundle is invalid.');
    const entries = Object.entries(index);
    if (entries.length > 32 || !entries.some(([name]) => name === 'manifest.json')) throw new Error('The installed extension bundle is incomplete.');
    const files = entries.map(([name, expected]) => {
      if (name === STAMP || !PACKAGE_FILES.test(name) || typeof expected !== 'string' || !HASH.test(expected)) throw new Error('The extension bundle contains an invalid entry.');
      const path = join(this.source, name);
      const meta = lstatSync(path);
      if (!meta.isFile() || meta.size > 2 * 1024 * 1024) throw new Error('The extension bundle contains an invalid file.');
      const bytes = readFileSync(path);
      if (digest(bytes) !== expected) throw new Error('The extension bundle changed during installation. Try again after Augur updates.');
      return { name, bytes };
    });
    if (this.stamp(this.source) !== manifest || !this.enrolled(origin)) return false;
    const stage = mkdtempSync(join(dirname(this.preference), '.extension-stage-'));
    const candidate = join(stage, 'candidate'), previous = join(stage, 'previous');
    try {
      mkdirSync(candidate);
      for (const file of files) atomicWrite(join(candidate, file.name), file.bytes);
      atomicWrite(join(candidate, STAMP), manifest);
      renameSync(this.target, previous);
      try { renameSync(candidate, this.target); }
      catch (error) {
        renameSync(previous, this.target);
        throw error;
      }
    } finally {
      if (!existsSync(previous)) rmSync(stage, { recursive: true, force: true });
    }
    return true;
  }

  private stamp(directory: string): string {
    const path = join(directory, STAMP);
    const meta = lstatSync(path);
    if (!meta.isFile() || meta.size > 8192) throw new Error('The extension bundle index is invalid.');
    return readFileSync(path, 'utf8');
  }

  private enrolled(origin: string): boolean {
    if (!/^chrome-extension:\/\/[a-p]{32}\/$/.test(origin)) return false;
    const entry = JSON.parse(readFileSync(this.preference, 'utf8')) as { origin?: string };
    const same = (path: string) => {
      const canonical = resolve(realpathSync(path));
      const expected = resolve(path);
      return process.platform === 'win32' ? canonical.toLowerCase() === expected.toLowerCase() : canonical === expected;
    };
    return entry.origin === origin && same(this.target) && same(this.source);
  }
}
