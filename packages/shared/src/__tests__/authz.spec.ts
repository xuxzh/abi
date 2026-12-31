import { describe, expect, it } from 'vitest';
import {
  BUILTIN_ROLE_CODES,
  BUILTIN_ROLE_PERMISSIONS,
  FUNCTION_PERMISSIONS,
  FunctionPermissionSchema,
  RESOURCE_ACTIONS_BY_KIND,
  RESOURCE_KINDS,
  ResourceKindSchema,
  isValidResourceAction,
} from '../authz.js';

describe('@abi/shared authz contracts', () => {
  it('registers exactly 13 canonical M1 function permissions and rejects legacy codes', () => {
    expect(FUNCTION_PERMISSIONS).toHaveLength(13);
    expect(new Set(FUNCTION_PERMISSIONS).size).toBe(13);

    expect(FunctionPermissionSchema.safeParse('user.manage').success).toBe(true);
    expect(FunctionPermissionSchema.safeParse('chat.use').success).toBe(true);
    expect(FunctionPermissionSchema.safeParse('report.view').success).toBe(false);
    expect(FunctionPermissionSchema.safeParse('board.manage').success).toBe(false);
    expect(FunctionPermissionSchema.safeParse('menu.manage').success).toBe(false);
  });

  it('defines immutable builtin role permission sets matching the M1 spec', () => {
    expect(BUILTIN_ROLE_CODES).toEqual(['admin', 'creator', 'viewer']);
    expect(BUILTIN_ROLE_PERMISSIONS.admin).toEqual(FUNCTION_PERMISSIONS);
    expect(BUILTIN_ROLE_PERMISSIONS.creator).toEqual([
      'chat.use',
      'page.view',
      'page.create',
      'page.publish',
    ]);
    expect(BUILTIN_ROLE_PERMISSIONS.viewer).toEqual(['page.view']);
  });

  it('validates canonical resource kinds and allowed actions strictly', () => {
    expect(RESOURCE_KINDS).toEqual(['data_source', 'page']);
    expect(RESOURCE_ACTIONS_BY_KIND.data_source).toEqual(['use', 'manage']);
    expect(RESOURCE_ACTIONS_BY_KIND.page).toEqual(['view', 'edit', 'publish', 'delete']);

    expect(ResourceKindSchema.safeParse('report').success).toBe(false);
    expect(ResourceKindSchema.safeParse('dataset').success).toBe(false);

    expect(isValidResourceAction('data_source', 'use')).toBe(true);
    expect(isValidResourceAction('data_source', 'delete')).toBe(false);
    expect(isValidResourceAction('page', 'publish')).toBe(true);
    expect(isValidResourceAction('page', 'use')).toBe(false);
  });
});
