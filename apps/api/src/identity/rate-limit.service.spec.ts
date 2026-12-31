import { describe, expect, it } from 'vitest';
import type { Clock } from '../core/clock/clock.js';
import type { AppConfig } from '../core/config/app-config.js';
import { RateLimitService } from './rate-limit.service.js';

function makeConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    nodeEnv: 'test',
    port: 3400,
    host: '127.0.0.1',
    platformDbUrl: 'postgresql://abi_app:pw@127.0.0.1:55401/abi',
    platformDbPoolMax: 4,
    jwtSecret: 'x'.repeat(32),
    dataSourceSecretKey: Buffer.alloc(32, 1).toString('base64'),
    bootstrapAdminToken: 'b'.repeat(32),
    accessTokenTtlSeconds: 900,
    authRateLimitEnabled: true,
    authRateLimitWindowSeconds: 300,
    authRateLimitMaxAttempts: 3,
    storagePath: './storage',
    sandboxStatus: 'placeholder',
    modelConfigured: false,
    ...overrides,
  };
}

describe('RateLimitService', () => {
  it('blocks after reaching max failures within sliding window and recovers after window elapses', () => {
    let currentMs = Date.parse('2026-12-31T10:00:00.000Z');
    const clock: Clock = { now: () => new Date(currentMs) };
    const service = new RateLimitService(makeConfig(), clock);

    const keyA = 'auth.login:127.0.0.1:alice';
    const keyB = 'auth.login:127.0.0.1:bob';

    expect(service.check(keyA).allowed).toBe(true);
    service.recordFailure(keyA);
    currentMs += 10_000;
    service.recordFailure(keyA);
    currentMs += 10_000;
    service.recordFailure(keyA);

    const blocked = service.check(keyA);
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterSeconds).toBeGreaterThan(0);

    // Different key is unaffected
    expect(service.check(keyB).allowed).toBe(true);

    // Advance past the first attempt's 300s window -> oldest attempt expires, slot reopens
    currentMs = Date.parse('2026-12-31T10:05:01.000Z');
    expect(service.check(keyA).allowed).toBe(true);
  });

  it('resets bucket on success and respects disabled flag', () => {
    const clock: Clock = { now: () => new Date('2026-12-31T10:00:00.000Z') };
    const service = new RateLimitService(makeConfig({ authRateLimitMaxAttempts: 2 }), clock);
    const key = 'setup.bootstrap:127.0.0.1:bootstrap';

    service.recordFailure(key);
    service.recordFailure(key);
    expect(service.check(key).allowed).toBe(false);

    service.reset(key);
    expect(service.check(key).allowed).toBe(true);

    const disabledService = new RateLimitService(
      makeConfig({ authRateLimitEnabled: false, authRateLimitMaxAttempts: 1 }),
      clock,
    );
    disabledService.recordFailure(key);
    disabledService.recordFailure(key);
    expect(disabledService.check(key).allowed).toBe(true);
  });

  it('bounds tracked buckets via FIFO eviction under an active-key flood', () => {
    let currentMs = Date.parse('2026-12-31T10:00:00.000Z');
    const clock: Clock = { now: () => new Date(currentMs) };
    const service = new RateLimitService(
      makeConfig({ authRateLimitMaxAttempts: 1, authRateLimitWindowSeconds: 300 }),
      clock,
    );

    // Fill 5,000 active distinct keys (none expired).
    for (let i = 0; i < 5_000; i += 1) {
      service.recordFailure(`auth.login:10.0.0.1:user-${i}`);
    }
    // Oldest key is currently tracked and blocked.
    expect(service.check('auth.login:10.0.0.1:user-0').allowed).toBe(false);

    // Adding one more active key must evict the oldest active key (user-0).
    currentMs += 1_000;
    service.recordFailure('auth.login:10.0.0.1:user-5000');

    expect(service.check('auth.login:10.0.0.1:user-0').allowed).toBe(true);
    expect(service.check('auth.login:10.0.0.1:user-5000').allowed).toBe(false);
  });
});
