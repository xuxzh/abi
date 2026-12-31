import { describe, expect, it } from 'vitest';
import {
  classifyModelRetry,
  computeRetryDelayMs,
  isPreConnectNetworkError,
  parseRetryAfterMs,
} from './model-retry-policy.js';

describe('model-retry-policy', () => {
  describe('parseRetryAfterMs', () => {
    it('parses integer delta-seconds within cap', () => {
      expect(parseRetryAfterMs('2', 1_000_000)).toBe(2_000);
      expect(parseRetryAfterMs('0', 1_000_000)).toBe(0);
      expect(parseRetryAfterMs(' 10 ', 1_000_000)).toBe(10_000);
    });

    it('rejects negative, malformed, or excessive delta-seconds', () => {
      expect(parseRetryAfterMs('-1', 1_000_000)).toBeNull();
      expect(parseRetryAfterMs('abc', 1_000_000)).toBeNull();
      expect(parseRetryAfterMs('31', 1_000_000)).toBeNull();
      expect(parseRetryAfterMs(null, 1_000_000)).toBeNull();
      expect(parseRetryAfterMs('', 1_000_000)).toBeNull();
    });

    it('parses HTTP-date relative to nowMs and clamps past dates to 0', () => {
      const nowMs = Date.parse('2026-12-31T10:00:00.000Z');
      expect(parseRetryAfterMs('Thu, 31 Dec 2026 10:00:05 GMT', nowMs)).toBe(5_000);
      expect(parseRetryAfterMs('Thu, 31 Dec 2026 09:59:55 GMT', nowMs)).toBe(0);
      expect(parseRetryAfterMs('Thu, 31 Dec 2026 10:02:00 GMT', nowMs)).toBeNull();
    });
  });

  describe('computeRetryDelayMs', () => {
    it('uses 500ms and 1500ms base backoff with bounded jitter', () => {
      expect(
        computeRetryDelayMs({
          retryIndex: 0,
          retryAfterHeader: null,
          nowMs: 0,
          remainingTaskMs: 10_000,
          rng: () => 0,
        }),
      ).toBe(500);
      expect(
        computeRetryDelayMs({
          retryIndex: 0,
          retryAfterHeader: null,
          nowMs: 0,
          remainingTaskMs: 10_000,
          rng: () => 0.5,
        }),
      ).toBe(550);
      expect(
        computeRetryDelayMs({
          retryIndex: 1,
          retryAfterHeader: null,
          nowMs: 0,
          remainingTaskMs: 10_000,
          rng: () => 1,
        }),
      ).toBe(1800);
    });

    it('prefers reasonable Retry-After header over backoff schedule', () => {
      expect(
        computeRetryDelayMs({
          retryIndex: 0,
          retryAfterHeader: '3',
          nowMs: 0,
          remainingTaskMs: 10_000,
          rng: () => 0.9,
        }),
      ).toBe(3_000);
    });

    it('returns null when computed delay would meet or exceed remaining task timeout', () => {
      expect(
        computeRetryDelayMs({
          retryIndex: 1,
          retryAfterHeader: null,
          nowMs: 0,
          remainingTaskMs: 1_500,
          rng: () => 0,
        }),
      ).toBeNull();
      expect(
        computeRetryDelayMs({
          retryIndex: 0,
          retryAfterHeader: '5',
          nowMs: 0,
          remainingTaskMs: 4_999,
          rng: () => 0,
        }),
      ).toBeNull();
    });
  });

  describe('isPreConnectNetworkError', () => {
    it('identifies explicit pre-connect socket/DNS failures', () => {
      expect(isPreConnectNetworkError(Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }))).toBe(true);
      expect(isPreConnectNetworkError(Object.assign(new Error('dns'), { cause: { code: 'ENOTFOUND' } }))).toBe(true);
      expect(isPreConnectNetworkError(new Error('getaddrinfo EAI_AGAIN api.example.com'))).toBe(true);
    });

    it('does not treat generic or post-send errors as pre-connect', () => {
      expect(isPreConnectNetworkError(new Error('stream interrupted'))).toBe(false);
      expect(isPreConnectNetworkError(Object.assign(new Error('reset'), { code: 'ECONNRESET' }))).toBe(false);
    });
  });

  describe('classifyModelRetry', () => {
    const base = {
      httpStatus: null as number | null,
      errorCode: 'UPSTREAM_ERROR',
      hasEmittedOutput: false,
      isAborted: false,
      isSecurityTerminated: false,
      isBudgetExhausted: false,
      isPreConnectFailure: false,
      isOutcomeUnknown: false,
    };

    it('allows retry for pre-connect failure, 429, 503, and confirmed pre-generation 502/504', () => {
      expect(classifyModelRetry({ ...base, isPreConnectFailure: true, errorCode: 'modelProvider.connectionFailed' })).toBe('pre_connect');
      expect(classifyModelRetry({ ...base, httpStatus: 429, errorCode: 'HTTP_429' })).toBe('rate_limited');
      expect(classifyModelRetry({ ...base, httpStatus: 503, errorCode: 'HTTP_503' })).toBe('service_unavailable');
      expect(classifyModelRetry({ ...base, httpStatus: 502, errorCode: 'HTTP_502' })).toBe('temporary_gateway');
      expect(classifyModelRetry({ ...base, httpStatus: 504, errorCode: 'HTTP_504' })).toBe('temporary_gateway');
    });

    it('never retries after output emitted, unknown outcome, abort, revocation, budget exhaustion, or tool execution', () => {
      expect(classifyModelRetry({ ...base, httpStatus: 429, hasEmittedOutput: true })).toBeNull();
      expect(classifyModelRetry({ ...base, httpStatus: 503, isOutcomeUnknown: true })).toBeNull();
      expect(classifyModelRetry({ ...base, httpStatus: 429, isAborted: true })).toBeNull();
      expect(classifyModelRetry({ ...base, httpStatus: 429, isSecurityTerminated: true })).toBeNull();
      expect(classifyModelRetry({ ...base, httpStatus: 429, isBudgetExhausted: true })).toBeNull();
      expect(classifyModelRetry({ ...base, httpStatus: 429, isToolExecution: true })).toBeNull();
    });

    it('never retries auth, bad request, protocol, redirect, tls, or timeout errors', () => {
      for (const status of [400, 401, 403, 404, 405, 408, 409, 413, 415, 422, 500]) {
        expect(classifyModelRetry({ ...base, httpStatus: status, errorCode: `HTTP_${status}` })).toBeNull();
      }
      for (const errorCode of [
        'ABORTED',
        'TASK_TIMEOUT',
        'REQUEST_TIMEOUT',
        'UPSTREAM_IDLE_TIMEOUT',
        'MODEL_CALL_BUDGET_EXCEEDED',
        'PROTOCOL_ERROR',
        'modelProvider.redirectBlocked',
        'modelProvider.tlsFailed',
      ]) {
        expect(classifyModelRetry({ ...base, isPreConnectFailure: true, errorCode })).toBeNull();
      }
    });
  });
});
