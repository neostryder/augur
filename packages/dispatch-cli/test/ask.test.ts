import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startService } from '@augur/augurd';
import { ASK_TEXT } from '@augur/dispatch-protocol';
import { JOBHOST, makeEnv } from '../../augurd/test/harness.js';
import { main } from '../src/cli.js';

vi.setConfig({ testTimeout: 60000 });
const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });

async function ask(askCommand: string[]) {
  const e = makeEnv();
  const pipe = process.platform === 'win32' ? `\\\\.\\pipe\\augurd-ask-${Date.now()}-${Math.floor(Math.random() * 1e6)}` : join(e.root, 'ask.sock');
  writeFileSync(join(e.dir, 'config.json'), JSON.stringify({ askCommand, jobhostPath: existsSync(JOBHOST) ? JOBHOST : null }));
  const svc = await startService({ dir: e.dir, home: e.home, pipe, routesPath: e.routesPath, engine: false });
  cleanup.push(async () => { await svc.stop().catch(() => {}); e.dispose(); });
  return async (args: string[]) => {
    let out = '', err = '';
    const code = await main(['ask', ...args], { out: text => { out += text; }, err: text => { err += text; }, stdin: () => '', env: { ...process.env, AUGURD_DATA: e.dir, AUGURD_PIPE: pipe }, cwd: e.root });
    return { code, out, err };
  };
}

describe('augur ask', () => {
  it('prints the reply to the question and its choices', async () => {
    const run = await ask([process.execPath, '-e', `let s='';process.stdin.on('data',d=>s+=d).on('end',()=>process.stdout.write(JSON.parse(s).choices.join('+')))`]);
    expect(await run(['May I merge?', '--choice', 'Yes', '--choice', 'No'])).toMatchObject({ code: 0, out: 'Yes+No\n' });
  });

  it('says to run it again when no reply has come in time', async () => {
    const run = await ask([process.execPath, '-e', 'setTimeout(()=>{},60000)']);
    const result = await run(['May I deploy?', '--timeout', '0']);
    expect(result.code).toBe(124);
    expect(result.out).toContain(ASK_TEXT.stillWaiting);
  });

  it('explains a missing setting and a missing question', async () => {
    const run = await ask([]);
    const off = await run(['May I send it?']);
    expect(off.code).toBe(1);
    expect(off.err).toContain('config.json');
    expect(await run([])).toMatchObject({ code: 1, err: `${ASK_TEXT.usage}\n` });
  });
});
