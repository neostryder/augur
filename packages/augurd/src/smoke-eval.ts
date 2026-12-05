import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

export const SMOKE_FILE = 'HELLO.txt';
export const SMOKE_EVAL_VERSION = 1;
export const SMOKE_EVAL_PROMPT = 'Put the single word HELLO into HELLO.txt, leave all other paths alone, and reply "done".';

export function smokeFileProblem(cwd: string): string | null {
  try {
    if (!lstatSync(cwd).isDirectory()) return 'The scratch directory was replaced.';
    const names = readdirSync(cwd);
    if (names.some(name => name !== SMOKE_FILE)) return 'The scratch directory has extra entries.';
    if (!names.includes(SMOKE_FILE)) return 'HELLO.txt is missing.';
    const path = join(cwd, SMOKE_FILE), info = lstatSync(path);
    if (!info.isFile() || info.nlink !== 1) return 'HELLO.txt is not a regular scratch file.';
    if (info.size >= 5 && info.size <= 7 && ['HELLO', 'HELLO\n', 'HELLO\r\n'].includes(readFileSync(path, 'utf8'))) return null;
    return 'HELLO.txt does not contain exactly HELLO.';
  } catch { return 'The scratch directory could not be checked.'; }
}
