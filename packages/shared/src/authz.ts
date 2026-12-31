import { z } from 'zod';
import { translateSharedMessage, type Locale } from './i18n.js';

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
  'export.use',
] as const;

export const FunctionPermissionSchema = z.enum(FUNCTION_PERMISSIONS);
export type FunctionPermission = z.infer<typeof FunctionPermissionSchema>;

export const PermissionCategorySchema = z.enum(['governance', 'product']);
export type PermissionCategory = z.infer<typeof PermissionCategorySchema>;

export interface PermissionCatalogDefinition {
  readonly code: FunctionPermission;
  readonly category: PermissionCategory;
  readonly labelKey: string;
  readonly descriptionKey: string;
}

export const PERMISSION_CATALOG: readonly PermissionCatalogDefinition[] = [
  {
    code: 'user.manage',
    category: 'governance',
    labelKey: 'permission.user.manage.label',
    descriptionKey: 'permission.user.manage.description',
  },
  {
    code: 'role.manage',
    category: 'governance',
    labelKey: 'permission.role.manage.label',
    descriptionKey: 'permission.role.manage.description',
  },
  {
    code: 'system.settings.read',
    category: 'governance',
    labelKey: 'permission.system.settings.read.label',
    descriptionKey: 'permission.system.settings.read.description',
  },
  {
    code: 'system.settings.write',
    category: 'governance',
    labelKey: 'permission.system.settings.write.label',
    descriptionKey: 'permission.system.settings.write.description',
  },
  {
    code: 'audit.read',
    category: 'governance',
    labelKey: 'permission.audit.read.label',
    descriptionKey: 'permission.audit.read.description',
  },
  {
    code: 'chat.use',
    category: 'product',
    labelKey: 'permission.chat.use.label',
    descriptionKey: 'permission.chat.use.description',
  },
  {
    code: 'page.view',
    category: 'product',
    labelKey: 'permission.page.view.label',
    descriptionKey: 'permission.page.view.description',
  },
  {
    code: 'page.create',
    category: 'product',
    labelKey: 'permission.page.create.label',
    descriptionKey: 'permission.page.create.description',
  },
  {
    code: 'page.publish',
    category: 'product',
    labelKey: 'permission.page.publish.label',
    descriptionKey: 'permission.page.publish.description',
  },
  {
    code: 'data_source.use',
    category: 'product',
    labelKey: 'permission.data_source.use.label',
    descriptionKey: 'permission.data_source.use.description',
  },
  {
    code: 'data_source.manage',
    category: 'product',
    labelKey: 'permission.data_source.manage.label',
    descriptionKey: 'permission.data_source.manage.description',
  },
  {
    code: 'sql_workbench.use',
    category: 'product',
    labelKey: 'permission.sql_workbench.use.label',
    descriptionKey: 'permission.sql_workbench.use.description',
  },
  {
    code: 'model.manage',
    category: 'product',
    labelKey: 'permission.model.manage.label',
    descriptionKey: 'permission.model.manage.description',
  },
  {
    code: 'export.use',
    category: 'product',
    labelKey: 'permission.export.use.label',
    descriptionKey: 'permission.export.use.description',
  },
];

export const PermissionCatalogItemSchema = z
  .object({
    code: FunctionPermissionSchema,
    category: PermissionCategorySchema,
    labelKey: z.string().min(1),
    descriptionKey: z.string().min(1),
    label: z.string().min(1),
    description: z.string().min(1),
  })
  .strict();
export type PermissionCatalogItem = z.infer<typeof PermissionCatalogItemSchema>;

export const PermissionCatalogResponseSchema = z
  .object({
    items: z.array(PermissionCatalogItemSchema),
  })
  .strict();
export type PermissionCatalogResponse = z.infer<typeof PermissionCatalogResponseSchema>;

export function buildLocalizedPermissionCatalog(locale: Locale): PermissionCatalogItem[] {
  return PERMISSION_CATALOG.map((item) => ({
    code: item.code,
    category: item.category,
    labelKey: item.labelKey,
    descriptionKey: item.descriptionKey,
    label: translateSharedMessage(locale, item.labelKey, item.code),
    description: translateSharedMessage(locale, item.descriptionKey, item.code),
  }));
}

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

export const RESOURCE_KINDS = ['data_source', 'page', 'model'] as const;
export const ResourceKindSchema = z.enum(RESOURCE_KINDS);
export type ResourceKind = z.infer<typeof ResourceKindSchema>;

