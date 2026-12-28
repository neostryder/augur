import { describe, expect, it } from 'vitest';
import type { UpdateState } from '@augur/core';
import { showTrayUpdate, trayPulseDelay, trayPulsePhase, trayTooltip } from '../src/trayicon';

const available: UpdateState = { version: '1.5.0', status: 'available', available: { version: '1.6.0-edge.4' }, changes: null };

describe('the tray update arrow', () => {
  it('shows for available, package-managed, and installing updates', () => {
    expect(showTrayUpdate(available)).toBe(true);
    expect(showTrayUpdate({ ...available, available: { version: '1.6.0', managedBy: 'pacman' } })).toBe(true);
    expect(showTrayUpdate({ ...available, status: 'installing' })).toBe(true);
  });

  it.each(['idle', 'checking', 'current', 'error'] as const)('hides during %s', (status) => {
    expect(showTrayUpdate({ ...available, status })).toBe(false);
  });

  it('breathes smoothly over 1.6 seconds', () => {
    expect(trayPulsePhase(0)).toBe(1);
    expect(trayPulsePhase(400)).toBeCloseTo(0.5);
    expect(trayPulsePhase(800)).toBe(0);
    expect(trayPulsePhase(1200)).toBeCloseTo(0.5);
    expect(trayPulsePhase(1600)).toBe(1);
    expect(trayPulsePhase(1725)).toBeCloseTo(trayPulsePhase(125));
  });

  it('schedules at eight frames per second only with a visible arrow and motion enabled', () => {
    expect(trayPulseDelay(available, true, true, false)).toBe(125);
    expect(trayPulseDelay({ ...available, status: 'installing' }, true, true, false)).toBe(125);
    expect(trayPulseDelay({ ...available, status: 'current' }, true, true, false)).toBeNull();
    expect(trayPulseDelay(available, false, true, false)).toBeNull();
    expect(trayPulseDelay(available, true, false, false)).toBeNull();
    expect(trayPulseDelay(available, true, true, true)).toBeNull();
  });

  it('keeps usage first and reserves tooltip space for the complete version', () => {
    const usage = 'Claude 75% 5h';
    const tooltip = trayTooltip(usage, available);
    expect(tooltip).toBe(usage + '\nUpdate available: 1.6.0-edge.4');
    expect(trayTooltip(usage, { ...available, status: 'installing' })).toBe(tooltip);
    expect(trayTooltip(usage, { ...available, status: 'current' })).toBe(usage);
    const long = trayTooltip(usage + '\n' + 'x'.repeat(125), available);
    expect(long.length).toBeLessThanOrEqual(127);
    expect(long).toMatch(/\nUpdate available: 1\.6\.0-edge\.4$/);
  });

  it('keeps sign-in and verification warnings intact when an update is available', () => {
    const warnings = ['Claude: Sign-in required', 'Codex: Sign-in required', 'SpaceXSI: Browser verification required', 'OpenAI: Browser verification required'].join('\n');
    expect(warnings.length).toBeLessThanOrEqual(127);
    expect(trayTooltip(warnings, available)).toBe(warnings);
  });
});
