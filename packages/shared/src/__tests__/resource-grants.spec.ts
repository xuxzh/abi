import { describe, expect, it } from 'vitest';
import {
  CreateResourceGrantRequestSchema,
  ResourceGrantItemSchema,
  ResourceGrantListQuerySchema,
  ResourceGrantListResponseSchema,
  RevokeResourceGrantRequestSchema,
  getResourceActionsForKind,
} from '../resource-grants.js';
import { SHARED_MESSAGES, SUPPORTED_LOCALES } from '../i18n.js';

const ROLE_ID = 'a1b00000-0000-4000-8000-000000000002';
const USER_ID = '11111111-1111-4111-8111-111111111111';
const GRANT_ID = '22222222-2222-4222-8222-222222222222';

describe('@abi/shared resource-grants contracts', () => {
  it('validates canonical data_source and page resource grants (specific and wildcard)', () => {
    expect(getResourceActionsForKind('data_source')).toEqual(['use', 'manage']);
    expect(getResourceActionsForKind('page')).toEqual(['view', 'edit', 'publish', 'delete']);

    const specificDataSource = CreateResourceGrantRequestSchema.safeParse({
      subjectType: 'role',
      subjectId: ROLE_ID,
      resourceKind: 'data_source',
      resourceId: 'ds_orders_pg',
      action: 'use',
    });
    expect(specificDataSource.success).toBe(true);
    if (specificDataSource.success) {
      expect(specificDataSource.data.resourceId).toBe('ds_orders_pg');
    }

    const wildcardPage = CreateResourceGrantRequestSchema.safeParse({
      subjectType: 'user',
      subjectId: USER_ID,
      resourceKind: 'page',
      resourceId: null,
      action: 'publish',
    });
    expect(wildcardPage.success).toBe(true);
    if (wildcardPage.success) {
      expect(wildcardPage.data.resourceId).toBeNull();
    }

    // Omitting resourceId defaults to null (all of kind)
    const omittedResourceId = CreateResourceGrantRequestSchema.safeParse({
      subjectType: 'role',
      subjectId: ROLE_ID,
      resourceKind: 'page',
      action: 'view',
    });
    expect(omittedResourceId.success).toBe(true);
    if (omittedResourceId.success) {
      expect(omittedResourceId.data.resourceId).toBeNull();
    }
  });

  it('rejects legacy resource kinds, mismatched actions, blank resourceId, and invalid UUIDs', () => {
    // Legacy resource kinds
    for (const legacyKind of ['report', 'board', 'dataset', 'menu']) {
      expect(
        CreateResourceGrantRequestSchema.safeParse({
          subjectType: 'role',
          subjectId: ROLE_ID,
          resourceKind: legacyKind,
          resourceId: 'res-1',
          action: 'view',
        }).success,
      ).toBe(false);
    }

    // Mismatched actions
    expect(
      CreateResourceGrantRequestSchema.safeParse({
        subjectType: 'role',
        subjectId: ROLE_ID,
        resourceKind: 'page',
        resourceId: 'page-1',
        action: 'use',
      }).success,
    ).toBe(false);

    expect(
      CreateResourceGrantRequestSchema.safeParse({
        subjectType: 'role',
        subjectId: ROLE_ID,
        resourceKind: 'data_source',
        resourceId: 'ds-1',
        action: 'delete',
      }).success,
    ).toBe(false);

    expect(
      CreateResourceGrantRequestSchema.safeParse({
        subjectType: 'user',
        subjectId: USER_ID,
        resourceKind: 'data_source',
        resourceId: null,
        action: 'publish',
      }).success,
    ).toBe(false);

    // Invalid subject type / UUID / blank resourceId
    expect(
      CreateResourceGrantRequestSchema.safeParse({
        subjectType: 'group',
        subjectId: ROLE_ID,
        resourceKind: 'page',
        action: 'view',
      }).success,
    ).toBe(false);

    expect(
      CreateResourceGrantRequestSchema.safeParse({
        subjectType: 'user',
        subjectId: 'not-a-uuid',
        resourceKind: 'page',
        action: 'view',
      }).success,
    ).toBe(false);

    expect(
      CreateResourceGrantRequestSchema.safeParse({
        subjectType: 'user',
        subjectId: USER_ID,
        resourceKind: 'page',
        resourceId: '   ',
        action: 'view',
      }).success,
    ).toBe(false);

    // Reject unknown extra fields (.strict())
    expect(
      CreateResourceGrantRequestSchema.safeParse({
        subjectType: 'role',
        subjectId: ROLE_ID,
        resourceKind: 'page',
        action: 'view',
        bypass: true,
      }).success,
    ).toBe(false);
  });

  it('validates list query defaults, filters, and revoke payload', () => {
    const defaultQuery = ResourceGrantListQuerySchema.safeParse({});
    expect(defaultQuery.success).toBe(true);
    if (defaultQuery.success) {
      expect(defaultQuery.data).toEqual({
        status: 'active',
        page: 1,
        pageSize: 50,
      });
    }

    const filtered = ResourceGrantListQuerySchema.safeParse({
      subjectType: 'user',
      subjectId: USER_ID,
      resourceKind: 'data_source',
      resourceId: 'ds_orders_pg',
      status: 'all',
      page: '2',
      pageSize: '25',
    });
    expect(filtered.success).toBe(true);
    if (filtered.success) {
      expect(filtered.data.resourceId).toBe('ds_orders_pg');
      expect(filtered.data.page).toBe(2);
      expect(filtered.data.pageSize).toBe(25);
    }

    expect(
      ResourceGrantListQuerySchema.safeParse({
        resourceId: '   ',
      }).success,
    ).toBe(false);

    // Legacy resourceKind rejected in query too
    expect(
      ResourceGrantListQuerySchema.safeParse({
        resourceKind: 'report',
      }).success,
    ).toBe(false);

    expect(RevokeResourceGrantRequestSchema.safeParse({}).success).toBe(true);
    expect(
      RevokeResourceGrantRequestSchema.safeParse({ reason: 'Access no longer needed' }).success,
    ).toBe(true);
    expect(
      RevokeResourceGrantRequestSchema.safeParse({ reason: 'a'.repeat(501) }).success,
    ).toBe(false);
  });

  it('validates grant item and paginated list response shapes', () => {
    const item = {
      id: GRANT_ID,
      subjectType: 'role',
      subjectId: ROLE_ID,
      subjectLabel: 'Creator',
      subjectCode: 'creator',
      resourceKind: 'data_source',
      resourceId: null,
      action: 'use',
      status: 'active',
      createdBy: USER_ID,
      createdAt: '2026-12-31T10:00:00.000Z',
      revokedAt: null,
      revokedBy: null,
      revokeReason: null,
    };
    expect(ResourceGrantItemSchema.safeParse(item).success).toBe(true);
    expect(
      ResourceGrantListResponseSchema.safeParse({
        items: [item],
        total: 1,
        page: 1,
        pageSize: 50,
      }).success,
    ).toBe(true);
  });

  it('restricts model resource grants to role subjects, concrete UUID resourceId, and use action', () => {
    const MODEL_ID = '33333333-3333-4333-8333-333333333333';
    expect(getResourceActionsForKind('model')).toEqual(['use']);

    expect(
      CreateResourceGrantRequestSchema.safeParse({
        subjectType: 'role',
        subjectId: ROLE_ID,
        resourceKind: 'model',
        resourceId: MODEL_ID,
        action: 'use',
      }).success,
    ).toBe(true);

    // Reject user subject
    expect(
      CreateResourceGrantRequestSchema.safeParse({
        subjectType: 'user',
        subjectId: USER_ID,
        resourceKind: 'model',
        resourceId: MODEL_ID,
        action: 'use',
      }).success,
    ).toBe(false);

    // Reject null / omitted / wildcard / non-UUID resourceId
    for (const invalidId of [null, undefined, '*', 'not-a-uuid', '   ']) {
      expect(
        CreateResourceGrantRequestSchema.safeParse({
          subjectType: 'role',
          subjectId: ROLE_ID,
          resourceKind: 'model',
          resourceId: invalidId,
          action: 'use',
        }).success,
      ).toBe(false);
    }

    // Reject non-use actions
    for (const invalidAction of ['manage', 'view', 'edit', 'publish', 'delete']) {
      expect(
        CreateResourceGrantRequestSchema.safeParse({
          subjectType: 'role',
          subjectId: ROLE_ID,
          resourceKind: 'model',
          resourceId: MODEL_ID,
          action: invalidAction,
        }).success,
      ).toBe(false);
    }
  });

  it('defines bilingual shared error and resource action messages', () => {
    const keys = [
      'authz.resourceGrantExists',
      'authz.resourceGrantNotFound',
      'authz.resourceGrantAlreadyRevoked',
      'resourceAction.use',
      'resourceAction.manage',
      'resourceAction.view',
      'resourceAction.edit',
      'resourceAction.publish',
      'resourceAction.delete',
    ];
    for (const key of keys) {
      for (const locale of SUPPORTED_LOCALES) {
        expect(SHARED_MESSAGES[locale][key]).toBeTruthy();
      }
    }
  });
});
