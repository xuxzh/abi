import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AssignableRolesResponseSchema,
  AuthTokenResponseSchema,
  CreateInvitationResponseSchema,
  InvitationListResponseSchema,
  InvitationPreviewResponseSchema,
  InvitationSummarySchema,
  ResetUserPasswordResponseSchema,
  UserListResponseSchema,
  UserSummarySchema,
  type AuthTokenResponse,
  type CreateInvitationResponse,
  type InvitationSummary,
  type UserSummary,
} from '@abi/shared';
import { RequestMethod, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import cookieParser from 'cookie-parser';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../../src/app.module.js';
import { CLOCK, type Clock } from '../../src/core/clock/clock.js';
import { APP_CONFIG, type AppConfig } from '../../src/core/config/app-config.js';
import { applyMigrations } from '../../src/core/database/migration-runner.js';
import { requestContextMiddleware } from '../../src/core/http/request-context.middleware.js';
import { PasswordService } from '../../src/identity/password.service.js';
import { RateLimitService } from '../../src/identity/rate-limit.service.js';
import { sha256Hex } from '../../src/identity/token.util.js';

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

const BOOTSTRAP_TOKEN = 'bootstrap-secret-token-for-m1-t7-tests-64-chars-abcdef0123456789';
const ADMIN_ROLE_ID = 'a1b00000-0000-4000-8000-000000000001';
const CREATOR_ROLE_ID = 'a1b00000-0000-4000-8000-000000000002';
const VIEWER_ROLE_ID = 'a1b00000-0000-4000-8000-000000000003';

function extractRefreshCookie(res: Response): string {
  const setCookies =
    typeof res.headers.getSetCookie === 'function'
      ? res.headers.getSetCookie()
      : [res.headers.get('set-cookie') ?? ''];
  const line = setCookies.find((c) => c.startsWith('abi_refresh_token='));
  if (!line) {
    throw new Error('Expected abi_refresh_token Set-Cookie header');
  }
  return line.split(';')[0]!;
}

describe('M1-6 Local user management & one-time invitations (real PG 18)', () => {
  let adminPool: pg.Pool;
  let storageDir: string;
  let app: INestApplication;
  let baseUrl: string;
  let passwords: PasswordService;
  let rateLimits: RateLimitService;

  let currentTime = new Date('2026-12-31T10:00:00.000Z');
  const testClock: Clock = {
    now: () => new Date(currentTime.getTime()),
  };

  function makeConfig(): AppConfig {
    return {
      nodeEnv: 'test',
      port: 0,
      host: '127.0.0.1',
      platformDbUrl: DB_URL,
      platformDbPoolMax: 8,
      jwtSecret: 'm1-t7-integration-jwt-secret-32-chars!!',
      dataSourceSecretKey: Buffer.alloc(32, 9).toString('base64'),
      bootstrapAdminToken: BOOTSTRAP_TOKEN,
      accessTokenTtlSeconds: 900,
      authRateLimitEnabled: true,
      authRateLimitWindowSeconds: 300,
      authRateLimitMaxAttempts: 5,
      storagePath: storageDir,
      sandboxStatus: 'placeholder',
      modelConfigured: false,
    };
  }

  async function resetState(): Promise<void> {
    currentTime = new Date('2026-12-31T10:00:00.000Z');
    rateLimits.clearAll();
    await adminPool.query(
      'UPDATE abi_instance_meta SET bootstrapped_at = NULL, bootstrapped_by_user_id = NULL, bootstrap_token_hash = NULL WHERE id = 1',
    );
    await adminPool.query(
      `UPDATE abi_system_setting
       SET value = '{"minLength":8,"requireCharClasses":0,"forbiddenUsername":true}'::jsonb,
           version = 1
       WHERE key = 'security.passwordPolicy'`,
    );
    await adminPool.query('DELETE FROM abi_resource_grant');
    await adminPool.query('DELETE FROM abi_user_invitation');
    await adminPool.query('DELETE FROM abi_user_session');
    await adminPool.query('DELETE FROM abi_role_member');
    await adminPool.query('DELETE FROM abi_role WHERE is_builtin = false');
    await adminPool.query('DELETE FROM abi_operation_audit_log');
    await adminPool.query('DELETE FROM abi_access_log');
    await adminPool.query('DELETE FROM abi_user');
  }

  async function bootstrapAdmin(
    username = 'admin',
    password = 'RootPass#2026',
  ): Promise<{ accessToken: string; cookie: string; userId: string }> {
    const res = await fetch(`${baseUrl}/api/v1/setup/bootstrap`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        bootstrapToken: BOOTSTRAP_TOKEN,
        username,
        displayName: 'Platform Admin',
        password,
      }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { data: AuthTokenResponse };
    const parsed = AuthTokenResponseSchema.parse(body.data);
    return {
      accessToken: parsed.accessToken,
      cookie: extractRefreshCookie(res),
      userId: parsed.user.id,
    };
  }

  async function loginAs(
    username: string,
    password: string,
  ): Promise<{ status: number; accessToken?: string; cookie?: string; errorCode?: string }> {
    const res = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
    const body = (await res.json()) as {
      data?: AuthTokenResponse;
      errorCode?: string;
    };
    if (!res.ok) {
      return { status: res.status, errorCode: body.errorCode };
    }
    return {
      status: res.status,
      accessToken: body.data!.accessToken,
      cookie: extractRefreshCookie(res),
    };
  }

  beforeAll(async () => {
    storageDir = mkdtempSync(join(tmpdir(), 'abi-m1-t7-'));
    adminPool = new Pool({ connectionString: DB_URL, max: 4 });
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
    rateLimits = app.get(RateLimitService);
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

  it('supports user CRUD, filters, pagination, case-insensitive duplicate 409, weak password refusal, and redacted audit', async () => {
    await resetState();
    const admin = await bootstrapAdmin();

    // Tighten password policy to verify active policy enforcement
    await adminPool.query(
      `UPDATE abi_system_setting
       SET value = '{"minLength":10,"requireCharClasses":3,"forbiddenUsername":true}'::jsonb
       WHERE key = 'security.passwordPolicy'`,
    );

    // Weak password rejected
    const weakRes = await fetch(`${baseUrl}/api/v1/users`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${admin.accessToken}`,
      },
      body: JSON.stringify({
        username: 'alice',
        displayName: 'Alice Wang',
        email: 'alice@example.com',
        password: 'weak',
        roleIds: [CREATOR_ROLE_ID],
      }),
    });
    expect(weakRes.status).toBe(400);
    const weakBody = (await weakRes.json()) as { errorCode: string };
    expect(weakBody.errorCode).toBe('VALIDATION_ERROR');

    // Create valid user
    const createRes = await fetch(`${baseUrl}/api/v1/users`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${admin.accessToken}`,
      },
      body: JSON.stringify({
        username: 'Alice',
        displayName: 'Alice Wang',
        email: 'alice@example.com',
        password: 'StrongPassword!99',
        roleIds: [CREATOR_ROLE_ID],
      }),
    });
    expect(createRes.status).toBe(201);
    const createdBody = (await createRes.json()) as { data: UserSummary };
    const createdUser = UserSummarySchema.parse(createdBody.data);
    expect(createdUser.username).toBe('Alice');
    expect(createdUser.roles.map((r) => r.code)).toEqual(['creator']);

    // Case-insensitive duplicate username returns 409
    const dupRes = await fetch(`${baseUrl}/api/v1/users`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${admin.accessToken}`,
      },
      body: JSON.stringify({
        username: 'alice',
        displayName: 'Duplicate Alice',
        password: 'StrongPassword!99',
        roleIds: [VIEWER_ROLE_ID],
      }),
    });
    expect(dupRes.status).toBe(409);
    const dupBody = (await dupRes.json()) as { errorCode: string };
    expect(dupBody.errorCode).toBe('CONFLICT');

    // Update user details and roles
    const patchRes = await fetch(`${baseUrl}/api/v1/users/${createdUser.id}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${admin.accessToken}`,
      },
      body: JSON.stringify({
        displayName: 'Alice Lin',
        email: 'alice.lin@example.com',
        roleIds: [CREATOR_ROLE_ID, VIEWER_ROLE_ID],
      }),
    });
    expect(patchRes.status).toBe(200);
    const patchedUser = UserSummarySchema.parse(((await patchRes.json()) as { data: unknown }).data);
    expect(patchedUser.displayName).toBe('Alice Lin');
    expect(patchedUser.email).toBe('alice.lin@example.com');
    expect(patchedUser.roles.map((r) => r.code).sort()).toEqual(['creator', 'viewer']);

    // Keyword filter (case-insensitive) + role filter + pagination
    const listRes = await fetch(
      `${baseUrl}/api/v1/users?keyword=lin&roleId=${VIEWER_ROLE_ID}&status=active&page=1&pageSize=10`,
      { headers: { Authorization: `Bearer ${admin.accessToken}` } },
    );
    expect(listRes.status).toBe(200);
    const list = UserListResponseSchema.parse(((await listRes.json()) as { data: unknown }).data);
    expect(list.total).toBe(1);
    expect(list.items[0]!.id).toBe(createdUser.id);

    // Ensure operation audit never stores plaintext password
    const auditRes = await adminPool.query<{ action: string; detail: Record<string, unknown> }>(
      `SELECT action, detail FROM abi_operation_audit_log WHERE action IN ('user.create', 'user.update')`,
    );
    expect(auditRes.rows.length).toBe(2);
    for (const row of auditRes.rows) {
      expect(JSON.stringify(row.detail)).not.toContain('StrongPassword!99');
    }

    // Custom role with ONLY user.manage can call assignable-roles without role.manage
    const customRoleInsert = await adminPool.query<{ id: string }>(
      `INSERT INTO abi_role (code, name, description, is_builtin)
       VALUES ('user_mgr', 'User Manager', 'User manage only', false)
       RETURNING id`,
    );
    const userMgrRoleId = customRoleInsert.rows[0]!.id;
    await adminPool.query(
      `INSERT INTO abi_role_permission (role_id, permission_code) VALUES ($1, 'user.manage')`,
      [userMgrRoleId],
    );
    const userMgrHash = await passwords.hashPassword('ManagerPass!99');
    const mgrInsert = await adminPool.query<{ id: string }>(
      `INSERT INTO abi_user (username, display_name, password_hash, status)
       VALUES ('usermgr', 'User Mgr', $1, 'active') RETURNING id`,
      [userMgrHash],
    );
    await adminPool.query(
      `INSERT INTO abi_role_member (role_id, user_id) VALUES ($1, $2)`,
      [userMgrRoleId, mgrInsert.rows[0]!.id],
    );
    const mgrLogin = await loginAs('usermgr', 'ManagerPass!99');
    expect(mgrLogin.status).toBe(200);

    const optRes = await fetch(`${baseUrl}/api/v1/users/assignable-roles`, {
      headers: { Authorization: `Bearer ${mgrLogin.accessToken}` },
    });
    expect(optRes.status).toBe(200);
    const options = AssignableRolesResponseSchema.parse(
      ((await optRes.json()) as { data: unknown }).data,
    );
    expect(options.items.some((r) => r.code === 'admin')).toBe(true);
  });

  it('atomically revokes all sessions on disable/reset-password, blocks disabled login/refresh, and guards last active admin', async () => {
    await resetState();
    const admin = await bootstrapAdmin();

    // Last active admin cannot be disabled or demoted
    const disableLastAdmin = await fetch(`${baseUrl}/api/v1/users/${admin.userId}/status`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${admin.accessToken}`,
      },
      body: JSON.stringify({ status: 'disabled' }),
    });
    expect(disableLastAdmin.status).toBe(409);

    const demoteLastAdmin = await fetch(`${baseUrl}/api/v1/users/${admin.userId}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${admin.accessToken}`,
      },
      body: JSON.stringify({ roleIds: [VIEWER_ROLE_ID] }),
    });
    expect(demoteLastAdmin.status).toBe(409);

    // Create normal user and open two sessions
    const createRes = await fetch(`${baseUrl}/api/v1/users`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${admin.accessToken}`,
      },
      body: JSON.stringify({
        username: 'bob',
        displayName: 'Bob Chen',
        password: 'ChenPass#2026',
        roleIds: [VIEWER_ROLE_ID],
      }),
    });
    expect(createRes.status).toBe(201);
    const bob = UserSummarySchema.parse(((await createRes.json()) as { data: unknown }).data);

    const bobSession1 = await loginAs('bob', 'ChenPass#2026');
    const bobSession2 = await loginAs('bob', 'ChenPass#2026');
    expect(bobSession1.status).toBe(200);
    expect(bobSession2.status).toBe(200);

    // Disable bob -> both sessions immediately revoked
    const disableRes = await fetch(`${baseUrl}/api/v1/users/${bob.id}/status`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${admin.accessToken}`,
      },
      body: JSON.stringify({ status: 'disabled' }),
    });
    expect(disableRes.status).toBe(200);
    expect(UserSummarySchema.parse(((await disableRes.json()) as { data: unknown }).data).status).toBe(
      'disabled',
    );

    const meAfterDisable1 = await fetch(`${baseUrl}/api/v1/auth/me`, {
      headers: { Authorization: `Bearer ${bobSession1.accessToken}` },
    });
    expect(meAfterDisable1.status).toBe(401);

    const refreshAfterDisable2 = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
      method: 'POST',
      headers: { Cookie: bobSession2.cookie! },
    });
    expect(refreshAfterDisable2.status).toBe(401);

    const loginWhileDisabled = await loginAs('bob', 'ChenPass#2026');
    expect(loginWhileDisabled.status).toBe(401);

    // Re-enable bob -> can login again
    const enableRes = await fetch(`${baseUrl}/api/v1/users/${bob.id}/status`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${admin.accessToken}`,
      },
      body: JSON.stringify({ status: 'active' }),
    });
    expect(enableRes.status).toBe(200);

    const bobSession3 = await loginAs('bob', 'ChenPass#2026');
    expect(bobSession3.status).toBe(200);

    // Weak reset password fails without revoking session
    const weakReset = await fetch(`${baseUrl}/api/v1/users/${bob.id}/reset-password`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${admin.accessToken}`,
      },
      body: JSON.stringify({ newPassword: '123' }),
    });
    expect(weakReset.status).toBe(400);

    const stillActive = await fetch(`${baseUrl}/api/v1/auth/me`, {
      headers: { Authorization: `Bearer ${bobSession3.accessToken}` },
    });
    expect(stillActive.status).toBe(200);

    // Valid reset password atomically revokes active sessions
    const resetRes = await fetch(`${baseUrl}/api/v1/users/${bob.id}/reset-password`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${admin.accessToken}`,
      },
      body: JSON.stringify({ newPassword: 'ChenNewPass#2027' }),
    });
    expect(resetRes.status).toBe(200);
    const resetPayload = ResetUserPasswordResponseSchema.parse(
      ((await resetRes.json()) as { data: unknown }).data,
    );
    expect(resetPayload.revokedSessionCount).toBe(1);

    const meAfterReset = await fetch(`${baseUrl}/api/v1/auth/me`, {
      headers: { Authorization: `Bearer ${bobSession3.accessToken}` },
    });
    expect(meAfterReset.status).toBe(401);

    const refreshAfterReset = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
      method: 'POST',
      headers: { Cookie: bobSession3.cookie! },
    });
    expect(refreshAfterReset.status).toBe(401);

    const oldPwLogin = await loginAs('bob', 'ChenPass#2026');
    expect(oldPwLogin.status).toBe(401);

    const newPwLogin = await loginAs('bob', 'ChenNewPass#2027');
    expect(newPwLogin.status).toBe(200);

    // Check operation audit contains no plaintext password
    const resetAudits = await adminPool.query<{ detail: Record<string, unknown> }>(
      `SELECT detail FROM abi_operation_audit_log WHERE action = 'user.password.reset'`,
    );
    expect(resetAudits.rows.length).toBe(1);
    expect(JSON.stringify(resetAudits.rows[0]!.detail)).not.toContain('ChenNewPass#2027');

    // Check access audit recorded disable & reset events
    const accessAudits = await adminPool.query<{ event_type: string }>(
      `SELECT event_type FROM abi_access_log WHERE user_id = $1 AND event_type IN ('user.status.disable', 'user.password.reset')`,
      [bob.id],
    );
    expect(accessAudits.rows.map((r) => r.event_type).sort()).toEqual([
      'user.password.reset',
      'user.status.disable',
    ]);
  });

  it('handles invitation one-time token return, list redaction, revoke, accept auto-login, concurrent race, expiry via clock & rate limiting', async () => {
    await resetState();
    const admin = await bootstrapAdmin();

    // Create invitation
    const createInviteRes = await fetch(`${baseUrl}/api/v1/invitations`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${admin.accessToken}`,
      },
      body: JSON.stringify({
        roleIds: [CREATOR_ROLE_ID],
        expiresInHours: 2,
        suggestedUsername: 'carol',
        email: 'carol@example.com',
        note: 'Analytics team invite',
      }),
    });
    expect(createInviteRes.status).toBe(201);
    const createdInvite = CreateInvitationResponseSchema.parse(
      ((await createInviteRes.json()) as { data: unknown }).data,
    ) as CreateInvitationResponse;
    expect(createdInvite.inviteUrl).toBe(`/invite/${createdInvite.inviteToken}`);
    expect(createdInvite.invitation.status).toBe('pending');

    // Verify DB stores SHA-256 hash, never plaintext token
    const dbInvite = await adminPool.query<{ token_hash: string }>(
      `SELECT token_hash FROM abi_user_invitation WHERE id = $1`,
      [createdInvite.invitation.id],
    );
    expect(dbInvite.rows[0]!.token_hash.trim()).toBe(sha256Hex(createdInvite.inviteToken));

    // Verify list never leaks token or tokenHash
    const listInvRes = await fetch(`${baseUrl}/api/v1/invitations?status=pending`, {
      headers: { Authorization: `Bearer ${admin.accessToken}` },
    });
    expect(listInvRes.status).toBe(200);
    const listText = await listInvRes.text();
    expect(listText).not.toContain(createdInvite.inviteToken);
    expect(listText).not.toContain(sha256Hex(createdInvite.inviteToken));
    const listData = InvitationListResponseSchema.parse(
      (JSON.parse(listText) as { data: unknown }).data,
    );
    expect(listData.total).toBe(1);

    // Public preview works
    const previewRes = await fetch(
      `${baseUrl}/api/v1/auth/invitations/${createdInvite.inviteToken}`,
    );
    expect(previewRes.status).toBe(200);
    const preview = InvitationPreviewResponseSchema.parse(
      ((await previewRes.json()) as { data: unknown }).data,
    );
    expect(preview.valid).toBe(true);
    expect(preview.suggestedUsername).toBe('carol');
    expect(preview.note).toBe('Analytics team invite');
    expect(preview.roles.map((r) => r.code)).toEqual(['creator']);

    // Weak password on accept does NOT consume invitation
    const weakAccept = await fetch(
      `${baseUrl}/api/v1/auth/invitations/${createdInvite.inviteToken}/accept`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: 'carol',
          displayName: 'Carol Xu',
          password: 'short',
        }),
      },
    );
    expect(weakAccept.status).toBe(400);

    // Duplicate username on accept rolls back & does NOT consume invitation
    const dupAccept = await fetch(
      `${baseUrl}/api/v1/auth/invitations/${createdInvite.inviteToken}/accept`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: 'ADMIN',
          displayName: 'Fake Admin',
          password: 'TeamPass#2026',
        }),
      },
    );
    expect(dupAccept.status).toBe(409);

    // Concurrent race: exactly one accept succeeds, one returns 409 CONFLICT
    const [race1, race2] = await Promise.all([
      fetch(`${baseUrl}/api/v1/auth/invitations/${createdInvite.inviteToken}/accept`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: 'carol',
          displayName: 'Carol Xu',
          password: 'TeamPass#2026',
        }),
      }),
      fetch(`${baseUrl}/api/v1/auth/invitations/${createdInvite.inviteToken}/accept`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: 'carol2',
          displayName: 'Carol Second',
          password: 'TeamPass#2027',
        }),
      }),
    ]);

    const raceStatuses = [race1.status, race2.status].sort((a, b) => a - b);
    expect(raceStatuses).toEqual([201, 409]);

    const winnerRes = race1.status === 201 ? race1 : race2;
    const winnerBody = AuthTokenResponseSchema.parse(
      ((await winnerRes.json()) as { data: unknown }).data,
    );
    const winnerCookie = extractRefreshCookie(winnerRes);
    expect(winnerCookie).toContain('abi_refresh_token=');
    expect(winnerBody.user.roles.map((r) => r.code)).toEqual(['creator']);

    // Auto-login works immediately
    const meRes = await fetch(`${baseUrl}/api/v1/auth/me`, {
      headers: { Authorization: `Bearer ${winnerBody.accessToken}` },
    });
    expect(meRes.status).toBe(200);

    // Reusing used invitation returns 409
    const reuseRes = await fetch(
      `${baseUrl}/api/v1/auth/invitations/${createdInvite.inviteToken}/accept`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: 'carol3',
          displayName: 'Carol Three',
          password: 'TeamPass#2028',
        }),
      },
    );
    expect(reuseRes.status).toBe(409);

    // Revoke workflow
    const inv2Res = await fetch(`${baseUrl}/api/v1/invitations`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${admin.accessToken}`,
      },
      body: JSON.stringify({ roleIds: [VIEWER_ROLE_ID], expiresInHours: 10 }),
    });
    const inv2 = CreateInvitationResponseSchema.parse(
      ((await inv2Res.json()) as { data: unknown }).data,
    );

    const revokeRes = await fetch(`${baseUrl}/api/v1/invitations/${inv2.invitation.id}/revoke`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${admin.accessToken}` },
    });
    expect(revokeRes.status).toBe(200);
    const revokedSummary: InvitationSummary = InvitationSummarySchema.parse(
      ((await revokeRes.json()) as { data: unknown }).data,
    );
    expect(revokedSummary.status).toBe('revoked');

    const revokeAgain = await fetch(`${baseUrl}/api/v1/invitations/${inv2.invitation.id}/revoke`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${admin.accessToken}` },
    });
    expect(revokeAgain.status).toBe(409);

    const acceptRevoked = await fetch(
      `${baseUrl}/api/v1/auth/invitations/${inv2.inviteToken}/accept`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: 'revokeduser',
          displayName: 'Revoked User',
          password: 'SecurePass#2026',
        }),
      },
    );
    expect(acceptRevoked.status).toBe(409);

    // Expiry workflow via injectable CLOCK
    const inv3Res = await fetch(`${baseUrl}/api/v1/invitations`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${admin.accessToken}`,
      },
      body: JSON.stringify({ roleIds: [VIEWER_ROLE_ID], expiresInHours: 1 }),
    });
    const inv3 = CreateInvitationResponseSchema.parse(
      ((await inv3Res.json()) as { data: unknown }).data,
    );

    // Advance clock past expiry
    currentTime = new Date(currentTime.getTime() + 61 * 60_000);

    const expiredPreview = await fetch(`${baseUrl}/api/v1/auth/invitations/${inv3.inviteToken}`);
    expect(expiredPreview.status).toBe(200);
    const expiredPreviewBody = InvitationPreviewResponseSchema.parse(
      ((await expiredPreview.json()) as { data: unknown }).data,
    );
    expect(expiredPreviewBody.valid).toBe(false);
    expect(expiredPreviewBody.status).toBe('expired');
    expect(expiredPreviewBody.note).toBeNull();

    const expiredAccept = await fetch(
      `${baseUrl}/api/v1/auth/invitations/${inv3.inviteToken}/accept`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: 'lateuser',
          displayName: 'Late User',
          password: 'SecurePass#2026',
        }),
      },
    );
    expect(expiredAccept.status).toBe(409);

    // Verify operation audit never leaks invite tokens
    const invAudits = await adminPool.query<{ detail: Record<string, unknown> }>(
      `SELECT detail FROM abi_operation_audit_log WHERE resource_kind = 'invitation'`,
    );
    for (const row of invAudits.rows) {
      const serialized = JSON.stringify(row.detail);
      expect(serialized).not.toContain(createdInvite.inviteToken);
      expect(serialized).not.toContain(inv2.inviteToken);
      expect(serialized).not.toContain(inv3.inviteToken);
    }

    // Rate limit protection on accept endpoint (maxAttempts = 5)
    rateLimits.clearAll();
    let gotRateLimited = false;
    for (let i = 0; i < 7; i++) {
      const rlRes = await fetch(
        `${baseUrl}/api/v1/auth/invitations/nonexistent-token-attempt-${i}/accept`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            username: `probe${i}`,
            displayName: 'Probe',
            password: 'SecurePass#2026',
          }),
        },
      );
      if (rlRes.status === 429) {
        gotRateLimited = true;
        break;
      }
    }
    expect(gotRateLimited).toBe(true);
  });

  it('denies unauthorized callers with 403 and writes denied Operation Audit', async () => {
    await resetState();
    const admin = await bootstrapAdmin();

    const createViewerRes = await fetch(`${baseUrl}/api/v1/users`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${admin.accessToken}`,
      },
      body: JSON.stringify({
        username: 'viewer1',
        displayName: 'Viewer One',
        password: 'ReadPass#2026',
        roleIds: [VIEWER_ROLE_ID],
      }),
    });
    expect(createViewerRes.status).toBe(201);

    const viewer = await loginAs('viewer1', 'ReadPass#2026');
    expect(viewer.status).toBe(200);

    const attempts = [
      fetch(`${baseUrl}/api/v1/users`, {
        headers: { Authorization: `Bearer ${viewer.accessToken}` },
      }),
      fetch(`${baseUrl}/api/v1/users`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${viewer.accessToken}`,
        },
        body: JSON.stringify({
          username: 'hack',
          displayName: 'Hack',
          password: 'SecurePass#2026',
          roleIds: [ADMIN_ROLE_ID],
        }),
      }),
      fetch(`${baseUrl}/api/v1/invitations`, {
        headers: { Authorization: `Bearer ${viewer.accessToken}` },
      }),
      fetch(`${baseUrl}/api/v1/invitations`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${viewer.accessToken}`,
        },
        body: JSON.stringify({ roleIds: [ADMIN_ROLE_ID] }),
      }),
    ];

    const responses = await Promise.all(attempts);
    for (const res of responses) {
      expect(res.status).toBe(403);
    }

    const deniedAudits = await adminPool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count
       FROM abi_operation_audit_log
       WHERE outcome = 'denied' AND actor_username = 'viewer1'`,
    );
    expect(Number(deniedAudits.rows[0]!.count)).toBe(4);
  });
});
