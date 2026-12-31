import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ResourceGrantItemSchema,
  ResourceGrantListResponseSchema,
  ResourceGrantSubjectsResponseSchema,
  type ResourceGrantItem,
} from '@abi/shared';
import { RequestMethod, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import cookieParser from 'cookie-parser';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AppModule } from '../../src/app.module.js';
import { CLOCK, type Clock } from '../../src/core/clock/clock.js';
import { APP_CONFIG, type AppConfig } from '../../src/core/config/app-config.js';
import { applyMigrations } from '../../src/core/database/migration-runner.js';
import { requestContextMiddleware } from '../../src/core/http/request-context.middleware.js';
import { AuthorizationService } from '../../src/identity/authorization.service.js';
import { PasswordService } from '../../src/identity/password.service.js';

const { Pool } = pg;
const TEST_DB_URL = process.env.ABI_TEST_DB_URL?.trim();
if (!TEST_DB_URL) {
  throw new Error(
    'ABI_TEST_DB_URL must be explicitly set to an isolated PostgreSQL 18 test database.',
  );
}
const DB_URL: string = TEST_DB_URL;

const API_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const MIGRATIONS_DIR = resolve(API_ROOT, 'src/core/database/migrations');

const ADMIN_ROLE_ID = 'a1b00000-0000-4000-8000-000000000001';
const CREATOR_ROLE_ID = 'a1b00000-0000-4000-8000-000000000002';
const VIEWER_ROLE_ID = 'a1b00000-0000-4000-8000-000000000003';
const MISSING_UUID = '99999999-9999-4999-8999-999999999999';