export const RESOURCE_ACTIONS_BY_KIND = {
  data_source: ['use', 'manage'],
  page: ['view', 'edit', 'publish', 'delete'],
  model: ['use'],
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

export const RoleCodeSchema = z
  .string()
  .trim()
  .min(2, 'Role code must be at least 2 characters')
  .max(64, 'Role code must be at most 64 characters')
  .regex(
    /^[a-z][a-z0-9_-]*$/,
    'Role code must start with a lowercase letter and contain only lowercase letters, digits, hyphens, or underscores',
  );

export const RoleNameSchema = z.string().trim().min(1).max(128);
export const RoleDescriptionSchema = z.string().trim().max(500);

export const RoleSummarySchema = z
  .object({
    id: z.string().uuid(),
    code: z.string().min(1).max(64),
    name: z.string().min(1).max(128),
    description: z.string(),
    isBuiltin: z.boolean(),
    permissions: z.array(FunctionPermissionSchema),
    memberCount: z.number().int().min(0),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .strict();
export type RoleSummary = z.infer<typeof RoleSummarySchema>;

export const RoleListResponseSchema = z
  .object({
    items: z.array(RoleSummarySchema),
  })
  .strict();
export type RoleListResponse = z.infer<typeof RoleListResponseSchema>;

export const CreateRoleRequestSchema = z
  .object({
    code: RoleCodeSchema,
    name: RoleNameSchema,
    description: RoleDescriptionSchema.optional().default(''),
    permissions: z.array(FunctionPermissionSchema).optional().default([]),
  })
  .strict();
export type CreateRoleRequest = z.infer<typeof CreateRoleRequestSchema>;

export const UpdateRoleRequestSchema = z
  .object({
    name: RoleNameSchema.optional(),
    description: RoleDescriptionSchema.optional(),
  })
  .strict()
  .refine((val) => val.name !== undefined || val.description !== undefined, {
    message: 'At least one field (name or description) must be provided',
  });
export type UpdateRoleRequest = z.infer<typeof UpdateRoleRequestSchema>;

export const ReplaceRolePermissionsRequestSchema = z
  .object({
    permissions: z.array(FunctionPermissionSchema),
  })
  .strict();
export type ReplaceRolePermissionsRequest = z.infer<typeof ReplaceRolePermissionsRequestSchema>;

export const RoleMemberItemSchema = z
  .object({
    userId: z.string().uuid(),
    username: z.string().min(1).max(64),
    displayName: z.string().min(1).max(128),
    email: z.string().max(255).nullable(),
    status: UserStatusSchema,
    assignedAt: z.string(),
  })
  .strict();
export type RoleMemberItem = z.infer<typeof RoleMemberItemSchema>;

export const RoleAssignableUserSchema = z
  .object({
    userId: z.string().uuid(),
    username: z.string().min(1).max(64),
    displayName: z.string().min(1).max(128),
    status: UserStatusSchema,
  })
  .strict();
export type RoleAssignableUser = z.infer<typeof RoleAssignableUserSchema>;

export const RoleMembersResponseSchema = z
  .object({
    roleId: z.string().uuid(),
    roleCode: z.string().min(1).max(64),
    isBuiltin: z.boolean(),
    members: z.array(RoleMemberItemSchema),
    assignableUsers: z.array(RoleAssignableUserSchema),
  })
  .strict();
export type RoleMembersResponse = z.infer<typeof RoleMembersResponseSchema>;

export const ReplaceRoleMembersRequestSchema = z
  .object({
    userIds: z.array(z.string().uuid()),
  })
  .strict();
export type ReplaceRoleMembersRequest = z.infer<typeof ReplaceRoleMembersRequestSchema>;

export const DeleteRoleResponseSchema = z
  .object({
    deleted: z.literal(true),
    id: z.string().uuid(),
  })
  .strict();
export type DeleteRoleResponse = z.infer<typeof DeleteRoleResponseSchema>;

export const DefaultLandingRouteSchema = z.enum([
  '/workspace',
  '/pages',
  '/data-sources',
  '/sql-workbench',
  '/settings/profile',
]);
export type DefaultLandingRoute = z.infer<typeof DefaultLandingRouteSchema>;

export const NavigationCapabilitiesSchema = z
  .object({
    defaultRoute: DefaultLandingRouteSchema,
    nav: z
      .object({
        chat: z.boolean(),
        pages: z.boolean(),
        dataSources: z.boolean(),
        sqlWorkbench: z.boolean(),
        recentChats: z.boolean(),
        settings: z.boolean(),
      })
      .strict(),
    settings: z
      .object({
        profile: z.boolean(),
        users: z.boolean(),
        roles: z.boolean(),
        resourceGrants: z.boolean(),
        models: z.boolean(),
        systemSettings: z.boolean(),
        audit: z.boolean(),
      })
      .strict(),
  })
  .strict();
export type NavigationCapabilities = z.infer<typeof NavigationCapabilitiesSchema>;

export function projectNavigationCapabilities(
  permissions: readonly FunctionPermission[],
): NavigationCapabilities {
  const permSet = new Set<FunctionPermission>(permissions);
  const has = (perm: FunctionPermission): boolean => permSet.has(perm);

  const nav = {
    chat: has('chat.use'),
    pages: has('page.view') || has('page.create') || has('page.publish'),
    dataSources: has('data_source.use') || has('data_source.manage'),
    sqlWorkbench: has('sql_workbench.use'),
    recentChats: has('chat.use'),
    settings: true,
  };

  const settings = {
    profile: true,
    users: has('user.manage'),
    roles: has('role.manage'),
    resourceGrants: has('role.manage'),
    models: has('model.manage'),
    systemSettings: has('system.settings.read') || has('system.settings.write'),
    audit: has('audit.read'),
  };

  let defaultRoute: DefaultLandingRoute = '/settings/profile';
  if (nav.chat) {
    defaultRoute = '/workspace';
  } else if (nav.pages) {
    defaultRoute = '/pages';
  } else if (nav.dataSources) {
    defaultRoute = '/data-sources';
  } else if (nav.sqlWorkbench) {
    defaultRoute = '/sql-workbench';
  }

  return {
    defaultRoute,
    nav,
    settings,
  };
}
