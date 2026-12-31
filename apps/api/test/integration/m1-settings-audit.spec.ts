import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AccessAuditListResponseSchema,
  AuditRetentionPurgeResponseSchema,
  OperationAuditListResponseSchema,
  PublicSystemInfoSchema,
  SYSTEM_SETTING_KEYS,
  SystemSettingsResponseSchema,
  type SystemSettingItem,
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
import { AuditRetentionService } from '../../src/system/audit/audit-retention.service.js';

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

const BOOTSTRAP_TOKEN = 'bootstrap-secret-token-for-m1-t8-tests-64-chars-abcdef0123456789';

describe('M1-7 System settings (optimistic lock), audit query & retention purge (real PG 18)', () => {
  let adminPool: pg.Pool;
  let storageDir: string;
  let app: INestApplication;
  let baseUrl: string;
  let passwords: PasswordService;
  let retentionService: AuditRetentionService;
  let currentNow = new Date('2026-12-31T10:00:00.000Z');

  const testClock: Clock = {
    now: () => new Date(currentNow.getTime()),
  };

  function makeConfig(): AppConfig {
    return {
      nodeEnv: 'test',
      port: 0,
      host: '127.0.0.1',
      platformDbUrl: DB_URL,
      platformDbPoolMax: 6,
      jwtSecret: 'm1-t8-integration-jwt-secret-32-chars!!',
      dataSourceSecretKey: Buffer.alloc(32, 9).toString('base64'),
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
    currentNow = new Date('2026-12-31T10:00:00.000Z');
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
    await adminPool.query(
      `INSERT INTO abi_system_setting (key, value, version, updated_by, updated_at)
       VALUES
         ('instance.name', '"ABI"'::jsonb, 1, NULL, now()),
         ('instance.defaultLocale', '"zh-CN"'::jsonb, 1, NULL, now()),
         ('security.passwordPolicy', '{"minLength":8,"requireCharClasses":0,"forbiddenUsername":true}'::jsonb, 1, NULL, now()),
         ('security.sessionTtlHours', '168'::jsonb, 1, NULL, now()),
         ('audit.retentionDays', '90'::jsonb, 1, NULL, now())
       ON CONFLICT (key) DO UPDATE SET
         value = EXCLUDED.value,
         version = 1,
         updated_by = NULL,
         updated_at = now()`,
    );
  }

  async function createCustomRoleWithPermissions(
    code: string,
    name: string,
    permissions: string[],
  ): Promise<string> {
    const res = await adminPool.query<{ id: string }>(
      `INSERT INTO abi_role (code, name, description, is_builtin)
       VALUES ($1, $2, '', false)
       RETURNING id`,
      [code, name],
    );
    const roleId = res.rows[0]!.id;
    for (const perm of permissions) {
      await adminPool.query(
        'INSERT INTO abi_role_permission (role_id, permission_code) VALUES ($1, $2)',
        [roleId, perm],
      );
    }
    return roleId;
  }

  async function createUserWithRoles(params: {
    username: string;
    displayName: string;
    password: string;
    roleCodes: string[];
  }): Promise<{ userId: string }> {
    const hash = await passwords.hashPassword(params.password);
    const insertRes = await adminPool.query<{ id: string }>(
      `INSERT INTO abi_user (username, display_name, password_hash, status)
       VALUES ($1, $2, $3, 'active')
       RETURNING id`,
      [params.username, params.displayName, hash],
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
    sessionId: string;
  }> {
    const res = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      data: { accessToken: string; user: { id: string } };
    };
    const sessionsRes = await adminPool.query<{ id: string }>(
      'SELECT id FROM abi_user_session WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1',
      [body.data.user.id],
    );
    return {
      accessToken: body.data.accessToken,
      userId: body.data.user.id,
      sessionId: sessionsRes.rows[0]!.id,
    };
  }

  function findSetting(items: SystemSettingItem[], key: SystemSettingItem['key']) {
    const found = items.find((item) => item.key === key);
    if (!found) {
      throw new Error(`Setting ${key} missing`);
    }
    return found;
  }

  beforeAll(async () => {
    storageDir = mkdtempSync(resolve(tmpdir(), 'abi-m1-t8-'));
    adminPool = new Pool({ connectionString: DB_URL, max: 4 });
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
    await app.init();
    await app.listen(0, '127.0.0.1');

    const address = app.getHttpServer().address() as { port: number };
    baseUrl = `http://127.0.0.1:${address.port}`;
    passwords = app.get(PasswordService);
    retentionService = app.get(AuditRetentionService);
  });

  afterAll(async () => {
    try {
      await resetState();
    } finally {
      await app?.close();
      await adminPool?.end();
      if (storageDir) {
        rmSync(storageDir, { recursive: true, force: true });
      }
    }
  });

  it('enforces read/write permissions on system settings and serves public branding info', async () => {
    await resetState();
    await createCustomRoleWithPermissions('settings_reader', 'Settings Reader', [
      'system.settings.read',
    ]);
    await createUserWithRoles({
      username: 'reader',
      displayName: 'Reader',
      password: 'Password123!',
      roleCodes: ['settings_reader'],
    });
    await createUserWithRoles({
      username: 'viewer',
      displayName: 'Viewer',
      password: 'Password123!',
      roleCodes: ['viewer'],
    });

    // Public info is accessible without auth
    const publicRes = await fetch(`${baseUrl}/api/v1/system/public`);
    expect(publicRes.status).toBe(200);
    const publicBody = (await publicRes.json()) as { data: unknown };
    expect(PublicSystemInfoSchema.parse(publicBody.data)).toEqual({
      instanceName: 'ABI',
      defaultLocale: 'zh-CN',
      passwordPolicy: {
        minLength: 8,
        requireCharClasses: 0,
        forbiddenUsername: true,
      },
    });

    // Read-only user can GET all 5 settings
    const reader = await loginAs('reader', 'Password123!');
    const getRes = await fetch(`${baseUrl}/api/v1/system/settings`, {
      headers: { authorization: `Bearer ${reader.accessToken}` },
    });
    expect(getRes.status).toBe(200);
    const getBody = (await getRes.json()) as { data: unknown };
    const parsedSettings = SystemSettingsResponseSchema.parse(getBody.data);
    expect(parsedSettings.items.map((item) => item.key)).toEqual([...SYSTEM_SETTING_KEYS]);

    // Read-only user gets 403 on PUT and a denied Operation Audit is recorded
    const putRes = await fetch(`${baseUrl}/api/v1/system/settings`, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${reader.accessToken}`,
        'content-type': 'application/json',
        'x-trace-id': 'trace-reader-put-403',
      },
      body: JSON.stringify({
        items: [{ key: 'instance.name', value: 'Hacked ABI', version: 1 }],
      }),
    });
    expect(putRes.status).toBe(403);

    const deniedAudit = await adminPool.query<{
      actor_username: string;
      outcome: string;
      trace_id: string;
    }>(
      `SELECT actor_username, outcome, trace_id
       FROM abi_operation_audit_log
       WHERE trace_id = $1`,
      ['trace-reader-put-403'],
    );
    expect(deniedAudit.rows).toHaveLength(1);
    expect(deniedAudit.rows[0]).toEqual({
      actor_username: 'reader',
      outcome: 'denied',
      trace_id: 'trace-reader-put-403',
    });

    // Viewer gets 403 on GET settings
    const viewer = await loginAs('viewer', 'Password123!');
    const viewerGetRes = await fetch(`${baseUrl}/api/v1/system/settings`, {
      headers: { authorization: `Bearer ${viewer.accessToken}` },
    });
    expect(viewerGetRes.status).toBe(403);
  });

  it('prevents stale version overwrites with 409 CONFLICT, writes same-tx Operation Audit diffs, and applies updates immediately', async () => {
    await resetState();
    await createUserWithRoles({
      username: 'admin',
      displayName: 'Admin',
      password: 'AdminPassword123!',
      roleCodes: ['admin'],
    });
    const admin = await loginAs('admin', 'AdminPassword123!');

    // Update all settings from version 1 -> 2
    const updateRes = await fetch(`${baseUrl}/api/v1/system/settings`, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${admin.accessToken}`,
        'content-type': 'application/json',
        'x-trace-id': 'trace-settings-update-ok',
      },
      body: JSON.stringify({
        items: [
          { key: 'instance.name', value: 'Ruihui ABI', version: 1 },
          { key: 'instance.defaultLocale', value: 'en', version: 1 },
          {
            key: 'security.passwordPolicy',
            value: { minLength: 12, requireCharClasses: 3, forbiddenUsername: true },
            version: 1,
          },
          { key: 'security.sessionTtlHours', value: 24, version: 1 },
          { key: 'audit.retentionDays', value: 30, version: 1 },
        ],
      }),
    });
    expect(updateRes.status).toBe(200);
    const updateBody = (await updateRes.json()) as { data: unknown };
    const updated = SystemSettingsResponseSchema.parse(updateBody.data);
    expect(findSetting(updated.items, 'instance.name').version).toBe(2);
    expect(findSetting(updated.items, 'instance.name').value).toBe('Ruihui ABI');
    expect(findSetting(updated.items, 'instance.defaultLocale').value).toBe('en');
    expect(findSetting(updated.items, 'security.sessionTtlHours').value).toBe(24);
    expect(findSetting(updated.items, 'audit.retentionDays').value).toBe(30);

    // Same-transaction Operation Audit contains before/after diff for each updated setting
    const auditRows = await adminPool.query<{
      action: string;
      resource_kind: string;
      resource_id: string;
      outcome: string;
      detail: { before: unknown; after: unknown; previousVersion: number; nextVersion: number };
    }>(
      `SELECT action, resource_kind, resource_id, outcome, detail
       FROM abi_operation_audit_log
       WHERE trace_id = $1 AND action = 'system.settings.update'
       ORDER BY resource_id ASC`,
      ['trace-settings-update-ok'],
    );
    expect(auditRows.rows).toHaveLength(5);
    const nameAudit = auditRows.rows.find((row) => row.resource_id === 'instance.name');
    expect(nameAudit).toMatchObject({
      action: 'system.settings.update',
      resource_kind: 'system_setting',
      outcome: 'allowed',
      detail: {
        before: 'ABI',
        after: 'Ruihui ABI',
        previousVersion: 1,
        nextVersion: 2,
      },
    });

    // Stale version (1) returns 409 CONFLICT and does NOT overwrite newer value
    const conflictRes = await fetch(`${baseUrl}/api/v1/system/settings`, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${admin.accessToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        items: [{ key: 'instance.name', value: 'Stale Overwrite', version: 1 }],
      }),
    });
    expect(conflictRes.status).toBe(409);
    const conflictBody = (await conflictRes.json()) as { errorCode: string };
    expect(conflictBody.errorCode).toBe('CONFLICT');

    const checkDbName = await adminPool.query<{ value: string; version: number }>(
      `SELECT value, version FROM abi_system_setting WHERE key = 'instance.name'`,
    );
    expect(checkDbName.rows[0]).toEqual({ value: 'Ruihui ABI', version: 2 });

    // Immediate effect 1: public endpoint returns updated instanceName, defaultLocale, and passwordPolicy
    const publicRes = await fetch(`${baseUrl}/api/v1/system/public`);
    const publicData = PublicSystemInfoSchema.parse(((await publicRes.json()) as { data: unknown }).data);
    expect(publicData).toEqual({
      instanceName: 'Ruihui ABI',
      defaultLocale: 'en',
      passwordPolicy: {
        minLength: 12,
        requireCharClasses: 3,
        forbiddenUsername: true,
      },
    });

    // Immediate effect 2: unauthenticated API error without Accept-Language uses updated defaultLocale ('en')
    const unauthRes = await fetch(`${baseUrl}/api/v1/system/settings`);
    expect(unauthRes.status).toBe(401);
    const unauthBody = (await unauthRes.json()) as { message: string };
    expect(unauthBody.message).toBe('Authentication required or session expired');

    // Immediate effect 3: password policy change rejects short/weak password immediately
    const weakPasswordRes = await fetch(`${baseUrl}/api/v1/auth/password`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${admin.accessToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        currentPassword: 'AdminPassword123!',
        newPassword: 'shortpw',
      }),
    });
    expect(weakPasswordRes.status).toBe(400);
    const weakBody = (await weakPasswordRes.json()) as {
      errorCode: string;
      messageKey: string;
      errors: Array<{ code: string }>;
    };
    expect(weakBody.errorCode).toBe('VALIDATION_ERROR');
    expect(weakBody.messageKey).toBe('auth.passwordPolicyViolation');
    expect(weakBody.errors.some((e) => e.code === 'TOO_SHORT')).toBe(true);
    expect(weakBody.errors.some((e) => e.code === 'CHAR_CLASSES')).toBe(true);

    // Immediate effect 4: new session uses updated sessionTtlHours (24h instead of 168h)
    const loginTime = new Date('2026-12-31T12:00:00.000Z');
    currentNow = loginTime;
    const secondSession = await loginAs('admin', 'AdminPassword123!');
    const sessionRow = await adminPool.query<{ expires_at: Date }>(
      'SELECT expires_at FROM abi_user_session WHERE id = $1',
      [secondSession.sessionId],
    );
    const expectedExpiry = loginTime.getTime() + 24 * 3_600_000;
    expect(new Date(sessionRow.rows[0]!.expires_at).getTime()).toBe(expectedExpiry);
  });

  it('queries operation and access audits with filters, pagination, redaction, and 403 refusal', async () => {
    await resetState();
    await createUserWithRoles({
      username: 'admin',
      displayName: 'Admin',
      password: 'AdminPassword123!',
      roleCodes: ['admin'],
    });
    await createUserWithRoles({
      username: 'viewer',
      displayName: 'Viewer',
      password: 'ViewerPassword123!',
      roleCodes: ['viewer'],
    });
    const admin = await loginAs('admin', 'AdminPassword123!');
    const viewer = await loginAs('viewer', 'ViewerPassword123!');

    // Unauthorized access to audit endpoints returns 403 and writes denied audit
    const viewerOpRes = await fetch(`${baseUrl}/api/v1/audit/operations`, {
      headers: {
        authorization: `Bearer ${viewer.accessToken}`,
        'x-trace-id': 'trace-viewer-audit-denied',
      },
    });
    expect(viewerOpRes.status).toBe(403);

    const viewerAccessRes = await fetch(`${baseUrl}/api/v1/audit/access`, {
      headers: { authorization: `Bearer ${viewer.accessToken}` },
    });
    expect(viewerAccessRes.status).toBe(403);

    // Failed login generates access audit
    const badLoginRes = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-trace-id': 'trace-bad-login',
      },
      body: JSON.stringify({ username: 'ghost_user', password: 'SuperSecretPassword!99' }),
    });
    expect(badLoginRes.status).toBe(401);

    // Insert a legacy unredacted-looking audit detail row directly to verify double defense on read
    await adminPool.query(
      `INSERT INTO abi_operation_audit_log
         (occurred_at, trace_id, actor_username, action, outcome, detail)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
      [
        '2026-12-30T08:00:00.000Z',
        'trace-secret-check',
        'admin',
        'test.secret_check',
        'allowed',
        JSON.stringify({ password: 'LeakyPassword!', token: 'raw-token-abc', note: 'safe' }),
      ],
    );

    // Query Operation Audit filtered by traceId
    const opByTraceRes = await fetch(
      `${baseUrl}/api/v1/audit/operations?traceId=trace-viewer-audit-denied`,
      { headers: { authorization: `Bearer ${admin.accessToken}` } },
    );
    expect(opByTraceRes.status).toBe(200);
    const opByTrace = OperationAuditListResponseSchema.parse(
      ((await opByTraceRes.json()) as { data: unknown }).data,
    );
    expect(opByTrace.total).toBe(1);
    expect(opByTrace.items[0]).toMatchObject({
      actorUsername: 'viewer',
      outcome: 'denied',
      traceId: 'trace-viewer-audit-denied',
    });

    // Query Operation Audit verifying read-time redaction
    const opSecretRes = await fetch(
      `${baseUrl}/api/v1/audit/operations?traceId=trace-secret-check`,
      { headers: { authorization: `Bearer ${admin.accessToken}` } },
    );
    expect(opSecretRes.status).toBe(200);
    const rawSecretText = await opSecretRes.text();
    expect(rawSecretText).not.toContain('LeakyPassword!');
    expect(rawSecretText).not.toContain('raw-token-abc');
    const opSecret = OperationAuditListResponseSchema.parse(
      (JSON.parse(rawSecretText) as { data: unknown }).data,
    );
    expect(opSecret.items[0]?.detail).toMatchObject({
      password: '[REDACTED]',
      token: '[REDACTED]',
      note: 'safe',
    });

    // Query Operation Audit with pagination & time filter
    const opPageRes = await fetch(
      `${baseUrl}/api/v1/audit/operations?from=2026-12-30T00:00:00.000Z&to=2026-12-31T23:59:59.000Z&outcome=denied&page=1&pageSize=1`,
      { headers: { authorization: `Bearer ${admin.accessToken}` } },
    );
    expect(opPageRes.status).toBe(200);
    const opPage = OperationAuditListResponseSchema.parse(
      ((await opPageRes.json()) as { data: unknown }).data,
    );
    expect(opPage.total).toBeGreaterThanOrEqual(2);
    expect(opPage.items).toHaveLength(1);
    expect(opPage.pageSize).toBe(1);

    // Invalid time range (from > to) is rejected with 400 VALIDATION_ERROR
    const badRangeRes = await fetch(
      `${baseUrl}/api/v1/audit/operations?from=2026-12-31T00:00:00.000Z&to=2026-12-01T00:00:00.000Z`,
      { headers: { authorization: `Bearer ${admin.accessToken}` } },
    );
    expect(badRangeRes.status).toBe(400);

    // Query Access Audit filtered by username, eventType, outcome, traceId
    const accessRes = await fetch(
      `${baseUrl}/api/v1/audit/access?username=ghost_user&eventType=auth.login&outcome=denied&traceId=trace-bad-login`,
      { headers: { authorization: `Bearer ${admin.accessToken}` } },
    );
    expect(accessRes.status).toBe(200);
    const rawAccessText = await accessRes.text();
    expect(rawAccessText).not.toContain('SuperSecretPassword!99');
    const accessData = AccessAuditListResponseSchema.parse(
      (JSON.parse(rawAccessText) as { data: unknown }).data,
    );
    expect(accessData.total).toBe(1);
    expect(accessData.items[0]).toMatchObject({
      eventType: 'auth.login',
      usernameAttempted: 'ghost_user',
      outcome: 'denied',
      traceId: 'trace-bad-login',
    });
  });

  it('purges only expired operation and access audit rows using live retentionDays and CLOCK', async () => {
    await resetState();
    await createUserWithRoles({
      username: 'admin',
      displayName: 'Admin',
      password: 'AdminPassword123!',
      roleCodes: ['admin'],
    });
    const admin = await loginAs('admin', 'AdminPassword123!');

    // Clear logs created by login setup
    await adminPool.query('DELETE FROM abi_operation_audit_log');
    await adminPool.query('DELETE FROM abi_access_log');

    // Set retentionDays = 30
    await adminPool.query(
      `UPDATE abi_system_setting SET value = '30'::jsonb, version = 2 WHERE key = 'audit.retentionDays'`,
    );

    const now = new Date('2026-12-31T10:00:00.000Z');
    currentNow = now;
    const expiredAt = new Date(now.getTime() - 31 * 86_400_000);
    const withinRetentionAt = new Date(now.getTime() - 29 * 86_400_000);

    await adminPool.query(
      `INSERT INTO abi_operation_audit_log (occurred_at, action, outcome, trace_id)
       VALUES ($1, 'old.action', 'allowed', 'trace-op-old'),
              ($2, 'recent.action', 'allowed', 'trace-op-recent')`,
      [expiredAt, withinRetentionAt],
    );
    await adminPool.query(
      `INSERT INTO abi_access_log (occurred_at, event_type, outcome, trace_id)
       VALUES ($1, 'auth.login', 'allowed', 'trace-acc-old'),
              ($2, 'auth.login', 'allowed', 'trace-acc-recent')`,
      [expiredAt, withinRetentionAt],
    );

    // Direct service invocation driven by injected CLOCK
    const serviceResult = await retentionService.purgeExpiredLogs();
    expect(serviceResult).toEqual({
      retentionDays: 30,
      cutoff: new Date(now.getTime() - 30 * 86_400_000).toISOString(),
      deletedOperations: 1,
      deletedAccess: 1,
    });

    const remainingOps = await adminPool.query<{ trace_id: string }>(
      'SELECT trace_id FROM abi_operation_audit_log ORDER BY trace_id ASC',
    );
    expect(remainingOps.rows.map((r) => r.trace_id)).toEqual(['trace-op-recent']);

    const remainingAccess = await adminPool.query<{ trace_id: string }>(
      'SELECT trace_id FROM abi_access_log ORDER BY trace_id ASC',
    );
    expect(remainingAccess.rows.map((r) => r.trace_id)).toEqual(['trace-acc-recent']);

    // HTTP maintenance endpoint requires system.settings.write (audit.read alone is refused)
    await createCustomRoleWithPermissions('audit_reader_only', 'Audit Reader', ['audit.read']);
    await createUserWithRoles({
      username: 'auditor',
      displayName: 'Auditor',
      password: 'AuditorPassword123!',
      roleCodes: ['audit_reader_only'],
    });
    const auditor = await loginAs('auditor', 'AuditorPassword123!');
    const auditorPurgeRes = await fetch(`${baseUrl}/api/v1/audit/retention/purge`, {
      method: 'POST',
      headers: { authorization: `Bearer ${auditor.accessToken}` },
    });
    expect(auditorPurgeRes.status).toBe(403);

    await adminPool.query(
      `INSERT INTO abi_operation_audit_log (occurred_at, action, outcome, trace_id)
       VALUES ($1, 'old.action.2', 'allowed', 'trace-op-old-2')`,
      [expiredAt],
    );
    const purgeRes = await fetch(`${baseUrl}/api/v1/audit/retention/purge`, {
      method: 'POST',
      headers: { authorization: `Bearer ${admin.accessToken}` },
    });
    expect(purgeRes.status).toBe(200);
    const purgeBody = AuditRetentionPurgeResponseSchema.parse(
      ((await purgeRes.json()) as { data: unknown }).data,
    );
    expect(purgeBody.deletedOperations).toBe(1);
    expect(purgeBody.deletedAccess).toBe(0);

    const purgeAudit = await adminPool.query<{ action: string; outcome: string }>(
      `SELECT action, outcome FROM abi_operation_audit_log WHERE action = 'audit.retention.purge'`,
    );
    expect(purgeAudit.rows).toHaveLength(1);
    expect(purgeAudit.rows[0]?.outcome).toBe('allowed');
  });
});
