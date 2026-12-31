import type { Host, ProviderSnapshot } from './types.js';

export async function cliSignInNeeded(host: Host, provider: string): Promise<boolean | undefined> {
  if (!host.run || (provider !== 'claude' && provider !== 'codex')) return undefined;
  try {
    if (provider === 'codex') {
      const result = await host.run('codex', ['login', 'status'], 5000);
      const status = (result.stdout + '\n' + result.stderr).split(/\r?\n/).map(line => line.trim());
      if (result.code === 0 && status.some(line => /^Logged in using\b/i.test(line))) return false;
      if (status.some(line => /^Not logged in\.?$/i.test(line))) return true;
      return undefined;
    }
    const result = await host.run('claude', ['auth', 'status'], 5000);
    const status = JSON.parse(result.stdout) as { loggedIn?: unknown; loginExpiresAt?: unknown } | null;
    if (status?.loggedIn === false) return true;
    if (status?.loggedIn !== true) return undefined;
    const expires = typeof status.loginExpiresAt === 'string' ? Date.parse(status.loginExpiresAt) : NaN;
    return Number.isFinite(expires) && expires <= (host.now?.() ?? new Date()).getTime();
  } catch {
    return undefined;
  }
}

export function providerSessionIssues(p: ProviderSnapshot): Array<'cli' | 'usage' | 'web' | 'verification'> {
  const issues: ReturnType<typeof providerSessionIssues> = [];
  const notes = p.notes ?? {};
  if (notes.cliSignInNeeded === true) issues.push('cli');
  if (p.credentialIssue === 'session' && (notes.cliSignInNeeded !== true || notes.ownUsageSignIn === true)) issues.push('usage');
  if ([notes.consoleSignIn, notes.openaiSignIn, notes.resetsSignIn, notes.grokBotSignIn, notes.signInNeeded].some(value => value === true)) issues.push('web');
  if ([notes.consoleChallenge, notes.openaiChallenge, notes.resetsChallenge, notes.grokBotChallenge, notes.cloudflareCheck].some(value => value === true)) issues.push('verification');
  return issues;
}
