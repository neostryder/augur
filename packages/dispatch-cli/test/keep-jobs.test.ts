import { afterEach, expect, it, vi } from 'vitest';
import { call } from '@augur/augurd';
import { main, parse } from '../src/cli.js';
import { spawnSync } from 'node:child_process';

vi.mock('@augur/augurd', async original => ({ ...await original<object>(), call: vi.fn() }));
vi.mock('node:child_process', async original => ({ ...await original<object>(), spawnSync: vi.fn(() => ({ status: 0, stdout: '' })) }));
afterEach(() => { vi.restoreAllMocks(); vi.clearAllMocks(); });

const io = (sink: { out: string }) => ({ out: (s: string) => { sink.out += s; }, err: () => {}, stdin: () => '', env: {}, cwd: '.' });

it('stops only the service and touches no other process', async () => {
  const servicePid = 900001;
  vi.mocked(call).mockResolvedValue({ pid: servicePid } as never);
  const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
  const sink = { out: '' };
  expect(parse(['service', 'stop', '--keep-jobs']).flags.get('keep-jobs')).toBe(true);
  expect(await main(['service', 'stop', '--keep-jobs', '--json'], io(sink))).toBe(0);
  expect(JSON.parse(sink.out)).toEqual({ stopping: true });
  expect(vi.mocked(call).mock.calls.map(c => c[0])).toEqual(['ping']);
  if (process.platform === 'win32') {
    expect(vi.mocked(spawnSync).mock.calls.map(c => c[1])).toEqual([['/PID', String(servicePid), '/F']]);
    expect(kill).not.toHaveBeenCalled();
  } else expect(kill.mock.calls).toEqual([[servicePid]]);
});

it('reports a service that is already stopped', async () => {
  vi.mocked(call).mockRejectedValue(new Error());
  const sink = { out: '' };
  expect(await main(['service', 'stop', '--keep-jobs', '--json'], io(sink))).toBe(0);
  expect(JSON.parse(sink.out)).toEqual({ running: false });
  expect(spawnSync).not.toHaveBeenCalled();
});

it('rejects conflicting stop flags before touching processes', async () => {
  for (const flag of ['--wait', '--if-idle']) {
    expect(await main(['service', 'stop', '--keep-jobs', flag], { out: () => {}, err: () => {}, stdin: () => '', env: {}, cwd: '.' })).toBe(1);
  }
  expect(call).not.toHaveBeenCalled();
  expect(spawnSync).not.toHaveBeenCalled();
});
