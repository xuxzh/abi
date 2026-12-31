import { z } from 'zod';
import { LocaleSchema, type Locale } from './i18n.js';

export const SYSTEM_SETTING_KEYS = [
  'instance.name',
  'instance.defaultLocale',
  'security.passwordPolicy',
  'security.sessionTtlHours',
  'audit.retentionDays',
] as const;

export const SystemSettingKeySchema = z.enum(SYSTEM_SETTING_KEYS);
export type SystemSettingKey = z.infer<typeof SystemSettingKeySchema>;

export const PasswordPolicySchema = z
  .object({
    minLength: z.number().int().min(8).max(64).default(8),
    requireCharClasses: z.number().int().min(0).max(4).default(0),
    forbiddenUsername: z.boolean().default(true),
  })
  .strict();
export type PasswordPolicy = z.infer<typeof PasswordPolicySchema>;

export const SystemSettingValueSchemas = {
  'instance.name': z.string().trim().min(1).max(128),
  'instance.defaultLocale': LocaleSchema,
  'security.passwordPolicy': PasswordPolicySchema,
  'security.sessionTtlHours': z.number().int().min(1).max(720),
  'audit.retentionDays': z.number().int().min(7).max(365),
} as const;

export interface SystemSettingsMap {
  'instance.name': string;
  'instance.defaultLocale': Locale;
  'security.passwordPolicy': PasswordPolicy;
  'security.sessionTtlHours': number;
  'audit.retentionDays': number;
}

export const DEFAULT_SYSTEM_SETTINGS: Readonly<SystemSettingsMap> = {
  'instance.name': 'ABI',
  'instance.defaultLocale': 'zh-CN',
  'security.passwordPolicy': {
    minLength: 8,
    requireCharClasses: 0,
    forbiddenUsername: true,
  },
  'security.sessionTtlHours': 168,
  'audit.retentionDays': 90,
};

export const OperationAuditOutcomeSchema = z.enum(['allowed', 'denied', 'failed']);
export type OperationAuditOutcome = z.infer<typeof OperationAuditOutcomeSchema>;

export const AccessAuditOutcomeSchema = z.enum(['allowed', 'denied']);
export type AccessAuditOutcome = z.infer<typeof AccessAuditOutcomeSchema>;
