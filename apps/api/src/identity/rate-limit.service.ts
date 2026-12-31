import { Inject, Injectable } from '@nestjs/common';
import { CLOCK, type Clock } from '../core/clock/clock.js';
import { APP_CONFIG, type AppConfig } from '../core/config/app-config.js';

export interface RateLimitCheckResult {
  readonly allowed: boolean;
  readonly remaining: number;
  readonly retryAfterSeconds: number;
}

export interface RateLimitOverrides {
  readonly maxAttempts?: number;
  readonly windowSeconds?: number;
}

const MAX_TRACKED_BUCKETS = 5_000;

@Injectable()
export class RateLimitService {
  private readonly buckets = new Map<string, number[]>();

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  private resolveLimits(overrides?: RateLimitOverrides) {
    return {
      enabled: this.config.authRateLimitEnabled,
      maxAttempts: overrides?.maxAttempts ?? this.config.authRateLimitMaxAttempts,
      windowMs: (overrides?.windowSeconds ?? this.config.authRateLimitWindowSeconds) * 1000,
    };
  }

  private pruneBucket(bucketKey: string, nowMs: number, windowMs: number): number[] {
    const timestamps = this.buckets.get(bucketKey);
    if (!timestamps || timestamps.length === 0) {
      return [];
    }
    const cutoff = nowMs - windowMs;
    const active = timestamps.filter((ts) => ts > cutoff);
    if (active.length === 0) {
      this.buckets.delete(bucketKey);
    } else if (active.length !== timestamps.length) {
      this.buckets.set(bucketKey, active);
    }
    return active;
  }

  private evictIfNeeded(nowMs: number, windowMs: number): void {
    if (this.buckets.size < MAX_TRACKED_BUCKETS) {
      return;
    }
    const cutoff = nowMs - windowMs;
    for (const [key, timestamps] of this.buckets.entries()) {
      const active = timestamps.filter((ts) => ts > cutoff);
      if (active.length === 0) {
        this.buckets.delete(key);
      } else {
        this.buckets.set(key, active);
      }
    }
    // Bound memory even when all tracked keys are still active (FIFO via Map insertion order).
    while (this.buckets.size >= MAX_TRACKED_BUCKETS) {
      const oldestKey = this.buckets.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      this.buckets.delete(oldestKey);
    }
  }

  private buildResult(
    active: readonly number[],
    maxAttempts: number,
    nowMs: number,
    windowMs: number,
  ): RateLimitCheckResult {
    if (active.length < maxAttempts) {
      return {
        allowed: true,
        remaining: maxAttempts - active.length,
        retryAfterSeconds: 0,
      };
    }

    const oldest = active[0] ?? nowMs;
    const retryAfterMs = Math.max(1_000, oldest + windowMs - nowMs);
    return {
      allowed: false,
      remaining: 0,
      retryAfterSeconds: Math.ceil(retryAfterMs / 1000),
    };
  }

  check(bucketKey: string, overrides?: RateLimitOverrides): RateLimitCheckResult {
    const { enabled, maxAttempts, windowMs } = this.resolveLimits(overrides);
    if (!enabled) {
      return { allowed: true, remaining: maxAttempts, retryAfterSeconds: 0 };
    }

    const nowMs = this.clock.now().getTime();
    const active = this.pruneBucket(bucketKey, nowMs, windowMs);
    return this.buildResult(active, maxAttempts, nowMs, windowMs);
  }

  recordFailure(bucketKey: string, overrides?: RateLimitOverrides): RateLimitCheckResult {
    const { enabled, maxAttempts, windowMs } = this.resolveLimits(overrides);
    if (!enabled) {
      return { allowed: true, remaining: maxAttempts, retryAfterSeconds: 0 };
    }

    const nowMs = this.clock.now().getTime();
    this.evictIfNeeded(nowMs, windowMs);
    const active = this.pruneBucket(bucketKey, nowMs, windowMs);
    active.push(nowMs);
    this.buckets.set(bucketKey, active);

    return this.buildResult(active, maxAttempts, nowMs, windowMs);
  }

  reset(bucketKey: string): void {
    this.buckets.delete(bucketKey);
  }

  clearAll(): void {
    this.buckets.clear();
  }
}
