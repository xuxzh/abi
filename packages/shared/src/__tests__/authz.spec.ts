import { describe, expect, it } from 'vitest';
import {
  BUILTIN_ROLE_CODES,
  BUILTIN_ROLE_PERMISSIONS,
  CreateRoleRequestSchema,
  FUNCTION_PERMISSIONS,
  FunctionPermissionSchema,
  NavigationCapabilitiesSchema,
  PERMISSION_CATALOG,
  RESOURCE_ACTIONS_BY_KIND,
  RESOURCE_KINDS,
  ReplaceRoleMembersRequestSchema,
  ReplaceRolePermissionsRequestSchema,
  ResourceKindSchema,
  UpdateRoleRequestSchema,
  isValidResourceAction,
  projectNavigationCapabilities,
} from '../authz.js';
import { SHARED_MESSAGES, SUPPORTED_LOCALES } from '../i18n.js';

describe('@abi/shared authz contracts', () => {
  it('registers exactly 14 canonical function permissions (including export.use) and rejects legacy codes', () => {
    expect(FUNCTION_PERMISSIONS).toHaveLength(14);
    expect(new Set(FUNCTION_PERMISSIONS).size).toBe(14);

    expect(FunctionPermissionSchema.safeParse('user.manage').success).toBe(true);
    expect(FunctionPermissionSchema.safeParse('chat.use').success).toBe(true);
    expect(FunctionPermissionSchema.safeParse('export.use').success).toBe(true);
    expect(FunctionPermissionSchema.safeParse('report.view').success).toBe(false);
    expect(FunctionPermissionSchema.safeParse('board.manage').success).toBe(false);
    expect(FunctionPermissionSchema.safeParse('menu.manage').success).toBe(false);
  });

  it('defines immutable builtin role permission sets matching the spec (creator and viewer lack export.use)', () => {
    expect(BUILTIN_ROLE_CODES).toEqual(['admin', 'creator', 'viewer']);
    expect(BUILTIN_ROLE_PERMISSIONS.admin).toEqual(FUNCTION_PERMISSIONS);
    expect(BUILTIN_ROLE_PERMISSIONS.admin).toContain('export.use');
    expect(BUILTIN_ROLE_PERMISSIONS.creator).toEqual([
      'chat.use',
      'page.view',
      'page.create',
      'page.publish',
    ]);
    expect(BUILTIN_ROLE_PERMISSIONS.creator).not.toContain('export.use');
    expect(BUILTIN_ROLE_PERMISSIONS.viewer).toEqual(['page.view']);
    expect(BUILTIN_ROLE_PERMISSIONS.viewer).not.toContain('export.use');
  });

  it('validates canonical resource kinds and allowed actions strictly', () => {
    expect(RESOURCE_KINDS).toEqual(['data_source', 'page', 'model']);
    expect(RESOURCE_ACTIONS_BY_KIND.data_source).toEqual(['use', 'manage']);
    expect(RESOURCE_ACTIONS_BY_KIND.page).toEqual(['view', 'edit', 'publish', 'delete']);
    expect(RESOURCE_ACTIONS_BY_KIND.model).toEqual(['use']);

    expect(ResourceKindSchema.safeParse('report').success).toBe(false);
    expect(ResourceKindSchema.safeParse('dataset').success).toBe(false);

    expect(isValidResourceAction('data_source', 'use')).toBe(true);
    expect(isValidResourceAction('data_source', 'delete')).toBe(false);
    expect(isValidResourceAction('page', 'publish')).toBe(true);
    expect(isValidResourceAction('page', 'use')).toBe(false);
    expect(isValidResourceAction('model', 'use')).toBe(true);
    expect(isValidResourceAction('model', 'manage')).toBe(false);
    expect(isValidResourceAction('model', 'view')).toBe(false);
  });

  it('exposes complete localized permission catalog for all 14 canonical permissions', () => {
    expect(PERMISSION_CATALOG).toHaveLength(14);
    expect(PERMISSION_CATALOG.map((item) => item.code)).toEqual([...FUNCTION_PERMISSIONS]);

    for (const item of PERMISSION_CATALOG) {
      for (const locale of SUPPORTED_LOCALES) {
        expect(SHARED_MESSAGES[locale][item.labelKey]).toBeTruthy();
        expect(SHARED_MESSAGES[locale][item.descriptionKey]).toBeTruthy();
      }
    }
  });

  it('validates role management payloads and rejects legacy or malformed inputs', () => {
    const validCreate = CreateRoleRequestSchema.safeParse({
      code: 'analyst_ro',
      name: 'Read-only Analyst',
      description: 'Can run SQL and inspect data sources',
      permissions: ['data_source.use', 'sql_workbench.use'],
    });
    expect(validCreate.success).toBe(true);

    // Reject legacy permission codes
    expect(
      CreateRoleRequestSchema.safeParse({
        code: 'legacy_role',
        name: 'Legacy',
        permissions: ['report.view'],
      }).success,
    ).toBe(false);

    expect(
      ReplaceRolePermissionsRequestSchema.safeParse({
        permissions: ['page.view', 'menu.manage'],
      }).success,
    ).toBe(false);

    // Reject uppercase / invalid role codes
    expect(
      CreateRoleRequestSchema.safeParse({
        code: 'Invalid Code!',
        name: 'Bad',
      }).success,
    ).toBe(false);

    // Update role requires valid non-empty update
    expect(UpdateRoleRequestSchema.safeParse({ name: 'Renamed' }).success).toBe(true);
    expect(UpdateRoleRequestSchema.safeParse({}).success).toBe(false);

    // Replace members requires valid UUIDs
    expect(
      ReplaceRoleMembersRequestSchema.safeParse({
        userIds: ['11111111-1111-4111-8111-111111111111'],
      }).success,
    ).toBe(true);
    expect(
      ReplaceRoleMembersRequestSchema.safeParse({
        userIds: ['not-a-uuid'],
      }).success,
    ).toBe(false);
  });

  it('projects fail-closed navigation capabilities accurately for builtin and custom permission sets', () => {
    const adminNav = projectNavigationCapabilities(BUILTIN_ROLE_PERMISSIONS.admin);
    expect(NavigationCapabilitiesSchema.safeParse(adminNav).success).toBe(true);
    expect(adminNav).toEqual({
      defaultRoute: '/workspace',
      nav: {
        chat: true,
        pages: true,
        dataSources: true,
        sqlWorkbench: true,
        recentChats: true,
        settings: true,
      },
      settings: {
        profile: true,
        users: true,
        roles: true,
        resourceGrants: true,
        models: true,
        systemSettings: true,
        audit: true,
      },
    });

    const creatorNav = projectNavigationCapabilities(BUILTIN_ROLE_PERMISSIONS.creator);
    expect(creatorNav).toEqual({
      defaultRoute: '/workspace',
      nav: {
        chat: true,
        pages: true,
        dataSources: false,
        sqlWorkbench: false,
        recentChats: true,
        settings: true,
      },
      settings: {
        profile: true,
        users: false,
        roles: false,
        resourceGrants: false,
        models: false,
        systemSettings: false,
        audit: false,
      },
    });

    const viewerNav = projectNavigationCapabilities(BUILTIN_ROLE_PERMISSIONS.viewer);
    expect(viewerNav).toEqual({
      defaultRoute: '/pages',
      nav: {
        chat: false,
        pages: true,
        dataSources: false,
        sqlWorkbench: false,
        recentChats: false,
        settings: true,
      },
      settings: {
        profile: true,
        users: false,
        roles: false,
        resourceGrants: false,
        models: false,
        systemSettings: false,
        audit: false,
      },
    });

    const customSqlOnly = projectNavigationCapabilities(['data_source.use', 'sql_workbench.use']);
    expect(customSqlOnly.defaultRoute).toBe('/data-sources');
    expect(customSqlOnly.nav).toEqual({
      chat: false,
      pages: false,
      dataSources: true,
      sqlWorkbench: true,
      recentChats: false,
      settings: true,
    });

    const emptyPermissions = projectNavigationCapabilities([]);
    expect(emptyPermissions.defaultRoute).toBe('/settings/profile');
    expect(emptyPermissions.nav).toEqual({
      chat: false,
      pages: false,
      dataSources: false,
      sqlWorkbench: false,
      recentChats: false,
      settings: true,
    });
    expect(emptyPermissions.settings).toEqual({
      profile: true,
      users: false,
      roles: false,
      resourceGrants: false,
      models: false,
      systemSettings: false,
      audit: false,
    });
  });
});
