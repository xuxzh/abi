import { z } from 'zod';
import {
  RESOURCE_ACTIONS_BY_KIND,
  ResourceKindSchema,
  ResourceSubjectTypeSchema,
  UserStatusSchema,
  isValidResourceAction,
  type ResourceKind,
} from './authz.js';
import { paginatedResponseSchema } from './http.js';

export const ResourceGrantStatusSchema = z.enum(['active', 'revoked']);
export type ResourceGrantStatus = z.infer<typeof ResourceGrantStatusSchema>;

export const ResourceGrantStatusFilterSchema = z.enum(['active', 'revoked', 'all']);
export type ResourceGrantStatusFilter = z.infer<typeof ResourceGrantStatusFilterSchema>;

export const ResourceIdSchema = z.string().trim().min(1).max(128).nullable();

export const ResourceGrantActionSchema = z.enum([
  'use',
  'manage',
  'view',
  'edit',
  'publish',
  'delete',
]);
export type ResourceGrantAction = z.infer<typeof ResourceGrantActionSchema>;

export function getResourceActionsForKind(kind: ResourceKind): readonly ResourceGrantAction[] {
  return RESOURCE_ACTIONS_BY_KIND[kind];
}

export const CreateResourceGrantRequestSchema = z
  .object({
    subjectType: ResourceSubjectTypeSchema,
    subjectId: z.string().uuid(),
    resourceKind: ResourceKindSchema,
    resourceId: ResourceIdSchema.optional().default(null),
    action: ResourceGrantActionSchema,
  })
  .strict()
  .superRefine((val, ctx) => {
    if (!isValidResourceAction(val.resourceKind, val.action)) {
      ctx.addIssue({
        code: 'custom',
        path: ['action'],
        message: `Action "${val.action}" is not allowed for resource kind "${val.resourceKind}"`,
      });
    }
    if (val.resourceKind === 'model') {
      if (val.subjectType !== 'role') {
        ctx.addIssue({
          code: 'custom',
          path: ['subjectType'],
          message: 'Model grants only allow role subjects',
        });
      }
      if (val.resourceId === null || !z.string().uuid().safeParse(val.resourceId).success) {
        ctx.addIssue({
          code: 'custom',
          path: ['resourceId'],
          message: 'Model grants require a concrete model UUID',
        });
      }
    }
  });
export type CreateResourceGrantRequest = z.infer<typeof CreateResourceGrantRequestSchema>;

export const RevokeResourceGrantRequestSchema = z
  .object({
    reason: z.string().trim().max(500).optional().default(''),
  })
  .strict();
export type RevokeResourceGrantRequest = z.infer<typeof RevokeResourceGrantRequestSchema>;

export const ResourceGrantListQuerySchema = z
  .object({
    subjectType: ResourceSubjectTypeSchema.optional(),
    subjectId: z.string().uuid().optional(),
    resourceKind: ResourceKindSchema.optional(),
    resourceId: z.string().trim().min(1).max(128).optional(),
    status: ResourceGrantStatusFilterSchema.default('active'),
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(200).default(50),
  })
  .strict();
export type ResourceGrantListQuery = z.infer<typeof ResourceGrantListQuerySchema>;

export const ResourceGrantItemSchema = z
  .object({
    id: z.string().uuid(),
    subjectType: ResourceSubjectTypeSchema,
    subjectId: z.string().uuid(),
    subjectLabel: z.string().min(1),
    subjectCode: z.string().min(1).nullable(),
    resourceKind: ResourceKindSchema,
    resourceId: z.string().min(1).max(128).nullable(),
    action: ResourceGrantActionSchema,
    status: ResourceGrantStatusSchema,
    createdBy: z.string().uuid().nullable(),
    createdAt: z.string(),
    revokedAt: z.string().nullable(),
    revokedBy: z.string().uuid().nullable(),
    revokeReason: z.string().nullable(),
  })
  .strict();
export type ResourceGrantItem = z.infer<typeof ResourceGrantItemSchema>;

export const ResourceGrantListResponseSchema = paginatedResponseSchema(ResourceGrantItemSchema);
export type ResourceGrantListResponse = z.infer<typeof ResourceGrantListResponseSchema>;

export const ResourceGrantRoleSubjectSchema = z
  .object({
    id: z.string().uuid(),
    code: z.string().min(1).max(64),
    name: z.string().min(1).max(128),
    isBuiltin: z.boolean(),
  })
  .strict();
export type ResourceGrantRoleSubject = z.infer<typeof ResourceGrantRoleSubjectSchema>;

export const ResourceGrantUserSubjectSchema = z
  .object({
    id: z.string().uuid(),
    username: z.string().min(1).max(64),
    displayName: z.string().min(1).max(128),
    status: UserStatusSchema,
  })
  .strict();
export type ResourceGrantUserSubject = z.infer<typeof ResourceGrantUserSubjectSchema>;

export const ResourceGrantSubjectsResponseSchema = z
  .object({
    roles: z.array(ResourceGrantRoleSubjectSchema),
    users: z.array(ResourceGrantUserSubjectSchema),
  })
  .strict();
export type ResourceGrantSubjectsResponse = z.infer<typeof ResourceGrantSubjectsResponseSchema>;
