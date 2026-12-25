import { execFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { promisify } from 'node:util';
import type { getSessionMessages } from '@anthropic-ai/claude-agent-sdk';
import { designAccount, designAccountPattern, designResult, designSessionPattern } from './adapters/claude-design.js';
import { resolveExecutable } from './adapters/util.js';

const exec = promisify(execFile);

interface NativeSession { cwd: string; kind: string; sessionId?: string; state?: string; waitingFor?: string }
interface DesignReader {
  auth(): Promise<unknown>;
  sessions(cwd: string): Promise<NativeSession[]>;
  messages(sessionId: string, cwd: string): ReturnType<typeof getSessionMessages>;
  realDirectory(cwd: string): string;
}

function localReader(env: NodeJS.ProcessEnv): DesignReader {
  const exe = resolveExecutable('claude', env);
  if (!exe) throw new Error('Claude Code was not found on PATH.');
  const clean = Object.fromEntries(Object.entries(env).filter(([key]) => !/^(?:ANTHROPIC_|CLAUDE_CODE_USE_|CLAUDE_CODE_OAUTH_TOKEN$)/i.test(key)));
  const read = async (args: string[]): Promise<unknown> => {
    try {
      const { stdout } = await exec(exe.command, [...exe.prefix, ...args], { env: clean, encoding: 'utf8', windowsHide: true, timeout: 15000, maxBuffer: 2 * 1024 * 1024 });
      return JSON.parse(stdout);
    } catch { throw new Error('Claude Code did not return local account or session information.'); }
  };
  return {
    auth: () => read(['--setting-sources', '', 'auth', 'status', '--json']),
    async sessions(cwd) {
      const sessions = await read(['agents', '--json', '--all', '--cwd', cwd]);
      if (!Array.isArray(sessions)) throw new Error('Claude Code did not return a background session list.');
      return sessions.filter((session): session is NativeSession => !!session && typeof session.cwd === 'string');
    },
    async messages(sessionId, cwd) {
      try {
        const sdk = await import('@anthropic-ai/claude-agent-sdk');
        return await sdk.getSessionMessages(sessionId, { dir: cwd });
      } catch { throw new Error('Claude Code did not return the saved session messages.'); }
    },
    realDirectory: realpathSync,
  };
}

export async function localDesignAccount(env: NodeJS.ProcessEnv): Promise<string> {
  const account = designAccount(await localReader(env).auth());
  if (!account) throw new Error('Sign Claude Code in to a claude.ai subscription with a verifiable account and organization.');
  return account;
}

export async function readClaudeDesignResult(input: { sessionId: string; cwd: string; account: string }, env: NodeJS.ProcessEnv,
  reader: DesignReader = localReader(env)) {
  const { sessionId, account } = input;
  if (!designSessionPattern.test(sessionId) || !designAccountPattern.test(account)) {
    throw new Error('Give the full Claude session UUID and the account fingerprint saved for that session.');
  }
  const cwd = reader.realDirectory(input.cwd);
  if (designAccount(await reader.auth()) !== account) throw new Error('The current Claude subscription account does not match the saved fingerprint.');
  const pathKey = (path: string) => process.platform === 'win32' ? path.toLowerCase() : path;
  const matches = (await reader.sessions(cwd)).filter(row => {
    if (row.kind !== 'background' || row.sessionId !== sessionId) return false;
    try { return pathKey(reader.realDirectory(row.cwd)) === pathKey(cwd); } catch { return false; }
  });
  if (matches.length !== 1) throw new Error('The Claude background session could not be confirmed in this directory.');
  const native = matches[0]!;
  if (native.state === 'working') return { sessionId, state: 'working' as const };
  if (native.state === 'blocked') return { sessionId, state: native.waitingFor === 'permission prompt' ? 'waiting_for_permission' as const : 'waiting_for_input' as const };
  if (native.state === 'failed') return { sessionId, state: 'failed' as const };
  if (native.state !== 'done' && native.state !== 'stopped') return { sessionId, state: 'unconfirmed' as const };
  const result = designResult(await reader.messages(sessionId, cwd), sessionId);
  if (designAccount(await reader.auth()) !== account) throw new Error('The Claude subscription account changed while reading the result.');
  if (result.receipt) return { sessionId, state: 'published' as const, artifact: result.receipt, usage: result.usage };
  return { sessionId, state: native.state === 'stopped' ? 'stopped' as const : 'unconfirmed' as const };
}
