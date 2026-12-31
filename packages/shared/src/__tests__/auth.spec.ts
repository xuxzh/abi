import { describe, expect, it } from 'vitest';
import {
  AuthMeResponseSchema,
  AuthSessionsResponseSchema,
  AuthTokenResponseSchema,
  BootstrapRequestSchema,
  ChangePasswordRequestSchema,
  LoginRequestSchema,
  LogoutResponseSchema,
  RevokeSessionResponseSchema,
  SetupStatusResponseSchema,
  UpdateProfileRequestSchema,
  UserSessionSummarySchema,
  countPasswordCharClasses,
  formatPasswordViolationMessage,
  validatePasswordAgainstPolicy,
} from '../auth.js';
import { translateSharedMessage } from '../i18n.js';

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

  it('validates profile update, change password, session list, and revoke session schemas', () => {
    expect(
      UpdateProfileRequestSchema.parse({
        displayName: '  Alice Chen  ',
        locale: 'en',
      }),
    ).toEqual({ displayName: 'Alice Chen', locale: 'en' });

    expect(UpdateProfileRequestSchema.parse({ locale: null })).toEqual({ locale: null });
    expect(UpdateProfileRequestSchema.parse({ displayName: 'Alice' })).toEqual({
      displayName: 'Alice',
    });

    // Empty object or invalid locale or unknown field must fail
    expect(() => UpdateProfileRequestSchema.parse({})).toThrow();
    expect(() => UpdateProfileRequestSchema.parse({ locale: 'fr-FR' })).toThrow();
    expect(() =>
      UpdateProfileRequestSchema.parse({ displayName: 'Alice', username: 'hack' }),
    ).toThrow();

    expect(
      ChangePasswordRequestSchema.parse({
        currentPassword: 'OldPassword!1',
        newPassword: 'NewPassword!2',
      }),
    ).toEqual({
      currentPassword: 'OldPassword!1',
      newPassword: 'NewPassword!2',
    });
    expect(() =>
      ChangePasswordRequestSchema.parse({ currentPassword: '', newPassword: 'NewPassword!2' }),
    ).toThrow();

    const sessionSummary = UserSessionSummarySchema.parse({
      id: '44444444-4444-4444-8444-444444444444',
      isCurrent: true,
      ipAddress: '127.0.0.1',
      userAgent: 'Mozilla/5.0',
      createdAt: '2026-12-31T08:00:00.000Z',
      lastUsedAt: '2026-12-31T08:05:00.000Z',
      expiresAt: '2027-01-07T08:00:00.000Z',
    });
    expect(sessionSummary.isCurrent).toBe(true);

    const sessionsRes = AuthSessionsResponseSchema.parse({ sessions: [sessionSummary] });
    expect(sessionsRes.sessions).toHaveLength(1);

    expect(
      RevokeSessionResponseSchema.parse({
        revoked: true,
        sessionId: '44444444-4444-4444-8444-444444444444',
        isCurrent: false,
      }),
    ).toEqual({
      revoked: true,
      sessionId: '44444444-4444-4444-8444-444444444444',
      isCurrent: false,
    });

    expect(translateSharedMessage('zh-CN', 'auth.invalidCurrentPassword')).not.toBe(
      'auth.invalidCurrentPassword',
    );
    expect(translateSharedMessage('en', 'auth.invalidCurrentPassword')).not.toBe(
      'auth.invalidCurrentPassword',
    );
    expect(translateSharedMessage('zh-CN', 'auth.sessionNotFound')).not.toBe(
      'auth.sessionNotFound',
    );
    expect(translateSharedMessage('en', 'auth.sessionNotFound')).not.toBe('auth.sessionNotFound');
  });
});
