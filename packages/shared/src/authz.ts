import { z } from 'zod';

export const FUNCTION_PERMISSIONS = [
  'user.manage',
  'role.manage',
  'system.settings.read',
  'system.settings.write',
  'audit.read',
  'chat.use',
  'page.view',
  'page.create',
  'page.publish',
  'data_source.use',
  'data_source.manage',
  'sql_workbench.use',
  'model.manage',
] as const;

export const FunctionPermissionSchema = z.enum(FUNCTION_PERMISSIONS);
export type FunctionPermission = z.infer<typeof FunctionPermissionSchema>;

export const BUILTIN_ROLE_CODES = ['admin', 'creator', 'viewer'] as const;
export const BuiltinRoleCodeSchema = z.enum(BUILTIN_ROLE_CODES);
export type BuiltinRoleCode = z.infer<typeof BuiltinRoleCodeSchema>;

export const BUILTIN_ROLE_PERMISSIONS: Readonly<
  Record<BuiltinRoleCode, readonly FunctionPermission[]>
> = {
  admin: FUNCTION_PERMISSIONS,
  creator: ['chat.use', 'page.view', 'page.create', 'page.publish'],
  viewer: ['page.view'],
};

export const RESOURCE_KINDS = ['data_source', 'page'] as const;
export const ResourceKindSchema = z.enum(RESOURCE_KINDS);
export type ResourceKind = z.infer<typeof ResourceKindSchema>;

export const RESOURCE_ACTIONS_BY_KIND = {
  data_source: ['use', 'manage'],
  page: ['view', 'edit', 'publish', 'delete'],
} as const;

export type ResourceActionByKind<K extends ResourceKind> =
  (typeof RESOURCE_ACTIONS_BY_KIND)[K][number];
export type ResourceAction = ResourceActionByKind<ResourceKind>;

export const ResourceSubjectTypeSchema = z.enum(['role', 'user']);
export type ResourceSubjectType = z.infer<typeof ResourceSubjectTypeSchema>;

export const UserStatusSchema = z.enum(['active', 'disabled']);
export type UserStatus = z.infer<typeof UserStatusSchema>;

export function isValidResourceAction(kind: ResourceKind, action: string): boolean {
  return (RESOURCE_ACTIONS_BY_KIND[kind] as readonly string[]).includes(action);
}
