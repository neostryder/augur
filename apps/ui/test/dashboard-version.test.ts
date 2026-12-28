import { describe, expect, it } from 'vitest';
import { claude, defaultConfig, type Snapshot } from '@augur/core';
import { renderDashboard } from '../src/views/dashboard';

const render = (version: string | null | undefined) => {
  const config = defaultConfig();
  config.providers = [{ id: 'claude', enabled: true, settings: {} }];
  const snapshot = { generatedAt: '2026-10-04T12:00:00Z', providers: {} } as never;
  const update = version === undefined ? undefined : { version, status: 'idle' as const, available: null, changes: null };
  return renderDashboard({ config, snapshot, history: [], plugins: new Map(), busy: false, twoColumns: false, expanded: null, dark: false, shellKind: 'desktop', update });
};

describe('the dashboard title', () => {
  it('shows the running version beside the title, with the full version as its tooltip', () => {
    const html = render('1.21.0-edge.119');
    expect(html).toContain('<div class="usage-eyebrow">Usage <span class="build" title="Version 1.21.0-edge.119">1.21.0-edge.119</span></div>');
  });

  it('escapes the version and shows nothing when the host cannot report one', () => {
    expect(render('<b>1</b>')).toContain('&lt;b&gt;1&lt;/b&gt;');
    expect(render(null)).toContain('<div class="usage-eyebrow">Usage</div>');
    expect(render(undefined)).toContain('<div class="usage-eyebrow">Usage</div>');
    expect(render('  ')).toContain('<div class="usage-eyebrow">Usage</div>');
  });
});

it('shows separate Claude Code and browser sign-in needs above healthy meters', () => {
  const config = defaultConfig();
  config.providers = [{ id: 'claude', enabled: true, settings: {} }];
  const snapshot: Snapshot = { schema: 1, generatedAt: '2026-10-04T12:00:00Z', providers: {
    claude: { id: 'claude', name: 'Claude', ok: true, stale: false, fetchedAt: '2026-10-04T12:00:00Z', error: null, meters: [], money: [],
      notes: { cliSignInNeeded: true, resetsChallenge: true } },
  } };
  const html = renderDashboard({ config, snapshot, history: [], plugins: new Map([['claude', claude]]), busy: false, twoColumns: false, expanded: null, dark: false, shellKind: 'desktop', canWebSignIn: true });
  expect(html).toContain('Claude Code sign-in required');
  expect(html).toContain('claude auth login');
  expect(html).toContain('Browser verification required');
  expect(html).toContain('id="attention-credential-claude-web"');
  expect(html.indexOf('attention-credential-claude-cli')).toBeLessThan(html.indexOf('usage-providers'));
});
