import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';

export function higgsfieldCommand(pathValue: string, platform: NodeJS.Platform = process.platform): string {
  if (platform !== 'win32') return 'higgsfield';
  for (const dir of pathValue.split(';').filter(Boolean)) {
    for (const path of [join(dir, 'higgsfield.exe'), join(dir, 'node_modules', '@higgsfield', 'cli', 'vendor', 'hf.exe')]) {
      if (existsSync(path)) return path;
    }
  }
  return 'higgsfield.exe';
}

export function isHiggsfieldStatus(command: string, args: string[]): boolean {
  return command === 'higgsfield' && args.length === 3 && args[0] === 'account' && args[1] === 'status' && args[2] === '--json';
}

export function runHiggsfieldStatus(pathValue: string, timeoutMs: number): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(higgsfieldCommand(pathValue), ['account', 'status', '--json'], { windowsHide: true, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', overflow = false;
    const cap = 1024 * 1024;
    const timer = setTimeout(() => { child.kill(); reject(new Error('Command timed out')); }, timeoutMs);
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => { stdout += chunk; if (stdout.length > cap) { overflow = true; child.kill(); } });
    child.stderr.on('data', (chunk: string) => { stderr += chunk; if (stderr.length > cap) { overflow = true; child.kill(); } });
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('close', code => { clearTimeout(timer); if (overflow || code === null) reject(new Error('Command failed')); else resolve({ code, stdout, stderr }); });
  });
}
