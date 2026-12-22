// Stands in for a harness in tests. Reads directives from standard input, one per line:
//   SLEEP n | WRITE file | WAIT-FOR file | EXIT n | GRANDCHILD marker | ESCAPE marker | HANG | BUSY n | ENV NAME | FLOOD mb | STDOUT-JSON json | SUBMIT-CHILD
// Understands the arguments `codex exec` gets: `-o <file>` receives the final message, and `--json` makes it print a turn.completed event.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const args = process.argv.slice(2);
const outFile = args.includes('-o') ? args[args.indexOf('-o') + 1] : null;
// The safety fallback allows time for prompt delivery on loaded runners.
const STDIN_FALLBACK_MS = 10_000;
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', d => { input += d; });
process.stdin.on('end', run);
setTimeout(() => { if (!input) run(); }, STDIN_FALLBACK_MS).unref?.();
let started = false;

async function run() {
  if (started) return; started = true;
  let sleep = 0, code = 0, hang = false;
  const echo = [];
  for (const line of input.split('\n')) {
    const [cmd, ...rest] = line.trim().split(/\s+/), arg = rest.join(' ');
    if (cmd === 'SLEEP') sleep = Number(arg);
    else if (cmd === 'WAIT-FOR') { while (!existsSync(arg)) await delay(20); }
    else if (cmd === 'WRITE') writeFileSync(arg, 'artifact\n');
    else if (cmd === 'WRITE-JSON') { const [path, content] = JSON.parse(arg); mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, content); }
    else if (cmd === 'ASSERT-NO-GIT' && existsSync('.git')) throw new Error('the workspace already has .git');
    else if (cmd === 'EXIT') code = Number(arg);
    else if (cmd === 'HANG') hang = true;
    else if (cmd === 'BUSY') { const until = Date.now() + Number(arg) * 1000; while (Date.now() < until) { /* burns processor time and prints nothing */ } }
    else if (cmd === 'ENV') echo.push(`ENV ${arg}=${process.env[arg] ?? '<unset>'}`);
    else if (cmd === 'STDOUT-JSON') echo.push(line.slice('STDOUT-JSON '.length));
    else if (cmd === 'GRANDCHILD') spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)', arg], { stdio: 'ignore', windowsHide: true });
    else if (cmd === 'ESCAPE') spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)', arg], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    else if (cmd === 'FLOOD') { const chunk = 'héllo 世界 '.repeat(64) + '\n'; for (let i = 0; i < Number(arg) * 1024 * 1024 / chunk.length; i++) process.stdout.write(chunk); }
  }
  if (/^READ-ONLY TASK\./.test(input)) echo.push('TIER read');
  for (const e of echo) console.log(e);
  if (args.includes('--json') && !hang) console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1200, cached_input_tokens: 1000, output_tokens: 34, reasoning_output_tokens: 5 } }));
  if (outFile) writeFileSync(outFile, 'final message');
  if (hang) { setInterval(() => {}, 1000); return; }
  setTimeout(() => process.exit(code), sleep * 1000);
}
