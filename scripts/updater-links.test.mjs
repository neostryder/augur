import { test } from 'node:test';
import assert from 'node:assert/strict';
import { publicLinks } from './updater-links.mjs';

const url = 'https://api.github.com/repos/example/project/releases/assets/123';
const release = {
  tag_name: 'v1.2.3-edge.1',
  html_url: 'https://github.com/example/project/releases/tag/v1.2.3-edge.1',
  assets: [
    { url, browser_download_url: 'https://github.com/example/project/releases/download/v1.2.3-edge.1/app.exe' },
    { url: url + '4', browser_download_url: 'https://github.com/example/project/releases/download/v1.2.3-edge.1/app.tar.gz' },
  ],
};
const manifest = {
  version: '1.2.3-edge.1', notes: 'release', pub_date: '2026-10-01T00:00:00Z',
  platforms: {
    'windows-x86_64': { signature: 'win', url },
    'windows-x86_64-nsis': { signature: 'win', url },
    'darwin-universal': { signature: 'mac', url: url + '4' },
  },
};

test('maps each platform and alias to its release asset without changing signatures', () => {
  const actual = publicLinks(manifest, release);
  const expected = structuredClone(manifest);
  for (const [platform, entry] of Object.entries(expected.platforms)) {
    entry.url = release.assets[platform.startsWith('windows') ? 0 : 1].browser_download_url;
  }
  assert.deepEqual(actual, expected);
  assert.deepEqual(publicLinks(actual, release), expected);
});

test('rejects a partial, mismatched, unsigned, or unrelated release', () => {
  assert.throws(() => publicLinks(manifest, { ...release, assets: release.assets.slice(1) }));
  assert.throws(() => publicLinks({ ...manifest, version: '2.0.0' }, release));
  assert.throws(() => publicLinks({ ...manifest, platforms: {} }, release));
  assert.throws(() => publicLinks({ ...manifest, platforms: { win: { url } } }, release));
  for (const target of ['https://other.example/app.exe', release.assets[0].browser_download_url + '?query=1']) {
    const bad = structuredClone(release);
    bad.assets[0].browser_download_url = target;
    assert.throws(() => publicLinks(manifest, bad));
  }
});
