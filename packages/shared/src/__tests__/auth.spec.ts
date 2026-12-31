import { describe, expect, it } from 'vitest';
import {
  AuthMeResponseSchema,
  AuthTokenResponseSchema,
  BootstrapRequestSchema,
  LoginRequestSchema,
  LogoutResponseSchema,
  SetupStatusResponseSchema,
  countPasswordCharClasses,
  formatPasswordViolationMessage,
  validatePasswordAgainstPolicy,
} from '../auth.js';

describe('@abi/shared auth contracts and password policy', () => {
  it('validates setup status, bootstrap, login, auth token, me, and logout schemas', () => {
    expect(SetupStatusResponseSchema.parse({ initialized: false })).toEqual({ initialized: false });

    const bootstrap = BootstrapRequestSchema.parse({
      bootstrapToken: 'tok-bootstrap-123456',
      username: '  Admin_01  ',
      displayName: '  System Admin  ',
      email: 'admin@example.com',
      password: 'Password123!',
    });
    expect(bootstrap.username).toBe('Admin_01');
    expect(bootstrap.displayName).toBe('System Admin');

    expect(() =>
      BootstrapRequestSchema.parse({
        bootstrapToken: 'tok',
        username: 'a b',
        displayName: 'Admin',
        password: 'Password123!',
      }),
    ).toThrow();

    expect(
      LoginRequestSchema.parse({ username: '  alice ', password: 'secret-value' }),
    ).toEqual({
      username: 'alice',
      password: 'secret-value',
    });

    const user = {
      id: '11111111-1111-4111-8111-111111111111',
      username: 'admin',
      displayName: 'Admin',
      email: null,
      status: 'active' as const,
      locale: 'zh-CN' as const,
      roles: [
        {
          id: 'a1b00000-0000-4000-8000-000000000001',
          code: 'admin',
          name: 'Admin',
          isBuiltin: true,
        },
      ],
      permissions: ['user.manage', 'chat.use'] as const,
    };

    const tokenRes = AuthTokenResponseSchema.parse({
      accessToken: 'jwt.token.here',
      expiresIn: 900,
      sessionId: '22222222-2222-4222-8222-222222222222',
      user,
    });
    expect(tokenRes.expiresIn).toBe(900);

    const meRes = AuthMeResponseSchema.parse({
      user,
      sessionId: '22222222-2222-4222-8222-222222222222',
    });
    expect(meRes.user.username).toBe('admin');

    expect(LogoutResponseSchema.parse({ loggedOut: true })).toEqual({ loggedOut: true });
  });

  it('counts character classes accurately across lowercase, uppercase, digit, and symbol', () => {
    expect(countPasswordCharClasses('abcdefgh')).toBe(1);
    expect(countPasswordCharClasses('Abcdefgh')).toBe(2);
    expect(countPasswordCharClasses('Abcdef12')).toBe(3);
    expect(countPasswordCharClasses('Abcdef1!')).toBe(4);
  });

  it('validates passwords against policy rules and formats bilingual violation messages', () => {
    const strictPolicy = {
      minLength: 10,
      requireCharClasses: 3,
      forbiddenUsername: true,
    };

    expect(
      validatePasswordAgainstPolicy('StrongPass9!', strictPolicy, { username: 'alice' }),
    ).toEqual([]);

    const violations = validatePasswordAgainstPolicy('alice12', strictPolicy, {
      username: 'Alice',
    });
    expect(violations.map((v) => v.code)).toEqual([
      'TOO_SHORT',
      'CHAR_CLASSES',
      'CONTAINS_USERNAME',
    ]);

    expect(formatPasswordViolationMessage('zh-CN', violations[0]!)).toContain('10');
    expect(formatPasswordViolationMessage('en', violations[0]!)).toContain('10');
    expect(formatPasswordViolationMessage('zh-CN', violations[1]!)).toContain('3');
    expect(formatPasswordViolationMessage('en', violations[1]!)).toContain('3');
    expect(formatPasswordViolationMessage('zh-CN', violations[2]!)).toBe('密码不能包含用户名');
    expect(formatPasswordViolationMessage('en', violations[2]!)).toBe(
      'Password must not contain the username',
    );

    // When forbiddenUsername is false, username substring is allowed
    const relaxedPolicy = {
      minLength: 8,
      requireCharClasses: 0,
      forbiddenUsername: false,
    };
    expect(
      validatePasswordAgainstPolicy('alice1234', relaxedPolicy, { username: 'alice' }),
    ).toEqual([]);
  });
});
