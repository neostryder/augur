import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { BrowserPackage } from '../src/browser-package.js';

const origin = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop/';
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const sha = (value: string) => createHash('sha256').update(value).digest('hex');

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'augur-browser-package-'));
  dirs.push(root);
  const service = join(root, 'service');
  const source = join(service, 'browser-extension');
  const target = join(root, 'browser-extension');
  const settings = join(root, 'browser-hosts');
  for (const path of [source, target, settings]) mkdirSync(path, { recursive: true });
  writeFileSync(join(settings, 'managed-extension.json'), JSON.stringify({ origin }));
  writeFileSync(join(source, 'manifest.json'), '{"version":"0.2.0"}');
  writeFileSync(join(source, 'worker.js'), 'new worker');
  writeFileSync(join(source, 'bundle.json'), JSON.stringify({ 'manifest.json': sha('{"version":"0.2.0"}'), 'worker.js': sha('new worker') }));
  writeFileSync(join(target, 'worker.js'), 'old worker');
  return { source, target, bundle: new BrowserPackage(service) };
}

it('refreshes the enrolled extension once from the installed desktop bundle', () => {
  const { bundle, target } = fixture();
  expect(bundle.available('chrome-extension://pppppppppppppppppppppppppppppppp/')).toBe(false);
  expect(bundle.available(origin)).toBe(true);
  expect(bundle.install(origin)).toBe(true);
  expect(readFileSync(join(target, 'worker.js'), 'utf8')).toBe('new worker');
  expect(bundle.available(origin)).toBe(false);
  expect(bundle.install(origin)).toBe(false);
});

it('leaves the existing extension in place when a bundle is incomplete', () => {
  const { bundle, source, target } = fixture();
  writeFileSync(join(source, 'worker.js'), 'partial update');
  expect(() => bundle.install(origin)).toThrow(/changed/);
  expect(readFileSync(join(target, 'worker.js'), 'utf8')).toBe('old worker');
});
