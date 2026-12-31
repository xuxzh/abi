import { z } from 'zod';
import {
  AuthUserRoleSchema,
  DisplayNameSchema,
  OptionalEmailSchema,
  UsernameSchema,
} from './auth.js';
import { UserStatusSchema } from './authz.js';
import { paginatedResponseSchema } from './http.js';
import { LocaleSchema } from './i18n.js';

export const INVITATION_STATUSES = ['pending', 'used', 'revoked', 'expired'] as const;
export const InvitationStatusSchema = z.enum(INVITATION_STATUSES);
export type InvitationStatus = z.infer<typeof InvitationStatusSchema>;

export interface InvitationStateInput {
  readonly usedAt: Date | string | null;
  readonly revokedAt: Date | string | null;
  readonly expiresAt: Date | string;
}

export function deriveInvitationStatus(
  state: InvitationStateInput,
  now: Date,
): InvitationStatus {
  if (state.revokedAt !== null) {
    return 'revoked';
  }
  if (state.usedAt !== null) {
    return 'used';
  }
  const expiresAtMs =
    state.expiresAt instanceof Date
      ? state.expiresAt.getTime()
      : new Date(state.expiresAt).getTime();
  if (expiresAtMs <= now.getTime()) {
    return 'expired';
  }
  return 'pending';
}

const emptyStringToUndefined = (value: unknown): unknown =>
  typeof value === 'string' && value.trim() === '' ? undefined : value;

const OptionalSuggestedUsernameSchema = z
  .preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? null : value),
    UsernameSchema.nullable().optional(),
  )
  .transform((value) => value ?? null);

const OptionalNoteSchema = z
  .preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? null : value),
    z.string().trim().max(500).nullable().optional(),
  )
  .transform((value) => value ?? null);

export const AssignableRolesResponseSchema = z
  .object({
    items: z.array(AuthUserRoleSchema),
  })
  .strict();
export type AssignableRolesResponse = z.infer<typeof AssignableRolesResponseSchema>;

export const UserListQuerySchema = z
  .object({
    keyword: z.preprocess(emptyStringToUndefined, z.string().trim().max(128).optional()),
    status: z.preprocess(emptyStringToUndefined, UserStatusSchema.optional()),
    roleId: z.preprocess(emptyStringToUndefined, z.string().uuid().optional()),
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(200).default(20),
  })
  .strict();
export type UserListQuery = z.infer<typeof UserListQuerySchema>;

export const UserSummarySchema = z
  .object({
    id: z.string().uuid(),
    username: z.string().min(1).max(64),
    displayName: z.string().min(1).max(128),
    email: z.string().max(255).nullable(),
    status: UserStatusSchema,
    locale: LocaleSchema.nullable(),
    roles: z.array(AuthUserRoleSchema),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  })
  .strict();
export type UserSummary = z.infer<typeof UserSummarySchema>;

export const UserListResponseSchema = paginatedResponseSchema(UserSummarySchema);
export type UserListResponse = z.infer<typeof UserListResponseSchema>;

export const CreateUserRequestSchema = z
  .object({
    username: UsernameSchema,
    displayName: DisplayNameSchema,
    email: OptionalEmailSchema,
    password: z.string().min(1).max(256),
    roleIds: z.array(z.string().uuid()).min(1, 'At least one role is required').max(50),
  })
  .strict();
export type CreateUserRequest = z.infer<typeof CreateUserRequestSchema>;

export const UpdateUserRequestSchema = z
  .object({
    displayName: DisplayNameSchema.optional(),
    email: OptionalEmailSchema.optional(),
    roleIds: z
      .array(z.string().uuid())
      .min(1, 'At least one role is required')
      .max(50)
      .optional(),
  })
  .strict()
  .refine(
    (value) =>
      value.displayName !== undefined || value.email !== undefined || value.roleIds !== undefined,
    { message: 'At least one user field must be provided' },
  );
export type UpdateUserRequest = z.infer<typeof UpdateUserRequestSchema>;

export const UpdateUserStatusRequestSchema = z
  .object({
    status: UserStatusSchema,
  })
  .strict();
export type UpdateUserStatusRequest = z.infer<typeof UpdateUserStatusRequestSchema>;

export const ResetUserPasswordRequestSchema = z
  .object({
    newPassword: z.string().min(1).max(256),
  })
  .strict();
export type ResetUserPasswordRequest = z.infer<typeof ResetUserPasswordRequestSchema>;

export const ResetUserPasswordResponseSchema = z
  .object({
    reset: z.literal(true),
    userId: z.string().uuid(),
    revokedSessionCount: z.number().int().min(0),
  })
  .strict();
export type ResetUserPasswordResponse = z.infer<typeof ResetUserPasswordResponseSchema>;

export const InvitationListQuerySchema = z
  .object({
    status: z.preprocess(emptyStringToUndefined, InvitationStatusSchema.optional()),
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(200).default(20),
  })
  .strict();
export type InvitationListQuery = z.infer<typeof InvitationListQuerySchema>;

export const InvitationSummarySchema = z
  .object({
    id: z.string().uuid(),
    status: InvitationStatusSchema,
    roles: z.array(AuthUserRoleSchema),
    suggestedUsername: z.string().max(64).nullable(),
    email: z.string().max(255).nullable(),
    note: z.string().max(500).nullable(),
    expiresAt: z.string().datetime(),
    usedAt: z.string().datetime().nullable(),
    usedByUserId: z.string().uuid().nullable(),
    usedByUsername: z.string().max(64).nullable(),
    revokedAt: z.string().datetime().nullable(),
    revokedBy: z.string().uuid().nullable(),
    createdBy: z.string().uuid().nullable(),
    createdByUsername: z.string().max(64).nullable(),
    createdAt: z.string().datetime(),
  })
  .strict();
export type InvitationSummary = z.infer<typeof InvitationSummarySchema>;

export const InvitationListResponseSchema = paginatedResponseSchema(InvitationSummarySchema);
export type InvitationListResponse = z.infer<typeof InvitationListResponseSchema>;

export const CreateInvitationRequestSchema = z
  .object({
    roleIds: z.array(z.string().uuid()).min(1, 'At least one role is required').max(50),
    expiresInHours: z.coerce.number().int().min(1).max(168).default(72),
    suggestedUsername: OptionalSuggestedUsernameSchema,
    email: OptionalEmailSchema,
    note: OptionalNoteSchema,
  })
  .strict();
export type CreateInvitationRequest = z.infer<typeof CreateInvitationRequestSchema>;

export const CreateInvitationResponseSchema = z
  .object({
    invitation: InvitationSummarySchema,
    inviteToken: z.string().min(1),
    inviteUrl: z.string().min(1),
  })
  .strict();
export type CreateInvitationResponse = z.infer<typeof CreateInvitationResponseSchema>;

export const InvitationPreviewResponseSchema = z
  .object({
    valid: z.boolean(),
    status: InvitationStatusSchema,
    suggestedUsername: z.string().max(64).nullable(),
    email: z.string().max(255).nullable(),
    note: z.string().max(500).nullable(),
    roles: z.array(AuthUserRoleSchema),
    expiresAt: z.string().datetime(),
  })
  .strict();
export type InvitationPreviewResponse = z.infer<typeof InvitationPreviewResponseSchema>;

export const AcceptInvitationRequestSchema = z
  .object({
    username: UsernameSchema,
    displayName: DisplayNameSchema,
    password: z.string().min(1).max(256),
  })
  .strict();
export type AcceptInvitationRequest = z.infer<typeof AcceptInvitationRequestSchema>;
