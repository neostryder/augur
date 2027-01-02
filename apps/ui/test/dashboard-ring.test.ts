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

  it('keeps the Claude API credit outside, where the center figure comes from, when the budget window is longer', () => {
    const credit: Meter = { id: 'monthly_credit', label: 'Monthly credit', usedPct: 8.7, windowSeconds: 2493547 };
    const budget: Meter = { id: 'monthly_budget', label: 'Monthly budget', usedPct: 80.9, windowSeconds: 2592000 };
    expect(ringOrder([credit, budget])).toEqual({ outer: credit, inner: budget });
  });

  it('places a single meter on the outer ring only', () => {
    expect(ringOrder([session])).toEqual({ outer: session, inner: undefined });
  });
});
