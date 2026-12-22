import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';

export function publicLinks(manifest, release) {
  const tag = release.tag_name;
  assert.equal(tag, 'v' + manifest.version);
  const page = new URL(release.html_url);
  assert.equal(page.protocol, 'https:');
  const base = page.pathname.split('/releases/tag/')[0];
  assert.equal(release.html_url, page.origin + base + '/releases/tag/' + tag);
  const prefix = page.origin + base + '/releases/download/' + tag + '/';
  const links = new Map();
  for (const asset of release.assets) {
    links.set(asset.url, asset.browser_download_url);
    links.set(asset.browser_download_url, asset.browser_download_url);
  }
  const output = structuredClone(manifest);
  assert(Object.keys(output.platforms).length > 0);
  for (const [platform, entry] of Object.entries(output.platforms)) {
    assert(typeof entry.signature === 'string' && entry.signature.trim(), platform);
    const target = links.get(entry.url);
    assert(typeof target === 'string' && target.startsWith(prefix), platform);
    const parsed = new URL(target);
    assert.equal(parsed.origin + parsed.pathname, target);
    assert(target.length > prefix.length);
    entry.url = target;
  }
  return output;
}

if (import.meta.main) {
  const [manifest, release] = process.argv.slice(2);
  const read = file => JSON.parse(readFileSync(file, 'utf8'));
  const output = publicLinks(read(manifest), read(release));
  writeFileSync(manifest, JSON.stringify(output, null, 2) + '\n');
}
