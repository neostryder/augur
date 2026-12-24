import { AsyncLocalStorage } from 'node:async_hooks';
import { closeSync, fstatSync, openSync, readSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';

export const callSession = new AsyncLocalStorage<string>();
export const codexCall = new AsyncLocalStorage<{ thread: string; turn?: string }>();

const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

export function codexCallContext(meta: Record<string, unknown> | undefined): { thread: string; turn?: string } | undefined {
  const thread = meta?.threadId;
  if (typeof thread !== 'string' || !uuid.test(thread)) return undefined;
  const data = meta?.['x-codex-turn-metadata'];
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    const turn = data as Record<string, unknown>;
    if (turn.thread_source === 'user' && typeof turn.thread_id === 'string' && turn.thread_id.toLowerCase() === thread.toLowerCase() &&
        typeof turn.turn_id === 'string' && uuid.test(turn.turn_id)) {
      return { thread, turn: turn.turn_id };
    }
  }
  return { thread };
}

interface Transcript { path: string; mtimeMs: number }

function listTranscripts(dir: string): Transcript[] {
  const projects = join(dir, 'projects'), files: Transcript[] = [];
  for (const project of readdirSync(projects, { withFileTypes: true })) {
    if (!project.isDirectory()) continue;
    const folder = join(projects, project.name);
    for (const file of readdirSync(folder, { withFileTypes: true })) {
      if (!file.isFile() || !file.name.endsWith('.jsonl')) continue;
      const path = join(folder, file.name);
      files.push({ path, mtimeMs: statSync(path).mtimeMs });
    }
  }
  return files;
}

function readTail(path: string, bytes: number): string | undefined {
  try {
    const fd = openSync(path, 'r');
    try {
      const { size } = fstatSync(fd), length = Math.min(bytes, size);
      const buffer = Buffer.alloc(length);
      const read = readSync(fd, buffer, 0, length, size - length);
      return buffer.toString('utf8', 0, read);
    } finally { closeSync(fd); }
  } catch { return undefined; }
}

export function createTranscriptLookup(opts: {
  claudeDir?: string;
  now?: () => number;
  listTranscripts?: (dir: string) => Transcript[];
  readTail?: (path: string, bytes: number) => string | undefined;
  maxFiles?: number;
  tailBytes?: number;
  maxAgeMs?: number;
  retries?: number;
  retryDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
} = {}): (toolUseId: string) => Promise<string | undefined> {
  const list = opts.listTranscripts ?? listTranscripts, tail = opts.readTail ?? readTail, now = opts.now ?? Date.now;
  const { maxFiles = 25, tailBytes = 1048576, maxAgeMs = 21600000, retries = 20, retryDelayMs = 150 } = opts;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms)));
  let lastPath: string | undefined;
  return async toolUseId => {
    if (!/^[A-Za-z0-9_-]{8,128}$/.test(toolUseId)) return undefined;
    try {
      const claudeDir = opts.claudeDir ?? process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude');
      const quoted = '"' + toolUseId + '"';
      for (let attempt = 0; attempt < retries; attempt++) {
        const time = now();
        const files = list(claudeDir).filter(f => Math.abs(time - f.mtimeMs) <= maxAgeMs).sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, maxFiles);
        const last = files.findIndex(f => f.path === lastPath);
        if (last > 0) files.unshift(...files.splice(last, 1));
        for (const { path } of files) {
          if (!tail(path, tailBytes)?.includes(quoted)) continue;
          const id = basename(path).slice(0, -'.jsonl'.length);
          if (!/^[A-Za-z0-9._-]{1,128}$/.test(id)) continue;
          lastPath = path;
          return id;
        }
        if (attempt + 1 < retries) await sleep(retryDelayMs);
      }
    } catch { return undefined; }
    return undefined;
  };
}
