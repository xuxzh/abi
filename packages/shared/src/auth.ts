import { z } from 'zod';
import { FunctionPermissionSchema, UserStatusSchema } from './authz.js';
import { LocaleSchema, translateSharedMessage, type Locale } from './i18n.js';
import type { PasswordPolicy } from './system.js';

export const UsernameSchema = z
  .string()
  .trim()
  .min(3, 'Username must be at least 3 characters')
  .max(64, 'Username must be at most 64 characters')
  .regex(
    /^[a-zA-Z0-9._-]+$/,
    'Username may only contain letters, digits, dots, underscores, and hyphens',
  );

export const DisplayNameSchema = z.string().trim().min(1).max(128);

export const OptionalEmailSchema = z
  .preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? null : value),
    z.string().trim().email().max(255).nullable().optional(),
  )
  .transform((value) => value ?? null);

export const SetupStatusResponseSchema = z
  .object({
    initialized: z.boolean(),
  })
  .strict();
export type SetupStatusResponse = z.infer<typeof SetupStatusResponseSchema>;

export const BootstrapRequestSchema = z
  .object({
    bootstrapToken: z.string().trim().min(1).max(256),
    username: UsernameSchema,
    displayName: DisplayNameSchema,
    email: OptionalEmailSchema,
    password: z.string().min(1).max(256),
  })
  .strict();
export type BootstrapRequest = z.infer<typeof BootstrapRequestSchema>;

export const LoginRequestSchema = z
  .object({
    username: z.string().trim().min(1).max(64),
    password: z.string().min(1).max(256),
  })
  .strict();
export type LoginRequest = z.infer<typeof LoginRequestSchema>;

export const AuthUserRoleSchema = z
  .object({
    id: z.string().uuid(),
    code: z.string().min(1).max(64),
    name: z.string().min(1).max(128),
    isBuiltin: z.boolean(),
  })
  .strict();
export type AuthUserRole = z.infer<typeof AuthUserRoleSchema>;

export const AuthUserSchema = z
  .object({
    id: z.string().uuid(),
    username: z.string().min(1).max(64),
    displayName: z.string().min(1).max(128),
    email: z.string().max(255).nullable(),
    status: UserStatusSchema,
    locale: LocaleSchema.nullable(),
    roles: z.array(AuthUserRoleSchema),
    permissions: z.array(FunctionPermissionSchema),
  })
  .strict();
export type AuthUser = z.infer<typeof AuthUserSchema>;

export const AuthTokenResponseSchema = z
  .object({
    accessToken: z.string().min(1),
    expiresIn: z.number().int().positive(),
    sessionId: z.string().uuid(),
    user: AuthUserSchema,
  })
  .strict();
export type AuthTokenResponse = z.infer<typeof AuthTokenResponseSchema>;

export const AuthMeResponseSchema = z
  .object({
    user: AuthUserSchema,
    sessionId: z.string().uuid(),
  })
  .strict();
export type AuthMeResponse = z.infer<typeof AuthMeResponseSchema>;

export const LogoutResponseSchema = z
  .object({
    loggedOut: z.literal(true),
  })
  .strict();
export type LogoutResponse = z.infer<typeof LogoutResponseSchema>;

export const UpdateProfileRequestSchema = z
  .object({
    displayName: DisplayNameSchema.optional(),
    locale: LocaleSchema.nullable().optional(),
  })
  .strict()
  .refine((value) => value.displayName !== undefined || value.locale !== undefined, {
    message: 'At least one profile field must be provided',
  });
export type UpdateProfileRequest = z.infer<typeof UpdateProfileRequestSchema>;

export const ChangePasswordRequestSchema = z
  .object({
    currentPassword: z.string().min(1).max(256),
    newPassword: z.string().min(1).max(256),
  })
  .strict();
export type ChangePasswordRequest = z.infer<typeof ChangePasswordRequestSchema>;

export const UserSessionSummarySchema = z
  .object({
    id: z.string().uuid(),
    isCurrent: z.boolean(),
    ipAddress: z.string().max(64).nullable(),
    userAgent: z.string().nullable(),
    createdAt: z.string().datetime(),
    lastUsedAt: z.string().datetime(),
    expiresAt: z.string().datetime(),
  })
  .strict();
export type UserSessionSummary = z.infer<typeof UserSessionSummarySchema>;

export const AuthSessionsResponseSchema = z
  .object({
    sessions: z.array(UserSessionSummarySchema),
  })
  .strict();
export type AuthSessionsResponse = z.infer<typeof AuthSessionsResponseSchema>;

export const RevokeSessionResponseSchema = z
  .object({
    revoked: z.literal(true),
    sessionId: z.string().uuid(),
    isCurrent: z.boolean(),
  })
  .strict();
export type RevokeSessionResponse = z.infer<typeof RevokeSessionResponseSchema>;

export type PasswordViolationCode = 'TOO_SHORT' | 'CHAR_CLASSES' | 'CONTAINS_USERNAME';

export interface PasswordValidationViolation {
  readonly code: PasswordViolationCode;
  readonly messageKey: string;
  readonly params?: Readonly<Record<string, number | string>>;
}

export function countPasswordCharClasses(password: string): number {
  let classes = 0;
  if (/[a-z]/.test(password)) classes += 1;
  if (/[A-Z]/.test(password)) classes += 1;
  if (/[0-9]/.test(password)) classes += 1;
  if (/[^a-zA-Z0-9]/.test(password)) classes += 1;
  return classes;
}

export function validatePasswordAgainstPolicy(
  password: string,
  policy: PasswordPolicy,
  options?: { readonly username?: string | null },
): PasswordValidationViolation[] {
  const violations: PasswordValidationViolation[] = [];

  if (password.length < policy.minLength) {
    violations.push({
      code: 'TOO_SHORT',
      messageKey: 'passwordPolicy.tooShort',
      params: { minLength: policy.minLength },
    });
  }

  if (policy.requireCharClasses > 0) {
    const classes = countPasswordCharClasses(password);
    if (classes < policy.requireCharClasses) {
      violations.push({
        code: 'CHAR_CLASSES',
        messageKey: 'passwordPolicy.charClasses',
        params: { requireCharClasses: policy.requireCharClasses },
      });
    }
  }

  if (policy.forbiddenUsername && options?.username) {
    const normalizedUser = options.username.trim().toLowerCase();
    if (normalizedUser.length > 0 && password.toLowerCase().includes(normalizedUser)) {
      violations.push({
        code: 'CONTAINS_USERNAME',
        messageKey: 'passwordPolicy.containsUsername',
      });
    }
  }

  return violations;
}

export function formatPasswordViolationMessage(
  locale: Locale,
  violation: PasswordValidationViolation,
): string {
  let template = translateSharedMessage(locale, violation.messageKey);
  if (violation.params) {
    for (const [key, value] of Object.entries(violation.params)) {
      template = template.replaceAll(`{{${key}}}`, String(value));
    }
  }
  return template;
}
