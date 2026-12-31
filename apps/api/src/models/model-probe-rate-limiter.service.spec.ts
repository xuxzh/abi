import { HttpException, HttpStatus } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import type { Clock } from '../core/clock/clock.js';
import type { PlatformDatabaseService } from '../core/database/platform-database.service.js';
import {
  ModelProbeRateLimiterService,
  getNaturalMinuteWindow,
} from './model-probe-rate-limiter.service.js';

function createClock(iso: string): Clock {
  const fixed = new Date(iso);
  return { now: () => fixed };
}

describe('ModelProbeRateLimiterService', () => {
  it('computes natural minute window and retry-after seconds accurately', () => {
    const window = getNaturalMinuteWindow(new Date('2026-12-31T10:15:42.200Z'));
    expect(window.windowStart.toISOString()).toBe('2026-12-31T10:15:00.000Z');
    expect(window.nextWindowStart.toISOString()).toBe('2026-12-31T10:16:00.000Z');
    expect(window.retryAfterSeconds).toBe(18);
  });

  it('rejects with 429 when global concurrency limit (2) is reached without touching DB', async () => {
    const query = vi.fn().mockResolvedValue([{ count: 1 }]);
    const db = { query } as unknown as PlatformDatabaseService;
    const limiter = new ModelProbeRateLimiterService(db, createClock('2026-12-31T10:15:10.000Z'));

    const s1 = await limiter.acquireSlot('admin-1');
    const s2 = await limiter.acquireSlot('admin-2');
    expect(limiter.getActiveConcurrencyCount()).toBe(2);

    await expect(limiter.acquireSlot('admin-3')).rejects.toMatchObject({
      status: HttpStatus.TOO_MANY_REQUESTS,
    });
    expect(query).toHaveBeenCalledTimes(2);

    s1.release();
    s1.release(); // idempotent release
    expect(limiter.getActiveConcurrencyCount()).toBe(1);

    const s3 = await limiter.acquireSlot('admin-3');
    expect(limiter.getActiveConcurrencyCount()).toBe(2);
    s2.release();
    s3.release();
    expect(limiter.getActiveConcurrencyCount()).toBe(0);
  });

  it('rejects with 429 and releases concurrency slot when PG minute bucket is exhausted', async () => {
    const query = vi.fn().mockResolvedValue([]);
    const db = { query } as unknown as PlatformDatabaseService;
    const limiter = new ModelProbeRateLimiterService(db, createClock('2026-12-31T10:15:45.000Z'));

    let caught: unknown;
    try {
      await limiter.acquireSlot('admin-1');
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(HttpException);
    expect((caught as HttpException).getStatus()).toBe(HttpStatus.TOO_MANY_REQUESTS);
    expect((caught as HttpException).getResponse()).toMatchObject({
      errorCode: 'RATE_LIMITED',
      messageKey: 'model.probeRateLimited',
      retryAfterSeconds: 15,
    });
    expect(limiter.getActiveConcurrencyCount()).toBe(0);
  });
});
