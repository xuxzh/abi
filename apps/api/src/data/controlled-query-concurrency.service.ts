import { Injectable } from '@nestjs/common';

export const DEFAULT_PER_USER_QUERY_CONCURRENCY = 3;
export const DEFAULT_GLOBAL_QUERY_CONCURRENCY = 10;

export type ConcurrencyAcquireResult =
  | { readonly ok: true; readonly release: () => void }
  | { readonly ok: false; readonly reason: 'user_limit' | 'global_limit' };

export interface ConcurrencySnapshot {
  readonly globalInFlight: number;
  readonly userInFlight: Record<string, number>;
}

/**
 * In-memory per-user and global concurrency limiter for Controlled Queries.
 * Leases MUST be released in a `finally` block; `release()` is idempotent.
 */
@Injectable()
export class ControlledQueryConcurrencyService {
  private readonly perUserLimit: number;
  private readonly globalLimit: number;
  private globalInFlight = 0;
  private readonly byUser = new Map<string, number>();

  constructor(
    perUserLimit = DEFAULT_PER_USER_QUERY_CONCURRENCY,
    globalLimit = DEFAULT_GLOBAL_QUERY_CONCURRENCY,
  ) {
    this.perUserLimit = Math.max(1, Math.floor(perUserLimit));
    this.globalLimit = Math.max(this.perUserLimit, Math.floor(globalLimit));
  }

  tryAcquire(userId: string): ConcurrencyAcquireResult {
    if (this.globalInFlight >= this.globalLimit) {
      return { ok: false, reason: 'global_limit' };
    }
    const currentUserCount = this.byUser.get(userId) ?? 0;
    if (currentUserCount >= this.perUserLimit) {
      return { ok: false, reason: 'user_limit' };
    }

    this.globalInFlight += 1;
    this.byUser.set(userId, currentUserCount + 1);

    let released = false;
    return {
      ok: true,
      release: () => {
        if (released) return;
        released = true;
        this.globalInFlight = Math.max(0, this.globalInFlight - 1);
        const count = this.byUser.get(userId) ?? 0;
        if (count <= 1) {
          this.byUser.delete(userId);
        } else {
          this.byUser.set(userId, count - 1);
        }
      },
    };
  }

  getSnapshot(): ConcurrencySnapshot {
    const userInFlight: Record<string, number> = {};
    for (const [userId, count] of this.byUser.entries()) {
      userInFlight[userId] = count;
    }
    return {
      globalInFlight: this.globalInFlight,
      userInFlight,
    };
  }
}
