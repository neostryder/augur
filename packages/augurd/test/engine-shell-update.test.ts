import { describe, expect, it, vi } from 'vitest';
import { EARLY_LATEST_URL, LATEST_URL, releaseRequest, shouldOfferUpdate } from '../src/engine-shell.js';

describe('authenticated releases', () => {
  it('uses the signed-in CLI for both channels and the changelog', async () => {
    const run = vi.fn(async (_program: string, _args: string[]) => ({ code: 0, stdout: '{}', stderr: '' }));
    const http = vi.fn();
    for (const url of [EARLY_LATEST_URL, LATEST_URL, 'https://raw.githubusercontent.com/neostryder/augur/v1.26.0-edge.186/CHANGELOG.md']) {
      expect((await releaseRequest({ url }, true, run, http)).status).toBe(200);
    }
    expect(run.mock.calls[0]![1]).toContain('edge-channel');
    expect(run.mock.calls[1]![1]).not.toContain('edge-channel');
    expect(run.mock.calls[2]![1]).toContain('repos/neostryder/augur/contents/CHANGELOG.md?ref=v1.26.0-edge.186');
    expect(http).not.toHaveBeenCalled();
  });

  it('stops when the CLI fails or the address is unknown', async () => {
    const run = vi.fn(async () => ({ code: 1, stdout: '', stderr: 'private diagnostics' }));
    const http = vi.fn();
    await expect(releaseRequest({ url: LATEST_URL }, true, run, http)).rejects.toThrow('GitHub CLI');
    await expect(releaseRequest({ url: 'https://example.org' }, true, run, http)).rejects.toThrow();
    expect(run).toHaveBeenCalledTimes(1);
    expect(http).not.toHaveBeenCalled();
  });
});

describe('update channel versions', () => {
  it('does not offer an Early build unless it is newer than Stable and installed versions', () => {
    expect(shouldOfferUpdate('early', '1.17.0-edge.9', '1.16.0', '1.17.0')).toBe(false);
    expect(shouldOfferUpdate('early', '1.17.0-edge.10', '1.16.0', '1.17.0-edge.9')).toBe(true);
    expect(shouldOfferUpdate('stable', '1.17.0', '1.16.0')).toBe(true);
  });
});
