import { z } from 'zod';
import type { ApiErrorCode } from './http.js';

export const SUPPORTED_LOCALES = ['zh-CN', 'en'] as const;
export const DEFAULT_LOCALE = 'zh-CN' as const;

export const LocaleSchema = z.enum(SUPPORTED_LOCALES);
export type Locale = z.infer<typeof LocaleSchema>;

export function normalizeLocale(input: string | null | undefined): Locale | null {
  if (!input) return null;
  const normalized = input.trim().replaceAll('_', '-').toLowerCase();
  if (!normalized) return null;
  if (normalized === 'zh' || normalized.startsWith('zh-')) {
    return 'zh-CN';
  }
  if (normalized === 'en' || normalized.startsWith('en-')) {
    return 'en';
  }
  return null;
}

export function parseAcceptLanguage(header: string | null | undefined): Locale | null {
  if (!header) return null;

  const candidates: Array<{ locale: Locale; q: number; index: number }> = [];
  const parts = header.split(',');

  for (let index = 0; index < parts.length; index++) {
    const rawPart = parts[index]?.trim();
    if (!rawPart) continue;

    const segments = rawPart.split(';').map((s) => s.trim());
    const tag = segments[0];
    if (!tag || tag === '*') continue;

    const locale = normalizeLocale(tag);
    if (!locale) continue;

    let q = 1;
    for (let i = 1; i < segments.length; i++) {
      const param = segments[i];
      if (!param) continue;
      const match = /^q\s*=\s*([01](?:\.\d{0,3})?)$/i.exec(param);
      if (match?.[1]) {
        const parsed = Number.parseFloat(match[1]);
        if (!Number.isNaN(parsed)) {
          q = parsed;
        }
      }
    }

    if (q > 0) {
      candidates.push({ locale, q, index });
    }
  }

  if (candidates.length === 0) return null;

  candidates.sort((a, b) => (b.q !== a.q ? b.q - a.q : a.index - b.index));
  return candidates[0]?.locale ?? null;
}

export interface ResolveLocaleOptions {
  readonly userLocale?: string | null;
  readonly acceptLanguage?: string | null;
  readonly instanceDefaultLocale?: string | null;
}

export function resolveLocale(options: ResolveLocaleOptions): Locale {
  return (
    normalizeLocale(options.userLocale) ??
    parseAcceptLanguage(options.acceptLanguage) ??
    normalizeLocale(options.instanceDefaultLocale) ??
    DEFAULT_LOCALE
  );
}

