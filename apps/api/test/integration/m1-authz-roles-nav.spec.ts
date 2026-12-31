import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BUILTIN_ROLE_PERMISSIONS,
  FUNCTION_PERMISSIONS,
  NavigationCapabilitiesSchema,
  PermissionCatalogResponseSchema,
  RoleListResponseSchema,
  RoleMembersResponseSchema,
  RoleSummarySchema,
  type NavigationCapabilities,
  type RoleSummary,
} from '@abi/shared';
import { ConflictException, RequestMethod, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import cookieParser from 'cookie-parser';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../../src/app.module.js';
import { CLOCK, type Clock } from '../../src/core/clock/clock.js';
import { APP_CONFIG, type AppConfig } from '../../src/core/config/app-config.js';
import { applyMigrations } from '../../src/core/database/migration-runner.js';
import { PlatformDatabaseService } from '../../src/core/database/platform-database.service.js';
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

const BOOTSTRAP_TOKEN = 'bootstrap-secret-token-for-m1-t5-tests-64-chars-abcdef0123456789';

describe('M1-4 Authorization engine, builtin/custom roles, 403 denied audit & nav capabilities (real PG 18)', () => {
  let adminPool: pg.Pool;
  let storageDir: string;
  let app: INestApplication;
  let baseUrl: string;
  let passwords: PasswordService;
  let authz: AuthorizationService;
  let db: PlatformDatabaseService;

  const testClock: Clock = {
    now: () => new Date('2026-12-31T10:00:00.000Z'),
  };

  function makeConfig(): AppConfig {
    return {
      nodeEnv: 'test',
      port: 0,
      host: '127.0.0.1',
      platformDbUrl: DB_URL,
      platformDbPoolMax: 6,
      jwtSecret: 'm1-t5-integration-jwt-secret-32-chars!!',
      dataSourceSecretKey: Buffer.alloc(32, 7).toString('base64'),
      bootstrapAdminToken: BOOTSTRAP_TOKEN,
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
    status?: 'active' | 'disabled';
  }): Promise<{ userId: string }> {
    const hash = await passwords.hashPassword(params.password);
    const insertRes = await adminPool.query<{ id: string }>(
      `INSERT INTO abi_user (username, display_name, password_hash, status)
       VALUES ($1, $2, $3, $4)
       RETURNING id`,
      [params.username, params.displayName, hash, params.status ?? 'active'],
    );
    const userId = insertRes.rows[0]!.id;

    for (const code of params.roleCodes) {
      await adminPool.query(
        `INSERT INTO abi_role_member (role_id, user_id)
         SELECT id, $1 FROM abi_role WHERE code = $2`,
        [userId, code],
      );
    }

    return { userId };
  }

  async function loginAs(username: string, password: string): Promise<{
    accessToken: string;
    userId: string;
  }> {
    const res = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      data: { accessToken: string; user: { id: string } };
    };
    return { accessToken: body.data.accessToken, userId: body.data.user.id };
  }

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: DB_URL, max: 6 });
    storageDir = mkdtempSync(join(tmpdir(), 'abi-m1-t5-'));
    await applyMigrations(adminPool, MIGRATIONS_DIR);
    await resetState();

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
    db = app.get(PlatformDatabaseService);
  });

  afterAll(async () => {
    await app.close();
    await resetState();
    await adminPool.end();
    rmSync(storageDir, { recursive: true, force: true });
  });

  it('enforces builtin role immutability, permission catalog localization, 403 denied audit, custom role CRUD, union/revocation, anti-lockout, and nav capabilities', async () => {
    // 1. Bootstrap first admin
    const bootstrapRes = await fetch(`${baseUrl}/api/v1/setup/bootstrap`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        bootstrapToken: BOOTSTRAP_TOKEN,
        username: 'admin_root',
        displayName: 'Root Admin',
        password: 'AdminPassword!99',
      }),
    });
    expect(bootstrapRes.status).toBe(201);
    const bootstrapBody = (await bootstrapRes.json()) as {
      data: { accessToken: string; user: { id: string } };
    };
    const adminToken = bootstrapBody.data.accessToken;
    const adminUserId = bootstrapBody.data.user.id;

    // Seed additional users: creator, viewer, backupAdmin (active), disabledAdmin (disabled)
    const creator = await createUserWithRoles({
      username: 'creator_one',
      displayName: 'Creator One',
      password: 'UserPassword!99',
      roleCodes: ['creator'],
    });
    const viewer = await createUserWithRoles({
      username: 'viewer_one',
      displayName: 'Viewer One',
      password: 'UserPassword!99',
      roleCodes: ['viewer'],
    });
    const backupAdmin = await createUserWithRoles({
      username: 'admin_two',
      displayName: 'Backup Admin',
      password: 'UserPassword!99',
      roleCodes: ['viewer'],
    });
    const disabledUser = await createUserWithRoles({
      username: 'disabled_adm',
      displayName: 'Disabled Candidate',
      password: 'UserPassword!99',
      roleCodes: [],
      status: 'disabled',
    });

    const creatorSession = await loginAs('creator_one', 'UserPassword!99');
    const viewerSession = await loginAs('viewer_one', 'UserPassword!99');

    // 2. Permission catalog returns all 14 canonical permissions localized in en and zh-CN
    const permsEnRes = await fetch(`${baseUrl}/api/v1/permissions`, {
      headers: { Authorization: `Bearer ${adminToken}`, 'Accept-Language': 'en' },
    });
    expect(permsEnRes.status).toBe(200);
    const permsEnBody = (await permsEnRes.json()) as { data: unknown };
    const parsedPermsEn = PermissionCatalogResponseSchema.parse(permsEnBody.data);
    expect(parsedPermsEn.items).toHaveLength(14);
    expect(parsedPermsEn.items.map((item) => item.code)).toEqual([...FUNCTION_PERMISSIONS]);
    expect(parsedPermsEn.items.find((i) => i.code === 'role.manage')?.label).toBe(
      'Manage Roles & Grants',
    );

    const permsZhRes = await fetch(`${baseUrl}/api/v1/permissions`, {
      headers: { Authorization: `Bearer ${adminToken}`, 'Accept-Language': 'zh-CN' },
    });
    expect(permsZhRes.status).toBe(200);
    const permsZhBody = (await permsZhRes.json()) as { data: unknown };
    const parsedPermsZh = PermissionCatalogResponseSchema.parse(permsZhBody.data);
    expect(parsedPermsZh.items.find((i) => i.code === 'role.manage')?.label).toBe('角色与授权管理');

    // 3. Builtin roles match spec and are immutable & undeletable
    const rolesRes = await fetch(`${baseUrl}/api/v1/roles`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(rolesRes.status).toBe(200);
    const rolesBody = (await rolesRes.json()) as { data: unknown };
    const rolesList = RoleListResponseSchema.parse(rolesBody.data);
    expect(rolesList.items).toHaveLength(3);

    const adminRole = rolesList.items.find((r) => r.code === 'admin')!;
    const creatorRole = rolesList.items.find((r) => r.code === 'creator')!;
    const viewerRole = rolesList.items.find((r) => r.code === 'viewer')!;

    expect(adminRole.isBuiltin).toBe(true);
    expect(adminRole.permissions).toEqual([...BUILTIN_ROLE_PERMISSIONS.admin]);
    expect(adminRole.memberCount).toBe(1);

    expect(creatorRole.isBuiltin).toBe(true);
    expect(creatorRole.permissions).toEqual([...BUILTIN_ROLE_PERMISSIONS.creator]);
    expect(viewerRole.isBuiltin).toBe(true);
    expect(viewerRole.permissions).toEqual([...BUILTIN_ROLE_PERMISSIONS.viewer]);

    // Attempt to mutate builtin role metadata -> 409 CONFLICT
    const patchBuiltinRes = await fetch(`${baseUrl}/api/v1/roles/${viewerRole.id}`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
        'Accept-Language': 'en',
      },
      body: JSON.stringify({ name: 'Hacked Viewer' }),
    });
    expect(patchBuiltinRes.status).toBe(409);
    const patchBuiltinBody = (await patchBuiltinRes.json()) as {
      errorCode: string;
      messageKey: string;
    };
    expect(patchBuiltinBody.errorCode).toBe('CONFLICT');
    expect(patchBuiltinBody.messageKey).toBe('authz.builtinRoleImmutable');

    // Attempt to mutate builtin role permissions -> 409 CONFLICT
    const putBuiltinPermsRes = await fetch(`${baseUrl}/api/v1/roles/${viewerRole.id}/permissions`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ permissions: ['page.view', 'role.manage'] }),
    });
    expect(putBuiltinPermsRes.status).toBe(409);
    const putBuiltinPermsBody = (await putBuiltinPermsRes.json()) as { messageKey: string };
    expect(putBuiltinPermsBody.messageKey).toBe('authz.builtinRoleImmutable');

    // Attempt to delete builtin role -> 409 CONFLICT
    const deleteBuiltinRes = await fetch(`${baseUrl}/api/v1/roles/${creatorRole.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(deleteBuiltinRes.status).toBe(409);
    const deleteBuiltinBody = (await deleteBuiltinRes.json()) as { messageKey: string };
    expect(deleteBuiltinBody.messageKey).toBe('authz.builtinRoleCannotDelete');

    // 4. Unauthorized user direct calls return 403 FORBIDDEN + write denied Operation Audit
    const viewerRolesRes = await fetch(`${baseUrl}/api/v1/roles`, {
      headers: { Authorization: `Bearer ${viewerSession.accessToken}`, 'Accept-Language': 'en' },
    });
    expect(viewerRolesRes.status).toBe(403);
    const viewerRolesBody = (await viewerRolesRes.json()) as {
      errorCode: string;
      messageKey: string;
      traceId?: string;
    };
    expect(viewerRolesBody.errorCode).toBe('FORBIDDEN');
    expect(viewerRolesBody.messageKey).toBe('error.FORBIDDEN');

    const deniedAuditRows = await adminPool.query<{
      actor_user_id: string;
      actor_username: string;
      action: string;
      outcome: string;
      http_method: string;
      http_path: string;
      detail: { requiredPermissions?: string[]; missingPermissions?: string[] };
    }>(
      `SELECT actor_user_id, actor_username, action, outcome, http_method, http_path, detail
       FROM abi_operation_audit_log
       WHERE actor_user_id = $1 AND outcome = 'denied'`,
      [viewer.userId],
    );
    expect(deniedAuditRows.rows).toHaveLength(1);
    expect(deniedAuditRows.rows[0]).toMatchObject({
      actor_user_id: viewer.userId,
      actor_username: 'viewer_one',
      action: 'authz.permission_denied',
      outcome: 'denied',
      http_method: 'GET',
      http_path: '/api/v1/roles',
    });
    expect(deniedAuditRows.rows[0]?.detail.requiredPermissions).toEqual(['role.manage']);
    expect(deniedAuditRows.rows[0]?.detail.missingPermissions).toEqual(['role.manage']);

    // 5. Last-active-admin anti-lockout protection
    // 5a. Cannot clear admin members
    const clearAdminRes = await fetch(`${baseUrl}/api/v1/roles/${adminRole.id}/members`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ userIds: [] }),
    });
    expect(clearAdminRes.status).toBe(409);
    const clearAdminBody = (await clearAdminRes.json()) as { messageKey: string };
    expect(clearAdminBody.messageKey).toBe('authz.lastActiveAdmin');

    // 5b. Cannot replace last active admin with ONLY a disabled user
    const disabledOnlyAdminRes = await fetch(`${baseUrl}/api/v1/roles/${adminRole.id}/members`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ userIds: [disabledUser.userId] }),
    });
    expect(disabledOnlyAdminRes.status).toBe(409);
    expect(((await disabledOnlyAdminRes.json()) as { messageKey: string }).messageKey).toBe(
      'authz.lastActiveAdmin',
    );

    // 5c. Direct service anti-lockout guard for disabling last active admin (used by #7)
    await expect(
      db.runInTransaction((manager) =>
        authz.assertNotRemovingLastActiveAdmin({ disablingUserId: adminUserId }, manager),
      ),
    ).rejects.toBeInstanceOf(ConflictException);

    // 5d. Adding a second active admin allows removing/disabling the first admin safely
    const addSecondAdminRes = await fetch(`${baseUrl}/api/v1/roles/${adminRole.id}/members`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ userIds: [adminUserId, backupAdmin.userId] }),
    });
    expect(addSecondAdminRes.status).toBe(200);
    const adminMembersAfterAdd = RoleMembersResponseSchema.parse(
      ((await addSecondAdminRes.json()) as { data: unknown }).data,
    );
    expect(adminMembersAfterAdd.members.map((m) => m.userId).sort()).toEqual(
      [adminUserId, backupAdmin.userId].sort(),
    );

    await expect(
      db.runInTransaction((manager) =>
        authz.assertNotRemovingLastActiveAdmin({ disablingUserId: adminUserId }, manager),
      ),
    ).resolves.toBeUndefined();

    // Restore single active admin for remaining checks
    const restoreAdminRes = await fetch(`${baseUrl}/api/v1/roles/${adminRole.id}/members`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ userIds: [adminUserId] }),
    });
    expect(restoreAdminRes.status).toBe(200);

    // 6. Reject invalid & legacy permission codes at validation boundary
    const legacyRoleRes = await fetch(`${baseUrl}/api/v1/roles`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        code: 'legacy_reports',
        name: 'Legacy Reports',
        permissions: ['report.view', 'board.manage', 'menu.manage'],
      }),
    });
    expect(legacyRoleRes.status).toBe(400);
    expect(((await legacyRoleRes.json()) as { errorCode: string }).errorCode).toBe(
      'VALIDATION_ERROR',
    );

    // 7. Custom role CRUD + multi-role union + immediate revocation 403
    const createRoleRes = await fetch(`${baseUrl}/api/v1/roles`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        code: 'role_ops',
        name: 'Role Ops',
        description: 'Manages roles and SQL workbench',
        permissions: ['role.manage', 'sql_workbench.use', 'data_source.use'],
      }),
    });
    expect(createRoleRes.status).toBe(201);
    const createdRole: RoleSummary = RoleSummarySchema.parse(
      ((await createRoleRes.json()) as { data: unknown }).data,
    );
    expect(createdRole.isBuiltin).toBe(false);
    expect(createdRole.permissions).toEqual([
      'role.manage',
      'data_source.use',
      'sql_workbench.use',
    ]);

    // Duplicate role code -> 409 CONFLICT
    const dupRoleRes = await fetch(`${baseUrl}/api/v1/roles`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: 'role_ops', name: 'Duplicate' }),
    });
    expect(dupRoleRes.status).toBe(409);

    // Edit custom role metadata
    const patchCustomRes = await fetch(`${baseUrl}/api/v1/roles/${createdRole.id}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Role Operations Lead', description: 'Updated description' }),
    });
    expect(patchCustomRes.status).toBe(200);
    const patchedRole = RoleSummarySchema.parse(
      ((await patchCustomRes.json()) as { data: unknown }).data,
    );
    expect(patchedRole.name).toBe('Role Operations Lead');
    expect(patchedRole.description).toBe('Updated description');

    // Assign viewer_one to role_ops -> multi-role union (viewer + role_ops)
    const assignViewerRes = await fetch(`${baseUrl}/api/v1/roles/${createdRole.id}/members`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ userIds: [viewer.userId] }),
    });
    expect(assignViewerRes.status).toBe(200);

    // viewer_one now has union of viewer (page.view) + role_ops (role.manage, data_source.use, sql_workbench.use)
    const effectivePerms = await authz.getEffectivePermissions(viewer.userId);
    expect(effectivePerms.sort()).toEqual(
      ['data_source.use', 'page.view', 'role.manage', 'sql_workbench.use'].sort(),
    );

    // Using the EXISTING accessToken (without re-login), viewer_one can immediately call GET /api/v1/roles
    const viewerNowAllowedRes = await fetch(`${baseUrl}/api/v1/roles`, {
      headers: { Authorization: `Bearer ${viewerSession.accessToken}` },
    });
    expect(viewerNowAllowedRes.status).toBe(200);

    // Now revoke role.manage from role_ops
    const revokePermRes = await fetch(`${baseUrl}/api/v1/roles/${createdRole.id}/permissions`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ permissions: ['data_source.use', 'sql_workbench.use'] }),
    });
    expect(revokePermRes.status).toBe(200);

    // Immediate 403 on the SAME still-valid accessToken (zero grace window!)
    const viewerAfterRevokeRes = await fetch(`${baseUrl}/api/v1/roles`, {
      headers: { Authorization: `Bearer ${viewerSession.accessToken}` },
    });
    expect(viewerAfterRevokeRes.status).toBe(403);

    // Verify Operation Audit recorded create/update/members/permissions/denied
    const auditActionsRes = await adminPool.query<{ action: string; outcome: string }>(
      `SELECT action, outcome FROM abi_operation_audit_log ORDER BY occurred_at ASC`,
    );
    const actions = auditActionsRes.rows.map((r) => `${r.action}:${r.outcome}`);
    expect(actions).toContain('role.create:allowed');
    expect(actions).toContain('role.update:allowed');
    expect(actions).toContain('role.members.replace:allowed');
    expect(actions).toContain('role.permissions.replace:allowed');
    expect(actions.filter((a) => a === 'authz.permission_denied:denied').length).toBeGreaterThanOrEqual(2);

    // 8. Navigation Capability Projection (fail-closed per role)
    async function fetchNav(token: string): Promise<NavigationCapabilities> {
      const res = await fetch(`${baseUrl}/api/v1/nav/capabilities`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { data: unknown };
      return NavigationCapabilitiesSchema.parse(body.data);
    }

    const adminNav = await fetchNav(adminToken);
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

    const creatorNav = await fetchNav(creatorSession.accessToken);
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

    // viewer_one currently has viewer + role_ops (data_source.use, sql_workbench.use)
    const multiRoleViewerNav = await fetchNav(viewerSession.accessToken);
    expect(multiRoleViewerNav).toEqual({
      defaultRoute: '/pages',
      nav: {
        chat: false,
        pages: true,
        dataSources: true,
        sqlWorkbench: true,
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

    // Delete custom role -> viewer_one drops back to pure Viewer immediately
    const deleteCustomRes = await fetch(`${baseUrl}/api/v1/roles/${createdRole.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(deleteCustomRes.status).toBe(200);
    expect(((await deleteCustomRes.json()) as { data: { deleted: boolean } }).data.deleted).toBe(
      true,
    );

    const pureViewerNav = await fetchNav(viewerSession.accessToken);
    expect(pureViewerNav).toEqual({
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

    // Verify role.delete audit written
    const deleteAudit = await adminPool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM abi_operation_audit_log WHERE action = 'role.delete' AND resource_id = $1`,
      [createdRole.id],
    );
    expect(Number(deleteAudit.rows[0]?.count)).toBe(1);

    // Ensure creator user variable was used (sanity check)
    expect(creator.userId).toBeTruthy();
  });
});
