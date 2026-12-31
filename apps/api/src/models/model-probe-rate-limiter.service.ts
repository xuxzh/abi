import {
  MODEL_PROBE_MAX_GLOBAL_CONCURRENCY,
  MODEL_PROBE_RATE_LIMIT_PER_MINUTE,
} from '@abi/shared';
import { HttpException, HttpStatus, Inject, Injectable } from '@nestjs/common';
import { CLOCK, type Clock } from '../core/clock/clock.js';
import { PlatformDatabaseService } from '../core/database/platform-database.service.js';

export const PROBE_RATE_LIMIT_SCOPE = 'capability_probe';
// Rate limit buckets expire at window end so daily/startup retention sweeps remove them within 24h (ADR 0004 Q49).
const BUCKET_RETENTION_MS = 0;

export function getNaturalMinuteWindow(now: Date): {
  windowStart: Date;
  nextWindowStart: Date;
  retryAfterSeconds: number;
  expiresAt: Date;
} {
  const windowStartMs = Math.floor(now.getTime() / 60_000) * 60_000;
  const nextWindowStartMs = windowStartMs + 60_000;
  const retryAfterSeconds = Math.max(1, Math.ceil((nextWindowStartMs - now.getTime()) / 1000));
  return {
    windowStart: new Date(windowStartMs),
    nextWindowStart: new Date(nextWindowStartMs),
    retryAfterSeconds,
    expiresAt: new Date(nextWindowStartMs + BUCKET_RETENTION_MS),
  };
}

export interface ProbeSlotHandle {
  readonly release: () => void;
}

@Injectable()
export class ModelProbeRateLimiterService {
  private activeCount = 0;

  constructor(
    @Inject(PlatformDatabaseService) private readonly db: PlatformDatabaseService,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  getActiveConcurrencyCount(): number {
    return this.activeCount;
  }

  async acquireSlot(
    adminUserId: string,
    options?: {
      readonly rateLimitPerMinute?: number;
      readonly maxGlobalConcurrency?: number;
    },
  ): Promise<ProbeSlotHandle> {
    const rateLimit = options?.rateLimitPerMinute ?? MODEL_PROBE_RATE_LIMIT_PER_MINUTE;
    const maxConcurrency = options?.maxGlobalConcurrency ?? MODEL_PROBE_MAX_GLOBAL_CONCURRENCY;

    if (this.activeCount >= maxConcurrency) {
      throw new HttpException(
        {
          errorCode: 'RATE_LIMITED',
          messageKey: 'model.probeConcurrencyLimited',
          retryAfterSeconds: 5,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    this.activeCount += 1;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.activeCount = Math.max(0, this.activeCount - 1);
    };

    try {
      const now = this.clock.now();
      const { windowStart, retryAfterSeconds, expiresAt } = getNaturalMinuteWindow(now);

      const rows = await this.db.query<{ count: number }>(
        `INSERT INTO abi_agent_rate_bucket (scope, subject_key, window_start, count, expires_at)
         VALUES ($1, $2, $3, 1, $4)
         ON CONFLICT (scope, subject_key, window_start) DO UPDATE
         SET count = abi_agent_rate_bucket.count + 1
         WHERE abi_agent_rate_bucket.count < $5
         RETURNING count`,
        [PROBE_RATE_LIMIT_SCOPE, adminUserId, windowStart.toISOString(), expiresAt.toISOString(), rateLimit],
      );

      if (rows.length === 0) {
        release();
        throw new HttpException(
          {
            errorCode: 'RATE_LIMITED',
            messageKey: 'model.probeRateLimited',
            retryAfterSeconds,
          },
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }

      return { release };
    } catch (error) {
      release();
      throw error;
    }
  }
}
