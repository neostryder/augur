import { randomUUID } from 'node:crypto';
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** Writes beside the target and renames over it, so a reader sees the old file or the new one and never half of one. */
export function atomicWrite(path: string, text: string, mode?: number): void {
  mkdirSync(dirname(path), mode === undefined ? { recursive: true } : { recursive: true, mode: 0o700 });
  const tmp = join(dirname(path), `.augur-${randomUUID()}.tmp`);
  writeFileSync(tmp, text, mode === undefined ? undefined : { mode });
  // On Windows the rename fails while another program holds the target open for a moment, so it is tried a few times before giving up.
  for (let attempt = 0; ; attempt++) {
    try { renameSync(tmp, path); return; }
    catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (attempt >= 5 || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')) { try { rmSync(tmp, { force: true }); } catch { /* left for the next write */ } throw e; }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * (attempt + 1));
    }
  }
}
