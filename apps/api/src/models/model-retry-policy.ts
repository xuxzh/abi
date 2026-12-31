import {
  TASK_RETRY_BASE_DELAYS_MS,
  TASK_RETRY_JITTER_RATIO,
  TASK_RETRY_MAX_RETRY_AFTER_MS,
} from '@abi/shared';

export type ModelRetryReason =
  | 'pre_connect'
  | 'rate_limited'
  | 'service_unavailable'
  | 'temporary_gateway';

export interface RetryClassificationInput {
  readonly httpStatus: number | null;
  readonly errorCode: string;
  readonly hasEmittedOutput: boolean;
  readonly isAborted: boolean;
  readonly isSecurityTerminated: boolean;
  readonly isBudgetExhausted: boolean;
  readonly isPreConnectFailure: boolean;
  readonly isOutcomeUnknown: boolean;
  readonly isToolExecution?: boolean;
}

const NON_RETRYABLE_ERROR_CODES = new Set([
  'ABORTED',
  'TASK_TIMEOUT',
  'REQUEST_TIMEOUT',
  'UPSTREAM_IDLE_TIMEOUT',
  'MODEL_CALL_BUDGET_EXCEEDED',
  'CONTEXT_WINDOW_EXCEEDED',
  'CREDENTIAL_UNAVAILABLE',
  'PROTOCOL_ERROR',
  'modelProvider.redirectBlocked',
  'modelProvider.tlsFailed',
  'modelProvider.hostBlocked',
  'modelProvider.httpBlocked',
  'USER_ACCESS_REVOKED',
  'MODEL_ACCESS_REVOKED',
  'MODEL_DISABLED',
  'PROVIDER_CONFIG_CHANGED',
  'MODEL_CONFIG_CHANGED',
]);

const PRE_CONNECT_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EADDRNOTAVAIL',
]);

const PRE_CONNECT_MESSAGE_PATTERN = /\b(ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|EADDRNOTAVAIL)\b/;

function extractErrorCode(error: unknown): string | null {
  if (!error || typeof error !== 'object') return null;
  if ('code' in error && typeof (error as { code?: unknown }).code === 'string') {
    return (error as { code: string }).code;
  }
  if ('cause' in error && (error as { cause?: unknown }).cause) {
    return extractErrorCode((error as { cause: unknown }).cause);
  }
  return null;
}

/**
 * Identifies socket/DNS failures guaranteed to have occurred before an HTTP request reached upstream.
 * Intentionally excludes ambiguous mid-stream errors such as ECONNRESET.
 */
export function isPreConnectNetworkError(error: unknown): boolean {
  const code = extractErrorCode(error);
  if (code && PRE_CONNECT_ERROR_CODES.has(code)) {
    return true;
  }
  const message =
    error instanceof Error
      ? `${error.message} ${error.cause instanceof Error ? error.cause.message : ''}`
      : typeof error === 'string'
        ? error
        : '';
  return PRE_CONNECT_MESSAGE_PATTERN.test(message);
}

/**
 * Strict deny-by-default retry classifier (ADR 0004 Q45).
 */
export function classifyModelRetry(input: RetryClassificationInput): ModelRetryReason | null {
  if (
    input.hasEmittedOutput ||
    input.isAborted ||
    input.isSecurityTerminated ||
    input.isBudgetExhausted ||
    input.isOutcomeUnknown ||
    input.isToolExecution
  ) {
    return null;
  }

  if (NON_RETRYABLE_ERROR_CODES.has(input.errorCode)) {
    return null;
  }

  if (input.isPreConnectFailure) {
    return 'pre_connect';
  }

  if (input.httpStatus === 429) {
    return 'rate_limited';
  }
  if (input.httpStatus === 503) {
    return 'service_unavailable';
  }
  if (input.httpStatus === 502 || input.httpStatus === 504) {
    return 'temporary_gateway';
  }

  return null;
}

/**
 * Parses an HTTP `Retry-After` header (delta-seconds or HTTP-date).
 * Returns null if missing, malformed, or beyond the server cap.
 */
export function parseRetryAfterMs(
  headerValue: string | null | undefined,
  nowMs: number,
  maxRetryAfterMs: number = TASK_RETRY_MAX_RETRY_AFTER_MS,
): number | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  if (trimmed.length === 0) return null;

  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isSafeInteger(seconds) || seconds < 0) return null;
    const ms = seconds * 1_000;
    return ms <= maxRetryAfterMs ? ms : null;
  }

  const targetMs = Date.parse(trimmed);
  if (Number.isNaN(targetMs)) return null;
  const deltaMs = Math.max(0, targetMs - nowMs);
  return deltaMs <= maxRetryAfterMs ? deltaMs : null;
}

/**
 * Computes the next backoff delay in milliseconds.
 * Honors reasonable `Retry-After`; otherwise uses 500ms, 1500ms + jitter [0, 20%].
 * Returns null if the delay would meet or exceed `remainingTaskMs`.
 */
export function computeRetryDelayMs(input: {
  readonly retryIndex: number;
  readonly retryAfterHeader: string | null | undefined;
  readonly nowMs: number;
  readonly remainingTaskMs: number;
  readonly rng?: () => number;
}): number | null {
  const retryAfterMs = parseRetryAfterMs(input.retryAfterHeader, input.nowMs);
  let delayMs: number;
  if (retryAfterMs !== null) {
    delayMs = retryAfterMs;
  } else {
    const idx = Math.min(
      Math.max(0, input.retryIndex),
      TASK_RETRY_BASE_DELAYS_MS.length - 1,
    );
    const baseMs = TASK_RETRY_BASE_DELAYS_MS[idx]!;
    const rawSample = input.rng ? input.rng() : Math.random();
    const clampedSample = Math.min(1, Math.max(0, rawSample));
    delayMs = Math.round(baseMs * (1 + clampedSample * TASK_RETRY_JITTER_RATIO));
  }

  if (delayMs >= input.remainingTaskMs) {
    return null;
  }
  return delayMs;
}
