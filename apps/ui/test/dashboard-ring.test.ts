import { describe, expect, it } from 'vitest';
import type { Meter } from '@augur/core';
import { ringOrder } from '../src/views/dashboard';

const session: Meter = { id: 'session', label: 'Session', usedPct: 20, windowSeconds: 18000 };
const week: Meter = { id: 'week', label: 'Weekly', usedPct: 30, windowSeconds: 604800 };

describe('usage ring order', () => {
  it('places the weekly meter outside when the five-hour meter comes first', () => {
    expect(ringOrder([session, week])).toEqual({ outer: week, inner: session });
  });

  it('keeps the weekly meter outside when it comes first', () => {
    expect(ringOrder([week, session])).toEqual({ outer: week, inner: session });
  });

  it('keeps the original order when the windows are equal', () => {
    const equal = { ...week, windowSeconds: session.windowSeconds };
    expect(ringOrder([session, equal])).toEqual({ outer: session, inner: equal });
  });

  it('keeps the original order when either window is missing', () => {
    const missing: Meter = { id: 'unknown', label: 'Unknown', usedPct: 40 };
    const unknown = { ...missing, windowSeconds: null };
    expect(ringOrder([missing, week])).toEqual({ outer: missing, inner: week });
    expect(ringOrder([week, unknown])).toEqual({ outer: week, inner: unknown });
  });

  it('places a single meter on the outer ring only', () => {
    expect(ringOrder([session])).toEqual({ outer: session, inner: undefined });
  });
});
