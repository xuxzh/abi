import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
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

const BOOTSTRAP_TOKEN = 'bootstrap-secret-token-for-m1-t4-tests-64-chars-0123456789abcdef';

function extractCookiePair(response: Response, cookieName: string): string | null {
  const setCookies = response.headers.getSetCookie?.() ?? [];
  for (const header of setCookies) {
    const firstPart = header.split(';')[0]?.trim();
    if (firstPart?.startsWith(`${cookieName}=`)) {
      return firstPart;
    }
  }
  return null;
}

function getSetCookieHeaders(response: Response): string[] {
  return response.headers.getSetCookie?.() ?? [];
}

interface AuthSessionPayload {
  accessToken: string;
  expiresIn: number;
  sessionId: string;
  user: {
    id: string;
    username: string;
    displayName: string;
    email: string | null;
    status: string;
    locale: 'zh-CN' | 'en' | null;
  };
}

describe('M1-3 Profile, password change & self-service session management (real PG 18)', () => {
  let adminPool: pg.Pool;
  let storageDir: string;
  let currentNowMs = Date.parse('2026-12-31T10:00:00.000Z');
  const testClock: Clock = {
    now: () => new Date(currentNowMs),
  };

  function makeConfig(overrides: Partial<AppConfig> = {}): AppConfig {
    return {
      nodeEnv: 'test',
      port: 0,
      host: '127.0.0.1',
      platformDbUrl: DB_URL,
      platformDbPoolMax: 6,
      jwtSecret: 'm1-t4-integration-jwt-secret-32-chars!!',
      dataSourceSecretKey: Buffer.alloc(32, 7).toString('base64'),
      bootstrapAdminToken: BOOTSTRAP_TOKEN,
      accessTokenTtlSeconds: 900,
      authRateLimitEnabled: false,
      authRateLimitWindowSeconds: 300,
      authRateLimitMaxAttempts: 10,
      storagePath: storageDir,
      sandboxStatus: 'placeholder',
      modelConfigured: false,
      ...overrides,
    };
  }

  async function startApp(configOverrides: Partial<AppConfig> = {}): Promise<{
    app: INestApplication;
    baseUrl: string;
  }> {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(APP_CONFIG)
      .useValue(makeConfig(configOverrides))
      .overrideProvider(CLOCK)
      .useValue(testClock)
      .compile();

    const app = moduleRef.createNestApplication();
    app.use(cookieParser());
    app.use(requestContextMiddleware);
    app.setGlobalPrefix('api/v1', {
      exclude: [{ path: 'health', method: RequestMethod.GET }],
    });
    await app.listen(0, '127.0.0.1');
    const baseUrl = await app.getUrl();
    return { app, baseUrl };
  }

  async function resetInstanceState(): Promise<void> {
    await adminPool.query(
      'UPDATE abi_instance_meta SET bootstrapped_at = NULL, bootstrapped_by_user_id = NULL, bootstrap_token_hash = NULL WHERE id = 1',
    );
    await adminPool.query('DELETE FROM abi_user_session');
    await adminPool.query('DELETE FROM abi_role_member');
    await adminPool.query('DELETE FROM abi_operation_audit_log');
    await adminPool.query('DELETE FROM abi_access_log');
    await adminPool.query('DELETE FROM abi_user');
    await adminPool.query(
      `UPDATE abi_system_setting
       SET value = '{"minLength":8,"requireCharClasses":0,"forbiddenUsername":true}'::jsonb
       WHERE key = 'security.passwordPolicy'`,
    );
  }

  async function bootstrapAdmin(
    baseUrl: string,
    password = 'InitialPassword!1',
  ): Promise<{ payload: AuthSessionPayload; cookie: string }> {
    const res = await fetch(`${baseUrl}/api/v1/setup/bootstrap`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'BootstrapBrowser/1.0',
      },
      body: JSON.stringify({
        bootstrapToken: BOOTSTRAP_TOKEN,
        username: 'alice',
        displayName: 'Alice Initial',
        password,
      }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { data: AuthSessionPayload };
    const cookie = extractCookiePair(res, 'abi_refresh_token');
    expect(cookie).toBeTruthy();
    return { payload: body.data, cookie: cookie! };
  }

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: DB_URL, max: 6 });
    storageDir = mkdtempSync(join(tmpdir(), 'abi-m1-t4-'));
    await applyMigrations(adminPool, MIGRATIONS_DIR);
  });

  beforeEach(async () => {
    currentNowMs = Date.parse('2026-12-31T10:00:00.000Z');
    await resetInstanceState();
  });

  afterAll(async () => {
    await resetInstanceState();
    await adminPool.end();
    rmSync(storageDir, { recursive: true, force: true });
  });

  it('updates displayName & locale via PATCH /api/v1/auth/me and prioritizes user.locale over Accept-Language on API errors', async () => {
    const { app, baseUrl } = await startApp();
    try {
      const { payload } = await bootstrapAdmin(baseUrl);

      // Update displayName and set user.locale = 'en'
      const patchEnRes = await fetch(`${baseUrl}/api/v1/auth/me`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${payload.accessToken}`,
          'Accept-Language': 'zh-CN',
        },
        body: JSON.stringify({
          displayName: 'Alice Updated',
          locale: 'en',
        }),
      });
      expect(patchEnRes.status).toBe(200);
      const patchEnBody = (await patchEnRes.json()) as {
        data: { user: AuthSessionPayload['user']; sessionId: string };
      };
      expect(patchEnBody.data.user.displayName).toBe('Alice Updated');
      expect(patchEnBody.data.user.locale).toBe('en');
      expect(patchEnBody.data.sessionId).toBe(payload.sessionId);

      // GET /api/v1/auth/me persists the updated values
      const meRes = await fetch(`${baseUrl}/api/v1/auth/me`, {
        headers: { Authorization: `Bearer ${payload.accessToken}` },
      });
      expect(meRes.status).toBe(200);
      const meBody = (await meRes.json()) as { data: { user: AuthSessionPayload['user'] } };
      expect(meBody.data.user.displayName).toBe('Alice Updated');
      expect(meBody.data.user.locale).toBe('en');

      // API error MUST honor user.locale ('en') even when Accept-Language requests 'zh-CN'
      const errEnRes = await fetch(`${baseUrl}/api/v1/auth/me`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${payload.accessToken}`,
          'Accept-Language': 'zh-CN',
        },
        body: JSON.stringify({}),
      });
      expect(errEnRes.status).toBe(400);
      const errEnBody = (await errEnRes.json()) as { errorCode: string; message: string };
      expect(errEnBody.errorCode).toBe('VALIDATION_ERROR');
      expect(errEnBody.message).toBe('Validation failed');

      // Reset user.locale to null -> errors fall back to Accept-Language ('zh-CN')
      const patchNullRes = await fetch(`${baseUrl}/api/v1/auth/me`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${payload.accessToken}`,
          'Accept-Language': 'en',
        },
        body: JSON.stringify({ locale: null }),
      });
      expect(patchNullRes.status).toBe(200);
      const patchNullBody = (await patchNullRes.json()) as {
        data: { user: AuthSessionPayload['user'] };
      };
      expect(patchNullBody.data.user.locale).toBeNull();

      const errZhRes = await fetch(`${baseUrl}/api/v1/auth/me`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${payload.accessToken}`,
          'Accept-Language': 'zh-CN',
        },
        body: JSON.stringify({}),
      });
      expect(errZhRes.status).toBe(400);
      const errZhBody = (await errZhRes.json()) as { errorCode: string; message: string };
      expect(errZhBody.errorCode).toBe('VALIDATION_ERROR');
      expect(errZhBody.message).toBe('请求参数校验失败');

      // Verify Operation Audit recorded profile updates
      const auditRows = await adminPool.query<{ action: string; outcome: string }>(
        `SELECT action, outcome FROM abi_operation_audit_log
         WHERE action = 'auth.profile.update'
         ORDER BY occurred_at ASC`,
      );
      expect(auditRows.rows).toHaveLength(2);
      expect(auditRows.rows.every((r) => r.outcome === 'allowed')).toBe(true);
    } finally {
      await app.close();
    }
  });

  it('enforces current password and active passwordPolicy, atomically revokes other sessions, rotates current refresh token, and writes sanitized Operation Audit', async () => {
    const { app, baseUrl } = await startApp();
    const oldPassword = 'InitialPassword!1';
    const newPassword = 'RotatedStrong#2027';

    try {
      // Device 1 (bootstrap)
      const device1 = await bootstrapAdmin(baseUrl, oldPassword);

      // Set user.locale = 'en' so password errors must be localized in English even with Accept-Language: zh-CN
      const setLocaleRes = await fetch(`${baseUrl}/api/v1/auth/me`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${device1.payload.accessToken}`,
        },
        body: JSON.stringify({ locale: 'en' }),
      });
      expect(setLocaleRes.status).toBe(200);

      // Tighten active password policy in DB
      await adminPool.query(
        `UPDATE abi_system_setting
         SET value = '{"minLength":10,"requireCharClasses":3,"forbiddenUsername":true}'::jsonb
         WHERE key = 'security.passwordPolicy'`,
      );

      // Device 2 logs in independently
      const login2Res = await fetch(`${baseUrl}/api/v1/auth/login`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'SecondDevice/2.0',
        },
        body: JSON.stringify({ username: 'alice', password: oldPassword }),
      });
      expect(login2Res.status).toBe(200);
      const device2Payload = ((await login2Res.json()) as { data: AuthSessionPayload }).data;
      const device2Cookie = extractCookiePair(login2Res, 'abi_refresh_token')!;
      expect(device2Cookie).toBeTruthy();

      // 1. Wrong current password -> 400 VALIDATION_ERROR in English (honoring user.locale over Accept-Language: zh-CN)
      const wrongCurrentRes = await fetch(`${baseUrl}/api/v1/auth/password`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${device1.payload.accessToken}`,
          'Accept-Language': 'zh-CN',
        },
        body: JSON.stringify({
          currentPassword: 'WrongCurrentPassword!9',
          newPassword,
        }),
      });
      expect(wrongCurrentRes.status).toBe(400);
      const wrongCurrentText = await wrongCurrentRes.text();
      expect(wrongCurrentText).not.toContain('WrongCurrentPassword!9');
      expect(wrongCurrentText).not.toContain(newPassword);
      const wrongCurrentBody = JSON.parse(wrongCurrentText) as {
        errorCode: string;
        messageKey: string;
        message: string;
        errors: Array<{ field: string; code: string; message: string }>;
      };
      expect(wrongCurrentBody.errorCode).toBe('VALIDATION_ERROR');
      expect(wrongCurrentBody.messageKey).toBe('auth.invalidCurrentPassword');
      expect(wrongCurrentBody.message).toBe('Current password is incorrect');
      expect(wrongCurrentBody.errors).toEqual([
        {
          field: 'currentPassword',
          code: 'INVALID_CURRENT_PASSWORD',
          message: 'Current password is incorrect',
        },
      ]);

      // 2. Violates active passwordPolicy (too short, insufficient classes, contains username)
      const weakRes = await fetch(`${baseUrl}/api/v1/auth/password`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${device1.payload.accessToken}`,
          'Accept-Language': 'zh-CN',
        },
        body: JSON.stringify({
          currentPassword: oldPassword,
          newPassword: 'alice12',
        }),
      });
      expect(weakRes.status).toBe(400);
      const weakBody = (await weakRes.json()) as {
        errorCode: string;
        messageKey: string;
        message: string;
        errors: Array<{ field: string; code: string; message: string }>;
      };
      expect(weakBody.errorCode).toBe('VALIDATION_ERROR');
      expect(weakBody.messageKey).toBe('auth.passwordPolicyViolation');
      expect(weakBody.message).toBe('Password does not meet the current security policy');
      expect(weakBody.errors.map((e) => `${e.field}:${e.code}`)).toEqual([
        'newPassword:TOO_SHORT',
        'newPassword:CHAR_CLASSES',
        'newPassword:CONTAINS_USERNAME',
      ]);
      expect(weakBody.errors[0]?.message).toContain('10');

      // 3. Valid password change
      const changeRes = await fetch(`${baseUrl}/api/v1/auth/password`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${device1.payload.accessToken}`,
          'User-Agent': 'BootstrapBrowser/1.0',
        },
        body: JSON.stringify({
          currentPassword: oldPassword,
          newPassword,
        }),
      });
      expect(changeRes.status).toBe(200);
      const setCookieStr = getSetCookieHeaders(changeRes).join('; ');
      expect(setCookieStr).toContain('abi_refresh_token=');
      expect(setCookieStr).toContain('HttpOnly');
      expect(setCookieStr).toContain('SameSite=Lax');
      expect(setCookieStr).toContain('Path=/api/v1/auth');

      const rotatedCookie = extractCookiePair(changeRes, 'abi_refresh_token')!;
      expect(rotatedCookie).toBeTruthy();
      expect(rotatedCookie).not.toBe(device1.cookie);

      const changeText = await changeRes.text();
      expect(changeText).not.toContain(oldPassword);
      expect(changeText).not.toContain(newPassword);
      const changed = (JSON.parse(changeText) as { data: AuthSessionPayload }).data;
      expect(changed.accessToken).toBeTruthy();
      expect(changed.sessionId).not.toBe(device1.payload.sessionId);
      expect(changed.user.username).toBe('alice');

      // Device 2 access token & refresh cookie are immediately revoked
      const d2Me = await fetch(`${baseUrl}/api/v1/auth/me`, {
        headers: { Authorization: `Bearer ${device2Payload.accessToken}` },
      });
      expect(d2Me.status).toBe(401);

      const d2Refresh = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
        method: 'POST',
        headers: { Cookie: device2Cookie },
      });
      expect(d2Refresh.status).toBe(401);

      // Device 1 rotated access token works and rotated refresh cookie works
      const d1NewMe = await fetch(`${baseUrl}/api/v1/auth/me`, {
        headers: { Authorization: `Bearer ${changed.accessToken}` },
      });
      expect(d1NewMe.status).toBe(200);

      const d1NewRefresh = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
        method: 'POST',
        headers: { Cookie: rotatedCookie },
      });
      expect(d1NewRefresh.status).toBe(200);
      const d1AfterRefreshCookie = extractCookiePair(d1NewRefresh, 'abi_refresh_token')!;

      // Replaying Device 1's pre-password-change refresh cookie triggers rotation reuse detection
      const replayPreChangeRes = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
        method: 'POST',
        headers: { Cookie: device1.cookie },
      });
      expect(replayPreChangeRes.status).toBe(401);
      const replayBody = (await replayPreChangeRes.json()) as { messageKey: string };
      expect(replayBody.messageKey).toBe('auth.refreshTokenReused');

      // Whole token family is now revoked
      const d1AfterReplayRes = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
        method: 'POST',
        headers: { Cookie: d1AfterRefreshCookie },
      });
      expect(d1AfterReplayRes.status).toBe(401);

      // Old password fails login, new password succeeds
      const loginOldRes = await fetch(`${baseUrl}/api/v1/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'alice', password: oldPassword }),
      });
      expect(loginOldRes.status).toBe(401);

      const loginNewRes = await fetch(`${baseUrl}/api/v1/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'alice', password: newPassword }),
      });
      expect(loginNewRes.status).toBe(200);

      // Sanitized Operation Audit recorded with zero plaintext passwords
      const opRows = await adminPool.query<{
        action: string;
        outcome: string;
        detail: Record<string, unknown> | null;
      }>(
        `SELECT action, outcome, detail
         FROM abi_operation_audit_log
         WHERE action = 'auth.password.change'`,
      );
      expect(opRows.rows).toHaveLength(1);
      expect(opRows.rows[0]?.outcome).toBe('allowed');
      expect(opRows.rows[0]?.detail?.revokedOtherSessionsCount).toBe(1);
      const serializedAudit = JSON.stringify(opRows.rows[0]);
      expect(serializedAudit).not.toContain(oldPassword);
      expect(serializedAudit).not.toContain(newPassword);
    } finally {
      await app.close();
    }
  });

  it('lists multi-device sessions, revokes single devices immediately with Access Audit, clears cookie on self-revoke, and refuses cross-user revocation', async () => {
    const { app, baseUrl } = await startApp();
    const alicePassword = 'StrongSecret!1';
    const bobPassword = 'OtherSecret!2';

    try {
      const device1 = await bootstrapAdmin(baseUrl, alicePassword);

      // Advance clock 1 minute and login on Device 2
      currentNowMs += 60_000;
      const login2Res = await fetch(`${baseUrl}/api/v1/auth/login`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'MobileSafari/18.0',
        },
        body: JSON.stringify({ username: 'alice', password: alicePassword }),
      });
      expect(login2Res.status).toBe(200);
      const device2Payload = ((await login2Res.json()) as { data: AuthSessionPayload }).data;
      const device2Cookie = extractCookiePair(login2Res, 'abi_refresh_token')!;

      // Create second user (bob) in PG copying alice's password hash structure via scrypt from PasswordService
      const { PasswordService } = await import('../../src/identity/password.service.js');
      const passwordService = app.get(PasswordService);
      const bobHash = await passwordService.hashPassword(bobPassword);
      const bobInsert = await adminPool.query<{ id: string }>(
        `INSERT INTO abi_user (username, display_name, password_hash, status)
         VALUES ('bob', 'Bob Viewer', $1, 'active')
         RETURNING id`,
        [bobHash],
      );
      const bobId = bobInsert.rows[0]!.id;
      await adminPool.query(
        `INSERT INTO abi_role_member (role_id, user_id)
         SELECT id, $1 FROM abi_role WHERE code = 'viewer'`,
        [bobId],
      );

      const bobLoginRes = await fetch(`${baseUrl}/api/v1/auth/login`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'BobChrome/130.0',
        },
        body: JSON.stringify({ username: 'bob', password: bobPassword }),
      });
      expect(bobLoginRes.status).toBe(200);
      const bobPayload = ((await bobLoginRes.json()) as { data: AuthSessionPayload }).data;

      // 1. Alice lists her active sessions (sees Device 1 + Device 2, never Bob)
      const listRes = await fetch(`${baseUrl}/api/v1/auth/sessions`, {
        headers: { Authorization: `Bearer ${device1.payload.accessToken}` },
      });
      expect(listRes.status).toBe(200);
      const listBody = (await listRes.json()) as {
        data: {
          sessions: Array<{
            id: string;
            isCurrent: boolean;
            ipAddress: string | null;
            userAgent: string | null;
            createdAt: string;
            lastUsedAt: string;
            expiresAt: string;
          }>;
        };
      };
      expect(listBody.data.sessions).toHaveLength(2);
      const currentEntry = listBody.data.sessions.find((s) => s.id === device1.payload.sessionId);
      const otherEntry = listBody.data.sessions.find((s) => s.id === device2Payload.sessionId);
      expect(currentEntry?.isCurrent).toBe(true);
      expect(currentEntry?.userAgent).toBe('BootstrapBrowser/1.0');
      expect(otherEntry?.isCurrent).toBe(false);
      expect(otherEntry?.userAgent).toBe('MobileSafari/18.0');
      expect(listBody.data.sessions.some((s) => s.id === bobPayload.sessionId)).toBe(false);

      // 2. Malformed session UUID returns 400 VALIDATION_ERROR
      const badIdRes = await fetch(`${baseUrl}/api/v1/auth/sessions/not-a-uuid`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${device1.payload.accessToken}` },
      });
      expect(badIdRes.status).toBe(400);

      // 3. Cross-user revocation refusal: Bob tries to revoke Alice's Device 1 session
      const crossRevokeRes = await fetch(
        `${baseUrl}/api/v1/auth/sessions/${device1.payload.sessionId}`,
        {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${bobPayload.accessToken}` },
        },
      );
      expect(crossRevokeRes.status).toBe(404);
      const crossBody = (await crossRevokeRes.json()) as { errorCode: string; messageKey: string };
      expect(crossBody.errorCode).toBe('NOT_FOUND');
      expect(crossBody.messageKey).toBe('auth.sessionNotFound');

      // Alice's Device 1 session is still valid
      const aliceStillOk = await fetch(`${baseUrl}/api/v1/auth/me`, {
        headers: { Authorization: `Bearer ${device1.payload.accessToken}` },
      });
      expect(aliceStillOk.status).toBe(200);

      // 4. Alice revokes Device 2 session
      const revokeOtherRes = await fetch(
        `${baseUrl}/api/v1/auth/sessions/${device2Payload.sessionId}`,
        {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${device1.payload.accessToken}` },
        },
      );
      expect(revokeOtherRes.status).toBe(200);
      const revokeOtherBody = (await revokeOtherRes.json()) as {
        data: { revoked: boolean; sessionId: string; isCurrent: boolean };
      };
      expect(revokeOtherBody.data).toEqual({
        revoked: true,
        sessionId: device2Payload.sessionId,
        isCurrent: false,
      });
      // Must NOT clear current session's refresh cookie when revoking another session
      expect(getSetCookieHeaders(revokeOtherRes).join('; ')).not.toContain('abi_refresh_token=');

      // Device 2 access and refresh are immediately rejected
      const d2AccessAfter = await fetch(`${baseUrl}/api/v1/auth/me`, {
        headers: { Authorization: `Bearer ${device2Payload.accessToken}` },
      });
      expect(d2AccessAfter.status).toBe(401);

      const d2RefreshAfter = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
        method: 'POST',
        headers: { Cookie: device2Cookie },
      });
      expect(d2RefreshAfter.status).toBe(401);

      // Re-listing Alice's sessions shows only Device 1
      const listAfterRes = await fetch(`${baseUrl}/api/v1/auth/sessions`, {
        headers: { Authorization: `Bearer ${device1.payload.accessToken}` },
      });
      expect(listAfterRes.status).toBe(200);
      const listAfterBody = (await listAfterRes.json()) as {
        data: { sessions: Array<{ id: string }> };
      };
      expect(listAfterBody.data.sessions.map((s) => s.id)).toEqual([device1.payload.sessionId]);

      // 5. Alice revokes her own current session -> clears refresh cookie & immediately invalidates
      const revokeSelfRes = await fetch(
        `${baseUrl}/api/v1/auth/sessions/${device1.payload.sessionId}`,
        {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${device1.payload.accessToken}` },
        },
      );
      expect(revokeSelfRes.status).toBe(200);
      const revokeSelfBody = (await revokeSelfRes.json()) as {
        data: { revoked: boolean; sessionId: string; isCurrent: boolean };
      };
      expect(revokeSelfBody.data).toEqual({
        revoked: true,
        sessionId: device1.payload.sessionId,
        isCurrent: true,
      });
      expect(getSetCookieHeaders(revokeSelfRes).join('; ')).toContain('abi_refresh_token=;');

      const d1AccessAfter = await fetch(`${baseUrl}/api/v1/auth/me`, {
        headers: { Authorization: `Bearer ${device1.payload.accessToken}` },
      });
      expect(d1AccessAfter.status).toBe(401);

      const d1RefreshAfter = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
        method: 'POST',
        headers: { Cookie: device1.cookie },
      });
      expect(d1RefreshAfter.status).toBe(401);

      // 6. Access Audit captured allowed revocations and cross-user denied revocation
      const accessAuditRows = await adminPool.query<{
        event_type: string;
        outcome: string;
        reason_code: string | null;
        session_id: string | null;
      }>(
        `SELECT event_type, outcome, reason_code, session_id
         FROM abi_access_log
         WHERE event_type = 'auth.session.revoke'
         ORDER BY occurred_at ASC`,
      );
      expect(accessAuditRows.rows).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            event_type: 'auth.session.revoke',
            outcome: 'denied',
            reason_code: 'SESSION_NOT_OWNED',
            session_id: device1.payload.sessionId,
          }),
          expect.objectContaining({
            event_type: 'auth.session.revoke',
            outcome: 'allowed',
            reason_code: 'SELF_OTHER_SESSION',
            session_id: device2Payload.sessionId,
          }),
          expect.objectContaining({
            event_type: 'auth.session.revoke',
            outcome: 'allowed',
            reason_code: 'SELF_CURRENT_SESSION',
            session_id: device1.payload.sessionId,
          }),
        ]),
      );
    } finally {
      await app.close();
    }
  });
});
