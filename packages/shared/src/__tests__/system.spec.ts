import { describe, expect, it } from 'vitest';
import {
  AccessAuditOutcomeSchema,
  DEFAULT_SYSTEM_SETTINGS,
  OperationAuditOutcomeSchema,
  PasswordPolicySchema,
  SYSTEM_SETTING_KEYS,
  SystemSettingKeySchema,
} from '../system.js';

describe('@abi/shared system settings and audit contracts', () => {
  it('defines the 5 canonical M1 system settings and valid defaults', () => {
    expect(SYSTEM_SETTING_KEYS).toEqual([
      'instance.name',
      'instance.defaultLocale',
      'security.passwordPolicy',
      'security.sessionTtlHours',
      'audit.retentionDays',
    ]);
    expect(SystemSettingKeySchema.safeParse('instance.name').success).toBe(true);
    expect(SystemSettingKeySchema.safeParse('legacy.notification.enabled').success).toBe(false);

    expect(DEFAULT_SYSTEM_SETTINGS['instance.name']).toBe('ABI');
    expect(DEFAULT_SYSTEM_SETTINGS['instance.defaultLocale']).toBe('zh-CN');
    expect(PasswordPolicySchema.parse(DEFAULT_SYSTEM_SETTINGS['security.passwordPolicy'])).toEqual({
      minLength: 8,
      requireCharClasses: 0,
      forbiddenUsername: true,
    });
    expect(DEFAULT_SYSTEM_SETTINGS['security.sessionTtlHours']).toBe(168);
    expect(DEFAULT_SYSTEM_SETTINGS['audit.retentionDays']).toBe(90);
  });

  it('enforces password policy bounds and audit outcome enums', () => {
    expect(PasswordPolicySchema.safeParse({ minLength: 7 }).success).toBe(false);
    expect(PasswordPolicySchema.safeParse({ minLength: 65 }).success).toBe(false);
    expect(PasswordPolicySchema.safeParse({ requireCharClasses: 5 }).success).toBe(false);

    expect(OperationAuditOutcomeSchema.options).toEqual(['allowed', 'denied', 'failed']);
    expect(AccessAuditOutcomeSchema.options).toEqual(['allowed', 'denied']);
  });
});
