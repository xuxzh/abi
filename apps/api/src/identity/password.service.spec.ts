import { DEFAULT_SYSTEM_SETTINGS } from '@abi/shared';
import { BadRequestException } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import type { PlatformDatabaseService } from '../core/database/platform-database.service.js';
import { runWithLocale } from '../core/http/request-context.js';
import { PasswordService } from './password.service.js';
import { constantTimeEqualSha256, generateOpaqueToken, sha256Hex } from './token.util.js';

function createMockDb(policyValue: unknown = DEFAULT_SYSTEM_SETTINGS['security.passwordPolicy']) {
  return {
    getRepository: () => ({
      findOne: async () => (policyValue === undefined ? null : { value: policyValue }),
    }),
  } as unknown as PlatformDatabaseService;
}

describe('PasswordService and token utilities', () => {
  it('hashes passwords with scrypt and verifies with timingSafeEqual', async () => {
    const service = new PasswordService(createMockDb());
    const hash1 = await service.hashPassword('StrongPass!23');
    const hash2 = await service.hashPassword('StrongPass!23');

    expect(hash1).toMatch(/^scrypt\$N=\d+\$r=\d+\$p=\d+\$[0-9a-f]+\$[0-9a-f]+$/);
    expect(hash1).not.toBe(hash2);
    expect(await service.verifyPassword('StrongPass!23', hash1)).toBe(true);
    expect(await service.verifyPassword('WrongPass!23', hash1)).toBe(false);
    expect(await service.verifyPassword('StrongPass!23', 'malformed-hash')).toBe(false);
  });

  it('enforces database password policy with localized field errors without echoing password', async () => {
    const service = new PasswordService(
      createMockDb({ minLength: 10, requireCharClasses: 3, forbiddenUsername: true }),
    );

    await expect(
      service.assertPasswordPolicy('GoodPass9!', { username: 'alice' }),
    ).resolves.toBeUndefined();

    let caught: unknown;
    try {
      await runWithLocale('en', () =>
        service.assertPasswordPolicy('alice12', { username: 'alice', field: 'password' }),
      );
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(BadRequestException);
    const body = (caught as BadRequestException).getResponse() as {
      errorCode: string;
      messageKey: string;
      errors: Array<{ field: string; code: string; message: string }>;
    };
    expect(body.errorCode).toBe('VALIDATION_ERROR');
    expect(body.messageKey).toBe('auth.passwordPolicyViolation');
    expect(body.errors.map((e) => e.code)).toEqual([
      'TOO_SHORT',
      'CHAR_CLASSES',
      'CONTAINS_USERNAME',
    ]);
    expect(JSON.stringify(body)).not.toContain('alice12');
  });

  it('generates opaque tokens and performs constant-time SHA-256 comparison', () => {
    const token1 = generateOpaqueToken(32);
    const token2 = generateOpaqueToken(32);
    expect(token1).not.toBe(token2);
    expect(token1.length).toBeGreaterThanOrEqual(40);
    expect(sha256Hex('abc')).toHaveLength(64);
    expect(constantTimeEqualSha256('bootstrap-secret-1', 'bootstrap-secret-1')).toBe(true);
    expect(constantTimeEqualSha256('bootstrap-secret-1', 'bootstrap-secret-2')).toBe(false);
    expect(constantTimeEqualSha256('short', 'much-longer-token')).toBe(false);
  });
});
