export interface NaturalMinuteWindow {
  windowStart: Date;
  nextWindowStart: Date;
  retryAfterSeconds: number;
  expiresAt: Date;
}

/**
 * Computes the UTC natural-minute rate-limit bucket window for a given timestamp.
 * Optionally extends `expiresAt` beyond window end via `retentionMs`.
 */
export function getNaturalMinuteWindow(now: Date, retentionMs = 0): NaturalMinuteWindow {
  const windowStartMs = Math.floor(now.getTime() / 60_000) * 60_000;
  const nextWindowStartMs = windowStartMs + 60_000;
  const retryAfterSeconds = Math.max(1, Math.ceil((nextWindowStartMs - now.getTime()) / 1000));
  return {
    windowStart: new Date(windowStartMs),
    nextWindowStart: new Date(nextWindowStartMs),
    retryAfterSeconds,
    expiresAt: new Date(nextWindowStartMs + retentionMs),
  };
}