describe('M1-5 Resource Grant engine & management API (real PG 18)', () => {
  let adminPool: pg.Pool;
  let storageDir: string;
  let app: INestApplication;
  let baseUrl: string;
  let passwords: PasswordService;
  let authz: AuthorizationService;

  const fixedNow = new Date('2026-12-31T12:00:00.000Z');
  const testClock: Clock = {
    now: () => fixedNow,
  };

  function makeConfig(): AppConfig {
    return {
      nodeEnv: 'test',
      port: 0,
      host: '127.0.0.1',
      platformDbUrl: DB_URL,
      platformDbPoolMax: 6,
      jwtSecret: 'm1-t6-integration-jwt-secret-32-chars!!',
      dataSourceSecretKey: Buffer.alloc(32, 9).toString('base64'),
      bootstrapAdminToken: 'bootstrap-secret-token-for-m1-t6-tests-64-chars-abcdef0123456789',
      accessTokenTtlSeconds: 900,
      authRateLimitEnabled: false,
      authRateLimitWindowSeconds: 300,
      authRateLimitMaxAttempts: 50,
      storagePath: storageDir,
      sandboxStatus: 'placeholder',
      modelConfigured: false,
    };
  }

  async function resetState(): Promise<void> {
    await adminPool.query(
      'UPDATE abi_instance_meta SET bootstrapped_at = NULL, bootstrapped_by_user_id = NULL, bootstrap_token_hash = NULL WHERE id = 1',
    );
    await adminPool.query('DELETE FROM abi_resource_grant');
    await adminPool.query('DELETE FROM abi_user_session');
    await adminPool.query('DELETE FROM abi_role_member');
    await adminPool.query('DELETE FROM abi_role WHERE is_builtin = false');
    await adminPool.query('DELETE FROM abi_operation_audit_log');
    await adminPool.query('DELETE FROM abi_access_log');
    await adminPool.query('DELETE FROM abi_user');
  }

  async function createUserWithRoles(params: {
    username: string;
    displayName: string;
    password: string;
    roleCodes: string[];
  }): Promise<{ userId: string }> {
    const hash = await passwords.hashPassword(params.password);
    const res = await adminPool.query<{ id: string }>(
      `INSERT INTO abi_user (username, display_name, password_hash, status)
       VALUES ($1, $2, $3, 'active')
       RETURNING id`,
      [params.username, params.displayName, hash],
    );
    const userId = res.rows[0]!.id;
    for (const code of params.roleCodes) {
      await adminPool.query(
        `INSERT INTO abi_role_member (role_id, user_id)
         SELECT id, $1 FROM abi_role WHERE code = $2`,
        [userId, code],
      );
    }
    return { userId };
  }

  async function createCustomRole(params: {
    code: string;
    name: string;
    permissions: string[];
  }): Promise<{ roleId: string }> {
    const res = await adminPool.query<{ id: string }>(
      `INSERT INTO abi_role (code, name, description, is_builtin)
       VALUES ($1, $2, '', false)
       RETURNING id`,
      [params.code, params.name],
    );
    const roleId = res.rows[0]!.id;
    for (const perm of params.permissions) {
      await adminPool.query(
        `INSERT INTO abi_role_permission (role_id, permission_code)
         VALUES ($1, $2)`,
        [roleId, perm],
      );
    }
    return { roleId };
  }

  async function loginAs(username: string, password: string): Promise<string> {
    const res = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { accessToken: string } };
    return body.data.accessToken;
  }

  beforeAll(async () => {
    storageDir = mkdtempSync(join(tmpdir(), 'abi-m1-t6-'));
    adminPool = new Pool({ connectionString: DB_URL, max: 6 });
    await applyMigrations(adminPool, MIGRATIONS_DIR);

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(APP_CONFIG)
      .useValue(makeConfig())
      .overrideProvider(CLOCK)
      .useValue(testClock)
      .compile();

    app = moduleRef.createNestApplication();
    app.use(cookieParser());
    app.use(requestContextMiddleware);
    app.setGlobalPrefix('api/v1', {
      exclude: [{ path: 'health', method: RequestMethod.GET }],
    });
    await app.listen(0, '127.0.0.1');
    baseUrl = await app.getUrl();

    passwords = app.get(PasswordService);
    authz = app.get(AuthorizationService);
  });

  beforeEach(async () => {
    await resetState();
  });

  afterAll(async () => {
    if (app) {
      await app.close();
    }
    if (adminPool) {
      await adminPool.end();
    }
    if (storageDir) {
      rmSync(storageDir, { recursive: true, force: true });
    }
  });

  it('creates, lists, filters, and prevents duplicate active grants for roles and users (specific & wildcard)', async () => {
    const admin = await createUserWithRoles({
      username: 'admin1',
      displayName: 'Admin One',
      password: 'StrongPassword1!',
      roleCodes: ['admin'],
    });
    const viewer = await createUserWithRoles({
      username: 'viewer1',
      displayName: 'Viewer One',
      password: 'StrongPassword1!',
      roleCodes: ['viewer'],
    });
    const adminToken = await loginAs('admin1', 'StrongPassword1!');

    // 1. Subjects endpoint lists roles and users under role.manage
    const subjectsRes = await fetch(`${baseUrl}/api/v1/resource-grants/subjects`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(subjectsRes.status).toBe(200);
    const subjectsBody = (await subjectsRes.json()) as { data: unknown };
    const subjects = ResourceGrantSubjectsResponseSchema.parse(subjectsBody.data);
    expect(subjects.roles.map((r) => r.code)).toEqual(
      expect.arrayContaining(['admin', 'creator', 'viewer']),
    );
    expect(subjects.users.map((u) => u.username)).toEqual(
      expect.arrayContaining(['admin1', 'viewer1']),
    );

    // 2. Create specific Role grant for data_source:use
    const createRoleDsRes = await fetch(`${baseUrl}/api/v1/resource-grants`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        subjectType: 'role',
        subjectId: CREATOR_ROLE_ID,
        resourceKind: 'data_source',
        resourceId: 'ds-sales-pg',
        action: 'use',
      }),
    });
    expect(createRoleDsRes.status).toBe(201);
    const roleDsGrant = ResourceGrantItemSchema.parse(
      ((await createRoleDsRes.json()) as { data: unknown }).data,
    );
    expect(roleDsGrant.subjectLabel).toBe('Creator');
    expect(roleDsGrant.subjectCode).toBe('creator');
    expect(roleDsGrant.resourceKind).toBe('data_source');
    expect(roleDsGrant.resourceId).toBe('ds-sales-pg');
    expect(roleDsGrant.action).toBe('use');
    expect(roleDsGrant.status).toBe('active');
    expect(roleDsGrant.createdBy).toBe(admin.userId);

    // 3. Create wildcard User grant for page:view (resourceId = null)
    const createUserPageRes = await fetch(`${baseUrl}/api/v1/resource-grants`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        subjectType: 'user',
        subjectId: viewer.userId,
        resourceKind: 'page',
        resourceId: null,
        action: 'view',
      }),
    });
    expect(createUserPageRes.status).toBe(201);
    const userPageGrant = ResourceGrantItemSchema.parse(
      ((await createUserPageRes.json()) as { data: unknown }).data,
    );
    expect(userPageGrant.subjectLabel).toBe('Viewer One');
    expect(userPageGrant.subjectCode).toBe('viewer1');
    expect(userPageGrant.resourceId).toBeNull();
    expect(userPageGrant.action).toBe('view');

    // 4. Duplicate active specific grant -> 409 CONFLICT
    const dupSpecificRes = await fetch(`${baseUrl}/api/v1/resource-grants`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        subjectType: 'role',
        subjectId: CREATOR_ROLE_ID,
        resourceKind: 'data_source',
        resourceId: 'ds-sales-pg',
        action: 'use',
      }),
    });
    expect(dupSpecificRes.status).toBe(409);
    const dupSpecificBody = (await dupSpecificRes.json()) as { errorCode: string };
    expect(dupSpecificBody.errorCode).toBe('CONFLICT');

    // 5. Duplicate active wildcard grant (NULLS NOT DISTINCT) -> 409 CONFLICT
    const dupWildcardRes = await fetch(`${baseUrl}/api/v1/resource-grants`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        subjectType: 'user',
        subjectId: viewer.userId,
        resourceKind: 'page',
        resourceId: null,
        action: 'view',
      }),
    });
    expect(dupWildcardRes.status).toBe(409);

    // 6. Missing subject -> 404 NOT_FOUND
    const missingRoleRes = await fetch(`${baseUrl}/api/v1/resource-grants`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        subjectType: 'role',
        subjectId: MISSING_UUID,
        resourceKind: 'page',
        action: 'view',
      }),
    });
    expect(missingRoleRes.status).toBe(404);

    const missingUserRes = await fetch(`${baseUrl}/api/v1/resource-grants`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        subjectType: 'user',
        subjectId: MISSING_UUID,
        resourceKind: 'data_source',
        action: 'use',
      }),
    });
    expect(missingUserRes.status).toBe(404);

    // 7. Filtering by subjectType and resourceKind
    const listRoleDsRes = await fetch(
      `${baseUrl}/api/v1/resource-grants?subjectType=role&resourceKind=data_source&status=active`,
      { headers: { Authorization: `Bearer ${adminToken}` } },
    );
    expect(listRoleDsRes.status).toBe(200);
    const listRoleDs = ResourceGrantListResponseSchema.parse(
      ((await listRoleDsRes.json()) as { data: unknown }).data,
    );
    expect(listRoleDs.total).toBe(1);
    expect(listRoleDs.items[0]!.id).toBe(roleDsGrant.id);

    // 8. Operation Audit written for creates
    const auditRes = await adminPool.query<{
      action: string;
      resource_kind: string;
      resource_id: string;
      outcome: string;
    }>(
      `SELECT action, resource_kind, resource_id, outcome
       FROM abi_operation_audit_log
       WHERE action = 'resource_grant.create'
       ORDER BY occurred_at ASC`,
    );
    expect(auditRes.rows).toHaveLength(2);
    expect(auditRes.rows.map((r) => r.resource_id)).toEqual(
      expect.arrayContaining(['ds-sales-pg', '*']),
    );
  });

  it('rejects legacy resource kinds and mismatched actions at the HTTP boundary', async () => {
    await createUserWithRoles({
      username: 'admin1',
      displayName: 'Admin One',
      password: 'StrongPassword1!',
      roleCodes: ['admin'],
    });
    const adminToken = await loginAs('admin1', 'StrongPassword1!');

    const badCases = [
      {
        subjectType: 'role',
        subjectId: VIEWER_ROLE_ID,
        resourceKind: 'report',
        resourceId: 'r-1',
        action: 'view',
      },
      {
        subjectType: 'role',
        subjectId: VIEWER_ROLE_ID,
        resourceKind: 'board',
        resourceId: 'b-1',
        action: 'edit',
      },
      {
        subjectType: 'role',
        subjectId: VIEWER_ROLE_ID,
        resourceKind: 'dataset',
        resourceId: 'd-1',
        action: 'use',
      },
      {
        subjectType: 'role',
        subjectId: VIEWER_ROLE_ID,
        resourceKind: 'page',
        resourceId: 'p-1',
        action: 'use',
      },
      {
        subjectType: 'role',
        subjectId: VIEWER_ROLE_ID,
        resourceKind: 'data_source',
        resourceId: 'ds-1',
        action: 'delete',
      },
    ];

    for (const payload of badCases) {
      const res = await fetch(`${baseUrl}/api/v1/resource-grants`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${adminToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { errorCode: string };
      expect(body.errorCode).toBe('VALIDATION_ERROR');
    }
  });

  it('enforces Function Permission ∩ (Role Grant ∪ User Grant) with NO admin super-bypass', async () => {
    const admin = await createUserWithRoles({
      username: 'admin1',
      displayName: 'Admin One',
      password: 'StrongPassword1!',
      roleCodes: ['admin'],
    });
    const creator = await createUserWithRoles({
      username: 'creator1',
      displayName: 'Creator One',
      password: 'StrongPassword1!',
      roleCodes: ['creator'],
    });
    const viewer = await createUserWithRoles({
      username: 'viewer1',
      displayName: 'Viewer One',
      password: 'StrongPassword1!',
      roleCodes: ['viewer'],
    });
    const multiRolePerm = await createCustomRole({
      code: 'ds_user',
      name: 'DS User',
      permissions: ['data_source.use'],
    });
    const multiRoleGrant = await createCustomRole({
      code: 'ds_grant_holder',
      name: 'DS Grant Holder',
      permissions: [],
    });
    const multiUser = await createUserWithRoles({
      username: 'multi1',
      displayName: 'Multi Role User',
      password: 'StrongPassword1!',
      roleCodes: ['ds_user', 'ds_grant_holder'],
    });

    const adminToken = await loginAs('admin1', 'StrongPassword1!');

    // Admin has ALL 13 function permissions, yet NO resource grant => DENIED (NO super-bypass!)
    expect(
      await authz.hasResourceAccess({
        userId: admin.userId,
        requiredPermission: 'data_source.use',
        resourceKind: 'data_source',
        resourceId: 'ds-secret',
        action: 'use',
      }),
    ).toBe(false);
    expect(
      await authz.hasResourceAccess({
        userId: admin.userId,
        requiredPermission: 'page.view',
        resourceKind: 'page',
        resourceId: 'page-1',
        action: 'view',
      }),
    ).toBe(false);

    // Grant Admin explicit wildcard page:view -> allowed now
    const adminGrantRes = await fetch(`${baseUrl}/api/v1/resource-grants`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        subjectType: 'role',
        subjectId: ADMIN_ROLE_ID,
        resourceKind: 'page',
        resourceId: null,
        action: 'view',
      }),
    });
    expect(adminGrantRes.status).toBe(201);
    const adminGrant: ResourceGrantItem = ResourceGrantItemSchema.parse(
      ((await adminGrantRes.json()) as { data: unknown }).data,
    );
    expect(
      await authz.hasResourceAccess({
        userId: admin.userId,
        requiredPermission: 'page.view',
        resourceKind: 'page',
        resourceId: 'page-any',
        action: 'view',
      }),
    ).toBe(true);
    expect(
      await authz.hasResourceAccess({
        userId: admin.userId,
        requiredPermission: 'page.view',
        resourceKind: 'page',
        resourceId: null,
        action: 'view',
      }),
    ).toBe(true);
    // Different action still denied for admin
    expect(
      await authz.hasResourceAccess({
        userId: admin.userId,
        requiredPermission: 'page.publish',
        resourceKind: 'page',
        resourceId: 'page-any',
        action: 'publish',
      }),
    ).toBe(false);

    // Missing Function Permission + existing Role Grant => DENIED
    await fetch(`${baseUrl}/api/v1/resource-grants`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        subjectType: 'role',
        subjectId: CREATOR_ROLE_ID,
        resourceKind: 'data_source',
        resourceId: 'ds-1',
        action: 'use',
      }),
    });
    expect(
      await authz.hasResourceAccess({
        userId: creator.userId,
        requiredPermission: 'data_source.use',
        resourceKind: 'data_source',
        resourceId: 'ds-1',
        action: 'use',
      }),
    ).toBe(false);

    // Missing Function Permission + existing User Grant => DENIED
    await fetch(`${baseUrl}/api/v1/resource-grants`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        subjectType: 'user',
        subjectId: viewer.userId,
        resourceKind: 'page',
        resourceId: 'page-pub',
        action: 'publish',
      }),
    });
    expect(
      await authz.hasResourceAccess({
        userId: viewer.userId,
        requiredPermission: 'page.publish',
        resourceKind: 'page',
        resourceId: 'page-pub',
        action: 'publish',
      }),
    ).toBe(false);

    // Specific User Grant + Function Permission => exact resource allowed, other & wildcard denied
    await fetch(`${baseUrl}/api/v1/resource-grants`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        subjectType: 'user',
        subjectId: viewer.userId,
        resourceKind: 'page',
        resourceId: 'page-exact',
        action: 'view',
      }),
    });
    expect(
      await authz.hasResourceAccess({
        userId: viewer.userId,
        requiredPermission: 'page.view',
        resourceKind: 'page',
        resourceId: 'page-exact',
        action: 'view',
      }),
    ).toBe(true);
    expect(
      await authz.hasResourceAccess({
        userId: viewer.userId,
        requiredPermission: 'page.view',
        resourceKind: 'page',
        resourceId: 'page-other',
        action: 'view',
      }),
    ).toBe(false);
    expect(
      await authz.hasResourceAccess({
        userId: viewer.userId,
        requiredPermission: 'page.view',
        resourceKind: 'page',
        resourceId: null,
        action: 'view',
      }),
    ).toBe(false);

    // Multi-role union: permission from ds_user + grant from ds_grant_holder => ALLOWED
    await fetch(`${baseUrl}/api/v1/resource-grants`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        subjectType: 'role',
        subjectId: multiRoleGrant.roleId,
        resourceKind: 'data_source',
        resourceId: 'ds-finance',
        action: 'use',
      }),
    });
    expect(multiRolePerm.roleId).toBeTruthy();
    expect(
      await authz.hasResourceAccess({
        userId: multiUser.userId,
        requiredPermission: 'data_source.use',
        resourceKind: 'data_source',
        resourceId: 'ds-finance',
        action: 'use',
      }),
    ).toBe(true);

    // Fail-closed on invalid action passed to engine directly
    expect(
      await authz.hasResourceAccess({
        userId: admin.userId,
        requiredPermission: 'page.view',
        resourceKind: 'page',
        resourceId: 'page-any',
        action: 'use',
      }),
    ).toBe(false);

    // Soft-revoke admin's grant => immediate denial + audit + 409 on re-revoke + re-create allowed
    const revokeRes = await fetch(`${baseUrl}/api/v1/resource-grants/${adminGrant.id}/revoke`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ reason: 'Quarterly access review' }),
    });
    expect(revokeRes.status).toBe(200);
    const revokedGrant = ResourceGrantItemSchema.parse(
      ((await revokeRes.json()) as { data: unknown }).data,
    );
    expect(revokedGrant.status).toBe('revoked');
    expect(revokedGrant.revokedBy).toBe(admin.userId);
    expect(revokedGrant.revokeReason).toBe('Quarterly access review');
    expect(revokedGrant.revokedAt).toBe(fixedNow.toISOString());

    // Immediate denial after revoke
    expect(
      await authz.hasResourceAccess({
        userId: admin.userId,
        requiredPermission: 'page.view',
        resourceKind: 'page',
        resourceId: 'page-any',
        action: 'view',
      }),
    ).toBe(false);

    // Re-revoking returns 409 CONFLICT
    const reRevokeRes = await fetch(`${baseUrl}/api/v1/resource-grants/${adminGrant.id}/revoke`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ reason: 'duplicate revoke' }),
    });
    expect(reRevokeRes.status).toBe(409);

    // Status filter 'revoked' shows the revoked grant; 'active' excludes it
    const revokedListRes = await fetch(`${baseUrl}/api/v1/resource-grants?status=revoked`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    const revokedList = ResourceGrantListResponseSchema.parse(
      ((await revokedListRes.json()) as { data: unknown }).data,
    );
    expect(revokedList.items.map((i) => i.id)).toEqual([adminGrant.id]);

    // Operation Audit recorded revoke with reason
    const revokeAudit = await adminPool.query<{
      outcome: string;
      detail: { revokeReason?: string | null };
    }>(
      `SELECT outcome, detail
       FROM abi_operation_audit_log
       WHERE action = 'resource_grant.revoke'`,
    );
    expect(revokeAudit.rows).toHaveLength(1);
    expect(revokeAudit.rows[0]!.outcome).toBe('allowed');
    expect(revokeAudit.rows[0]!.detail.revokeReason).toBe('Quarterly access review');

    // Re-creating the exact same grant after soft-revoke succeeds (partial unique index ignores revoked)
    const recreateRes = await fetch(`${baseUrl}/api/v1/resource-grants`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        subjectType: 'role',
        subjectId: ADMIN_ROLE_ID,
        resourceKind: 'page',
        resourceId: null,
        action: 'view',
      }),
    });
    expect(recreateRes.status).toBe(201);
  });

  it('denies unauthorized callers with 403 and writes denied Operation Audit records', async () => {
    await createUserWithRoles({
      username: 'admin1',
      displayName: 'Admin One',
      password: 'StrongPassword1!',
      roleCodes: ['admin'],
    });
    const viewer = await createUserWithRoles({
      username: 'viewer1',
      displayName: 'Viewer One',
      password: 'StrongPassword1!',
      roleCodes: ['viewer'],
    });
    const adminToken = await loginAs('admin1', 'StrongPassword1!');
    const viewerToken = await loginAs('viewer1', 'StrongPassword1!');

    const createRes = await fetch(`${baseUrl}/api/v1/resource-grants`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        subjectType: 'role',
        subjectId: VIEWER_ROLE_ID,
        resourceKind: 'page',
        resourceId: 'page-1',
        action: 'view',
      }),
    });
    const grantId = ((await createRes.json()) as { data: { id: string } }).data.id;

    const attempts = [
      fetch(`${baseUrl}/api/v1/resource-grants`, {
        headers: { Authorization: `Bearer ${viewerToken}` },
      }),
      fetch(`${baseUrl}/api/v1/resource-grants/subjects`, {
        headers: { Authorization: `Bearer ${viewerToken}` },
      }),
      fetch(`${baseUrl}/api/v1/resource-grants`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${viewerToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          subjectType: 'user',
          subjectId: viewer.userId,
          resourceKind: 'data_source',
          resourceId: null,
          action: 'manage',
        }),
      }),
      fetch(`${baseUrl}/api/v1/resource-grants/${grantId}/revoke`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${viewerToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ reason: 'unauthorized attempt' }),
      }),
    ];

    for (const promise of attempts) {
      const res = await promise;
      expect(res.status).toBe(403);
      const body = (await res.json()) as { errorCode: string };
      expect(body.errorCode).toBe('FORBIDDEN');
    }

    const deniedAudit = await adminPool.query<{
      actor_user_id: string;
      outcome: string;
    }>(
      `SELECT actor_user_id, outcome
       FROM abi_operation_audit_log
       WHERE outcome = 'denied'`,
    );
    expect(deniedAudit.rows).toHaveLength(4);
    expect(deniedAudit.rows.every((r) => r.actor_user_id === viewer.userId)).toBe(true);
  });
});
