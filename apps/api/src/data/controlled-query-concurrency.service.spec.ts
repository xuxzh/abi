import { describe, expect, it } from 'vitest';
import { ControlledQueryConcurrencyService } from './controlled-query-concurrency.service.js';

describe('ControlledQueryConcurrencyService', () => {
  it('enforces per-user concurrency limit and releases slots idempotently', () => {
    const limiter = new ControlledQueryConcurrencyService(2, 5);

    const a1 = limiter.tryAcquire('user-a');
    const a2 = limiter.tryAcquire('user-a');
    expect(a1.ok).toBe(true);
    expect(a2.ok).toBe(true);

    const a3 = limiter.tryAcquire('user-a');
    expect(a3).toEqual({ ok: false, reason: 'user_limit' });

    // Other users can still acquire up to global limit.
    const b1 = limiter.tryAcquire('user-b');
    expect(b1.ok).toBe(true);

    if (a1.ok) {
      a1.release();
      a1.release(); // idempotent double-release must not underflow
    }
    expect(limiter.getSnapshot()).toEqual({ globalInFlight: 2, userInFlight: { 'user-a': 1, 'user-b': 1 } });

    const aRetry = limiter.tryAcquire('user-a');
    expect(aRetry.ok).toBe(true);

    if (a2.ok) a2.release();
    if (b1.ok) b1.release();
    if (aRetry.ok) aRetry.release();
    expect(limiter.getSnapshot()).toEqual({ globalInFlight: 0, userInFlight: {} });
  });

  it('enforces global concurrency limit across different users', () => {
    const limiter = new ControlledQueryConcurrencyService(3, 3);

    const l1 = limiter.tryAcquire('u1');
    const l2 = limiter.tryAcquire('u2');
    const l3 = limiter.tryAcquire('u3');
    expect(l1.ok && l2.ok && l3.ok).toBe(true);

    expect(limiter.tryAcquire('u4')).toEqual({ ok: false, reason: 'global_limit' });

    if (l2.ok) l2.release();
    const l4 = limiter.tryAcquire('u4');
    expect(l4.ok).toBe(true);
    if (l1.ok) l1.release();
    if (l3.ok) l3.release();
    if (l4.ok) l4.release();
    expect(limiter.getSnapshot().globalInFlight).toBe(0);
  });
});
