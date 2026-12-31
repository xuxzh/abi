import { describe, expect, it } from 'vitest';
import { CLOCK, SystemClock, type Clock } from './clock.js';

describe('core clock abstraction', () => {
  it('returns current Date instances from SystemClock and supports deterministic fake clocks', () => {
    const systemClock = new SystemClock();
    const before = Date.now();
    const now = systemClock.now();
    const after = Date.now();

    expect(now).toBeInstanceOf(Date);
    expect(now.getTime()).toBeGreaterThanOrEqual(before);
    expect(now.getTime()).toBeLessThanOrEqual(after);
    expect(typeof CLOCK).toBe('symbol');

    const fixed = new Date('2026-12-31T08:00:00.000Z');
    const fakeClock: Clock = { now: () => new Date(fixed.getTime()) };
    expect(fakeClock.now().toISOString()).toBe('2026-12-31T08:00:00.000Z');
  });
});