export const SHARED_MESSAGES: Record<Locale, Record<string, string>> = {
  'zh-CN': {
    'error.INTERNAL_ERROR': '服务器内部错误',
    'error.VALIDATION_ERROR': '请求参数校验失败',
    'error.NOT_FOUND': '请求的资源不存在',
    'error.UNAUTHORIZED': '未认证或登录会话已失效',
    'error.FORBIDDEN': '没有权限执行该操作',
    'error.CONFLICT': '资源状态冲突',
    'error.RATE_LIMITED': '请求过于频繁，请稍后重试',
    'error.DATABASE_UNAVAILABLE': '平台数据库暂不可用',
    'error.SERVICE_UNAVAILABLE': '服务暂不可用',
    'health.status.ok': '就绪',
    'health.status.failed': '异常',
    'health.status.not_configured': '未配置',
    'health.status.placeholder': '占位（M5 启用）',
    'user.status.active': '已启用',
    'user.status.disabled': '已停用',
    'invitation.status.pending': '待使用',
    'invitation.status.used': '已使用',
    'invitation.status.revoked': '已撤销',
    'invitation.status.expired': '已过期',
    'audit.outcome.allowed': '允许',
    'audit.outcome.denied': '拒绝',
    'audit.outcome.failed': '失败',
    'role.builtin.admin': '管理员',
    'role.builtin.creator': '创作者',
    'role.builtin.viewer': '查看者',
    'resourceKind.data_source': '数据源',
    'resourceKind.page': '页面',
    'auth.invalidCredentials': '用户名或密码错误',
    'auth.accountDisabled': '账号已被停用，请联系管理员',
    'auth.invalidBootstrapToken': '初始化令牌无效',
    'auth.alreadyBootstrapped': '实例已完成初始化',
    'auth.bootstrapNotConfigured': '实例未配置初始化令牌',
    'auth.invalidRefreshToken': '刷新凭证无效或已过期',
    'auth.refreshTokenReused': '检测到异常令牌重放，当前会话家族已失效，请重新登录',
    'auth.sessionRevoked': '登录会话已被撤销，请重新登录',
    'auth.rateLimited': '尝试次数过多，请稍后重试',
    'auth.passwordPolicyViolation': '密码不符合当前安全策略要求',
    'auth.invalidCurrentPassword': '当前密码不正确',
    'auth.sessionNotFound': '登录会话不存在或已失效',
    'passwordPolicy.tooShort': '密码长度不能少于 {{minLength}} 位',
    'passwordPolicy.charClasses':
      '密码至少需包含 {{requireCharClasses}} 类字符（大写、小写、数字、符号）',
    'passwordPolicy.containsUsername': '密码不能包含用户名',
  },
  en: {
    'error.INTERNAL_ERROR': 'Internal server error',
    'error.VALIDATION_ERROR': 'Validation failed',
    'error.NOT_FOUND': 'Resource not found',
    'error.UNAUTHORIZED': 'Authentication required or session expired',
    'error.FORBIDDEN': 'Permission denied',
    'error.CONFLICT': 'Resource conflict',
    'error.RATE_LIMITED': 'Too many requests, please try again later',
    'error.DATABASE_UNAVAILABLE': 'Platform database is unavailable',
    'error.SERVICE_UNAVAILABLE': 'Service unavailable',
    'health.status.ok': 'Ready',
    'health.status.failed': 'Failed',
    'health.status.not_configured': 'Not configured',
    'health.status.placeholder': 'Placeholder (M5)',
    'user.status.active': 'Active',
    'user.status.disabled': 'Disabled',
    'invitation.status.pending': 'Pending',
    'invitation.status.used': 'Used',
    'invitation.status.revoked': 'Revoked',
    'invitation.status.expired': 'Expired',
    'audit.outcome.allowed': 'Allowed',
    'audit.outcome.denied': 'Denied',
    'audit.outcome.failed': 'Failed',
    'role.builtin.admin': 'Admin',
    'role.builtin.creator': 'Creator',
    'role.builtin.viewer': 'Viewer',
    'resourceKind.data_source': 'Data Source',
    'resourceKind.page': 'Page',
    'auth.invalidCredentials': 'Invalid username or password',
    'auth.accountDisabled': 'Account is disabled; please contact an administrator',
    'auth.invalidBootstrapToken': 'Invalid bootstrap token',
    'auth.alreadyBootstrapped': 'Instance is already initialized',
    'auth.bootstrapNotConfigured': 'Bootstrap token is not configured on this instance',
    'auth.invalidRefreshToken': 'Refresh token is invalid or expired',
    'auth.refreshTokenReused':
      'Refresh token reuse detected; session family revoked, please sign in again',
    'auth.sessionRevoked': 'Session has been revoked; please sign in again',
    'auth.rateLimited': 'Too many failed attempts; please try again later',
    'auth.passwordPolicyViolation': 'Password does not meet the current security policy',
    'auth.invalidCurrentPassword': 'Current password is incorrect',
    'auth.sessionNotFound': 'Session not found or already revoked',
    'passwordPolicy.tooShort': 'Password must be at least {{minLength}} characters',
    'passwordPolicy.charClasses':
      'Password must include at least {{requireCharClasses}} character classes (uppercase, lowercase, digit, symbol)',
    'passwordPolicy.containsUsername': 'Password must not contain the username',
  },
};

export function translateSharedMessage(locale: Locale, key: string, fallback?: string): string {
  return SHARED_MESSAGES[locale][key] ?? SHARED_MESSAGES[DEFAULT_LOCALE][key] ?? fallback ?? key;
}

export function getDefaultErrorMessage(locale: Locale, errorCode: ApiErrorCode): string {
  return translateSharedMessage(locale, `error.${errorCode}`);
}
