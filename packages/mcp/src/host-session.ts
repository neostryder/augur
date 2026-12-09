import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

function readSessionFile(path: string): string | undefined {
  try { return readFileSync(path, 'utf8'); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
}

function readWindowsParents(): Map<number, number> {
  const systemRoot = process.env.SystemRoot;
  if (!systemRoot) return new Map();
  const executable = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const output = execFileSync(executable, ['-NoProfile', '-NonInteractive', '-Command',
    'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId | ConvertTo-Json -Compress'],
    { windowsHide: true, timeout: 5000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  const data = JSON.parse(output);
  const rows = (Array.isArray(data) ? data : [data]) as { ProcessId: number; ParentProcessId: number }[];
  return new Map(rows.map(row => [row.ProcessId, row.ParentProcessId]));
}

function unixParentOf(pid: number): number | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const end = stat.lastIndexOf(')');
    const parent = Number(stat.slice(end + 1).trim().split(/\s+/)[1]);
    if (end >= 0 && Number.isSafeInteger(parent)) return parent;
  } catch { /* Systems without procfs can report ancestry through ps. */ }
  const output = execFileSync('ps', ['-o', 'ppid=', '-p', String(pid)],
    { windowsHide: true, timeout: 2000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  const parent = Number(output.trim());
  return Number.isSafeInteger(parent) ? parent : undefined;
}

export function resolveHostSession(opts: {
  startPid?: number;
  claudeDir?: string;
  parentOf?: (pid: number) => number | undefined;
  readFile?: (path: string) => string | undefined;
  maxDepth?: number;
} = {}): { sessionId: string; title?: string } | undefined {
  try {
    const claudeDir = opts.claudeDir ?? process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude');
    const readFile = opts.readFile ?? readSessionFile;
    let windowsParents: Map<number, number> | undefined;
    const parentOf = opts.parentOf ?? (process.platform === 'win32'
      ? (pid: number) => (windowsParents ??= readWindowsParents()).get(pid)
      : unixParentOf);
    const maxDepth = opts.maxDepth ?? 8;
    const seen = new Set<number>();
    let pid: number | undefined = opts.startPid ?? process.ppid;
    for (let depth = 1; depth <= maxDepth && pid !== undefined && Number.isSafeInteger(pid) && pid > 0 && !seen.has(pid); depth++) {
      seen.add(pid);
      const file = readFile(join(claudeDir, 'sessions', `${pid}.json`));
      if (file !== undefined) {
        const data = JSON.parse(file) as { sessionId?: unknown; name?: unknown } | null;
        const sessionId = data?.sessionId;
        if (typeof sessionId === 'string' && sessionId.length <= 128 && /^[A-Za-z0-9._-]+$/.test(sessionId)) {
          const title = typeof data?.name === 'string' ? data.name.replace(/^[^\p{L}\p{N}]+/u, '').replace(/\s+/g, ' ').trim().slice(0, 80) : '';
          return title ? { sessionId, title } : { sessionId };
        }
      }
      pid = depth < maxDepth ? parentOf(pid) : undefined;
    }
  } catch { return undefined; }
  return undefined;
}
