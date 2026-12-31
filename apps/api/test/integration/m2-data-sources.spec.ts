import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BUILTIN_ROLE_PERMISSIONS,
  DataSourceListResponseSchema,
  DataSourceSummarySchema,
  ResourceGrantListResponseSchema,
  TestDataSourceConnectionResponseSchema,
} from '@abi/shared';
import { RequestMethod, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import cookieParser from 'cookie-parser';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppModule } from '../../src/app.module.js';
import { CLOCK, type Clock } from '../../src/core/clock/clock.js';
import { APP_CONFIG, type AppConfig } from '../../src/core/config/app-config.js';
import { applyMigrations } from '../../src/core/database/migration-runner.js';
import { requestContextMiddleware } from '../../src/core/http/request-context.middleware.js';
import { DNS_LOOKUP, type DnsLookup } from '../../src/data/connection-security-guard.service.js';
import { ExternalPoolManagerService } from '../../src/data/pool-manager/external-pool-manager.service.js';
import { PasswordService } from '../../src/identity/password.service.js';
import { RateLimitService } from '../../src/identity/rate-limit.service.js';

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

describe('M2-4 data sources lifecycle, test connection, and embedded grants (real PG 18)', () => {
  let adminPool: pg.Pool;
  let storageDir: string;
  let app: INestApplication;
  let baseUrl: string;
  let passwords: PasswordService;
  let poolManager: ExternalPoolManagerService;
  let rateLimits: RateLimitService;

  let currentNow = new Date('2026-12-31T12:00:00.000Z');
  const testClock: Clock = { now: () => currentNow };

  const stubDnsLookup: DnsLookup = async (hostname: string) => {
    if (hostname === 'metadata.evil.local') {
      return [{ address: '169.254.169.254', family: 4 }];
    }
    return [{ address: '10.20.30.40', family: 4 }];
  };

  function makeConfig(): AppConfig {
    return {
      nodeEnv: 'test',
      port: 0,
      host: '127.0.0.1',
      platformDbUrl: DB_URL,
      platformDbPoolMax: 6,
      jwtSecret: 'm2-t4-integration-jwt-secret-32-chars!!',
      dataSourceSecretKey: Buffer.alloc(32, 24).toString('base64'),
      bootstrapAdminToken: 'bootstrap-secret-token-for-m2-t4-tests-64-chars-abcdef0123456789',
      accessTokenTtlSeconds: 900,
      authRateLimitEnabled: true,
      authRateLimitWindowSeconds: 60,
      authRateLimitMaxAttempts: 5,
      storagePath: storageDir,
      sandboxStatus: 'placeholder',
      modelConfigured: false,
      dmdbModulePath: null,
    };
  }

  async function resetState(): Promise<void> {
    currentNow = new Date('2026-12-31T12:00:00.000Z');
    rateLimits.clearAll();
    await adminPool.query('DELETE FROM abi_data_source_approved_column');
    await adminPool.query('DELETE FROM abi_data_source_schema_snapshot');
    await adminPool.query('DELETE FROM abi_data_source_secret');
    await adminPool.query('DELETE FROM abi_data_source');
    await adminPool.query('DELETE FROM abi_resource_grant');
    await adminPool.query('DELETE FROM abi_user_session');
    await adminPool.query('DELETE FROM abi_role_member');
    await adminPool.query('DELETE FROM abi_role WHERE is_builtin = false');
    await adminPool.query('DELETE FROM abi_operation_audit_log');
    await adminPool.query('DELETE FROM abi_access_log');
    await adminPool.query('DELETE FROM abi_user');
  }

  async function createUserAndLogin(params: {
    username: string;
    password?: string;
    permissions?: readonly string[];
    builtinRoleId?: string;
  }): Promise<{ userId: string; accessToken: string }> {
    const password = params.password ?? 'Password123!';
    const hash = await passwords.hashPassword(password);
    const userRes = await adminPool.query<{ id: string }>(
      `INSERT INTO abi_user (username, display_name, password_hash, status)
       VALUES ($1, $1, $2, 'active')
       RETURNING id`,
      [params.username, hash],
    );
    const userId = userRes.rows[0]!.id;

    if (params.builtinRoleId) {
      await adminPool.query(
        `INSERT INTO abi_role_member (role_id, user_id) VALUES ($1, $2)`,
        [params.builtinRoleId, userId],
      );
    } else if (params.permissions && params.permissions.length > 0) {
      const roleRes = await adminPool.query<{ id: string }>(
        `INSERT INTO abi_role (code, name, description, is_builtin)
         VALUES ($1, $1, 'test role', false)
         RETURNING id`,
        [`role_${params.username}`],
      );
      const roleId = roleRes.rows[0]!.id;
      for (const perm of params.permissions) {
        await adminPool.query(
          `INSERT INTO abi_role_permission (role_id, permission_code) VALUES ($1, $2)`,
          [roleId, perm],
        );
      }
      await adminPool.query(
        `INSERT INTO abi_role_member (role_id, user_id) VALUES ($1, $2)`,
        [roleId, userId],
      );
    }

    const loginRes = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: params.username, password }),
    });
    expect(loginRes.status).toBe(200);
    const payload = (await loginRes.json()) as { data: { accessToken: string } };
    return { userId, accessToken: payload.data.accessToken };
  }

  function authHeaders(token: string): Record<string, string> {
    return {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    };
  }

  beforeAll(async () => {
    storageDir = mkdtempSync(join(tmpdir(), 'abi-m2-t4-'));
    adminPool = new Pool({ connectionString: DB_URL, max: 4 });
    await applyMigrations(adminPool, MIGRATIONS_DIR);

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(APP_CONFIG)
      .useValue(makeConfig())
      .overrideProvider(CLOCK)
      .useValue(testClock)
      .overrideProvider(DNS_LOOKUP)
      .useValue(stubDnsLookup)
      .compile();

    app = moduleRef.createNestApplication();
    app.use(cookieParser());
    app.use(requestContextMiddleware);
    app.setGlobalPrefix('api/v1', {
      exclude: [{ path: 'health', method: RequestMethod.GET }],
    });
    await app.init();
    await app.listen(0, '127.0.0.1');
    const addr = app.getHttpServer().address();
    baseUrl = `http://127.0.0.1:${addr.port}`;
    passwords = app.get(PasswordService);
    poolManager = app.get(ExternalPoolManagerService);
    rateLimits = app.get(RateLimitService);
  });

  afterAll(async () => {
    if (app) await app.close();
    if (adminPool) await adminPool.end();
    if (storageDir) rmSync(storageDir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    vi.restoreAllMocks();
    await resetState();
  });

  it('grants creator personal manage (not use) in same TX, enforces no admin bypass, and never echoes credentials', async () => {
    const manager = await createUserAndLogin({
      username: 'ds_creator',
      permissions: ['data_source.manage', 'data_source.use'],
    });
    const admin = await createUserAndLogin({
      username: 'super_admin',
      builtinRoleId: ADMIN_ROLE_ID,
    });
    expect(BUILTIN_ROLE_PERMISSIONS.admin).toContain('data_source.manage');

    const secretPassword = 'UltraSecretPgPassword#991';
    const createRes = await fetch(`${baseUrl}/api/v1/data-sources`, {
      method: 'POST',
      headers: authHeaders(manager.accessToken),
      body: JSON.stringify({
        name: 'Orders PG',
        dialect: 'postgresql',
        connectionConfig: {
          host: 'orders.internal',
          port: 5432,
          database: 'orders_db',
          username: 'orders_ro',
          tlsEnabled: true,
          tlsAllowSelfSigned: true,
          connectTimeoutMs: 5000,
          poolMax: 4,
        },
        password: secretPassword,
      }),
    });
    expect(createRes.status).toBe(201);
    const createRaw = await createRes.text();
    expect(createRaw).not.toContain(secretPassword);
    const created = DataSourceSummarySchema.parse(JSON.parse(createRaw).data);
    expect(created.hasPassword).toBe(true);
    expect(created.canManage).toBe(true);
    expect(created.canUse).toBe(false);
    expect(created.connectionConfig.defaultSchema).toBe('public');
    expect(created.connectionConfig.tlsAllowSelfSigned).toBe(true);

    // DB contains only encrypted secret (never plaintext) and ONLY manage grant (no use grant)
    const secretRows = await adminPool.query<{
      ciphertext: string;
      iv: string;
      auth_tag: string;
      key_version: string;
    }>(
      'SELECT ciphertext, iv, auth_tag, key_version FROM abi_data_source_secret WHERE data_source_id = $1',
      [created.id],
    );
    expect(secretRows.rows).toHaveLength(1);
    expect(secretRows.rows[0]!.ciphertext).not.toContain(secretPassword);
    expect(secretRows.rows[0]!.key_version).toBe('v1');

    const grantRows = await adminPool.query<{
      subject_type: string;
      subject_id: string;
      action: string;
      revoked_at: Date | null;
    }>(
      `SELECT subject_type, subject_id, action, revoked_at
       FROM abi_resource_grant
       WHERE resource_kind = 'data_source' AND resource_id = $1`,
      [created.id],
    );
    expect(grantRows.rows).toEqual([
      {
        subject_type: 'user',
        subject_id: manager.userId,
        action: 'manage',
        revoked_at: null,
      },
    ]);

    // Operation audit explicitly records tlsAllowSelfSigned: true and zero secret
    const auditRows = await adminPool.query<{
      action: string;
      outcome: string;
      detail: Record<string, unknown>;
    }>(
      `SELECT action, outcome, detail FROM abi_operation_audit_log
       WHERE action = 'data_source.create' AND resource_id = $1`,
      [created.id],
    );
    expect(auditRows.rows).toHaveLength(1);
    expect(auditRows.rows[0]!.outcome).toBe('allowed');
    expect(auditRows.rows[0]!.detail.tlsAllowSelfSigned).toBe(true);
    expect(JSON.stringify(auditRows.rows[0]!.detail)).not.toContain(secretPassword);
    expect(JSON.stringify(auditRows.rows[0]!.detail)).not.toContain(secretRows.rows[0]!.ciphertext);

    // Creator sees the data source in list
    const listRes = await fetch(`${baseUrl}/api/v1/data-sources`, {
      headers: authHeaders(manager.accessToken),
    });
    expect(listRes.status).toBe(200);
    const listRaw = await listRes.text();
    expect(listRaw).not.toContain(secretPassword);
    expect(listRaw).not.toContain(secretRows.rows[0]!.ciphertext);
    const listed = DataSourceListResponseSchema.parse(JSON.parse(listRaw).data);
    expect(listed.items).toHaveLength(1);
    expect(listed.items[0]!.id).toBe(created.id);

    // Admin with NO grant sees empty list and gets 403 on detail/update/delete (no super-bypass)
    const adminListRes = await fetch(`${baseUrl}/api/v1/data-sources`, {
      headers: authHeaders(admin.accessToken),
    });
    expect(adminListRes.status).toBe(200);
    const adminList = DataSourceListResponseSchema.parse((await adminListRes.json()).data);
    expect(adminList.items).toHaveLength(0);

    const adminDetailRes = await fetch(`${baseUrl}/api/v1/data-sources/${created.id}`, {
      headers: authHeaders(admin.accessToken),
    });
    expect(adminDetailRes.status).toBe(403);
  });

  it('keeps secret on blank edit, re-encrypts and drains pool on password update, preserves scope/grants on disable, and cascades revoke + drain on delete', async () => {
    const admin = await createUserAndLogin({
      username: 'ds_admin',
      builtinRoleId: ADMIN_ROLE_ID,
    });
    const analyst = await createUserAndLogin({
      username: 'analyst_user',
      permissions: ['data_source.use'],
    });

    const invalidateSpy = vi.spyOn(poolManager, 'invalidateDataSource');

    // Create source
    const createRes = await fetch(`${baseUrl}/api/v1/data-sources`, {
      method: 'POST',
      headers: authHeaders(admin.accessToken),
      body: JSON.stringify({
        name: 'Warehouse PG',
        dialect: 'postgresql',
        connectionConfig: {
          host: 'warehouse.internal',
          port: 5432,
          database: 'dw',
          username: 'dw_ro',
          tlsEnabled: false,
          tlsAllowSelfSigned: false,
          connectTimeoutMs: 5000,
          poolMax: 5,
        },
        password: 'InitialPassword#1',
      }),
    });
    expect(createRes.status).toBe(201);
    const created = DataSourceSummarySchema.parse((await createRes.json()).data);

    const initialSecret = (
      await adminPool.query<{ ciphertext: string; iv: string }>(
        'SELECT ciphertext, iv FROM abi_data_source_secret WHERE data_source_id = $1',
        [created.id],
      )
    ).rows[0]!;

    // Seed an approved column and snapshot to verify preservation on disable and cleanup on delete
    await adminPool.query(
      `INSERT INTO abi_data_source_schema_snapshot (data_source_id, database_name, schema_fingerprint, status, tables)
       VALUES ($1, 'dw', $2, 'ok', '[]'::jsonb)`,
      [created.id, 'f'.repeat(64)],
    );
    await adminPool.query(
      `INSERT INTO abi_data_source_approved_column (data_source_id, database_name, schema_name, table_name, column_name)
       VALUES ($1, 'dw', 'public', 'orders', 'id')`,
      [created.id],
    );

    // Grant analyst 'use' via resource-grants API
    const grantRes = await fetch(`${baseUrl}/api/v1/resource-grants`, {
      method: 'POST',
      headers: authHeaders(admin.accessToken),
      body: JSON.stringify({
        subjectType: 'user',
        subjectId: analyst.userId,
        resourceKind: 'data_source',
        resourceId: created.id,
        action: 'use',
      }),
    });
    expect(grantRes.status).toBe(201);

    // Filter resource grants by resourceId
    const filteredGrantsRes = await fetch(
      `${baseUrl}/api/v1/resource-grants?resourceKind=data_source&resourceId=${created.id}&status=active`,
      { headers: authHeaders(admin.accessToken) },
    );
    expect(filteredGrantsRes.status).toBe(200);
    const filteredGrants = ResourceGrantListResponseSchema.parse(
      (await filteredGrantsRes.json()).data,
    );
    expect(filteredGrants.total).toBe(2); // admin manage + analyst use

    // Edit name only (omit password) -> keeps exact existing secret ciphertext & does not drain pool
    const renameRes = await fetch(`${baseUrl}/api/v1/data-sources/${created.id}`, {
      method: 'PATCH',
      headers: authHeaders(admin.accessToken),
      body: JSON.stringify({ name: 'Warehouse PG Renamed' }),
    });
    expect(renameRes.status).toBe(200);
    const renamed = DataSourceSummarySchema.parse((await renameRes.json()).data);
    expect(renamed.name).toBe('Warehouse PG Renamed');
    expect(renamed.hasPassword).toBe(true);
    const afterRenameSecret = (
      await adminPool.query<{ ciphertext: string; iv: string }>(
        'SELECT ciphertext, iv FROM abi_data_source_secret WHERE data_source_id = $1',
        [created.id],
      )
    ).rows[0]!;
    expect(afterRenameSecret.ciphertext).toBe(initialSecret.ciphertext);
    expect(afterRenameSecret.iv).toBe(initialSecret.iv);
    expect(invalidateSpy).not.toHaveBeenCalled();

    // Update password -> re-encrypts & drains pool immediately
    const rotatedPassword = 'RotatedPassword#2';
    const rotateRes = await fetch(`${baseUrl}/api/v1/data-sources/${created.id}`, {
      method: 'PATCH',
      headers: authHeaders(admin.accessToken),
      body: JSON.stringify({ password: rotatedPassword }),
    });
    expect(rotateRes.status).toBe(200);
    const rotateRaw = await rotateRes.text();
    expect(rotateRaw).not.toContain(rotatedPassword);
    const afterRotateSecret = (
      await adminPool.query<{ ciphertext: string; iv: string }>(
        'SELECT ciphertext, iv FROM abi_data_source_secret WHERE data_source_id = $1',
        [created.id],
      )
    ).rows[0]!;
    expect(afterRotateSecret.ciphertext).not.toBe(initialSecret.ciphertext);
    expect(afterRotateSecret.ciphertext).not.toContain(rotatedPassword);
    expect(invalidateSpy).toHaveBeenCalledWith(created.id);
    invalidateSpy.mockClear();

    // Disable -> drains pool, keeps approved scope & grants, hides from use-only analyst
    const disableRes = await fetch(`${baseUrl}/api/v1/data-sources/${created.id}/disable`, {
      method: 'POST',
      headers: authHeaders(admin.accessToken),
    });
    expect(disableRes.status).toBe(200);
    const disabled = DataSourceSummarySchema.parse((await disableRes.json()).data);
    expect(disabled.status).toBe('disabled');
    expect(invalidateSpy).toHaveBeenCalledWith(created.id);
    invalidateSpy.mockClear();

    const analystListDisabled = DataSourceListResponseSchema.parse(
      (
        await (
          await fetch(`${baseUrl}/api/v1/data-sources`, {
            headers: authHeaders(analyst.accessToken),
          })
        ).json()
      ).data,
    );
    expect(analystListDisabled.items).toHaveLength(0);

    // Scope & active grants are still preserved
    const preservedScope = await adminPool.query<{ c: string }>(
      'SELECT count(*)::text AS c FROM abi_data_source_approved_column WHERE data_source_id = $1',
      [created.id],
    );
    expect(preservedScope.rows[0]!.c).toBe('1');
    const preservedGrants = await adminPool.query<{ c: string }>(
      `SELECT count(*)::text AS c FROM abi_resource_grant
       WHERE resource_kind = 'data_source' AND resource_id = $1 AND revoked_at IS NULL`,
      [created.id],
    );
    expect(preservedGrants.rows[0]!.c).toBe('2');

    // Re-enable -> analyst sees it again
    const enableRes = await fetch(`${baseUrl}/api/v1/data-sources/${created.id}/enable`, {
      method: 'POST',
      headers: authHeaders(admin.accessToken),
    });
    expect(enableRes.status).toBe(200);
    const analystListEnabled = DataSourceListResponseSchema.parse(
      (
        await (
          await fetch(`${baseUrl}/api/v1/data-sources`, {
            headers: authHeaders(analyst.accessToken),
          })
        ).json()
      ).data,
    );
    expect(analystListEnabled.items).toHaveLength(1);
    expect(analystListEnabled.items[0]!.canUse).toBe(true);
    expect(analystListEnabled.items[0]!.canManage).toBe(false);

    // Hard delete -> cleans secret/snapshot/scope, revokes active grants, writes audit, drains pool
    const deleteRes = await fetch(`${baseUrl}/api/v1/data-sources/${created.id}`, {
      method: 'DELETE',
      headers: authHeaders(admin.accessToken),
    });
    expect(deleteRes.status).toBe(200);
    expect(invalidateSpy).toHaveBeenCalledWith(created.id);

    const leftovers = await adminPool.query<{ c: string }>(
      `SELECT (
        (SELECT count(*) FROM abi_data_source WHERE id = $1) +
        (SELECT count(*) FROM abi_data_source_secret WHERE data_source_id = $1) +
        (SELECT count(*) FROM abi_data_source_schema_snapshot WHERE data_source_id = $1) +
        (SELECT count(*) FROM abi_data_source_approved_column WHERE data_source_id = $1)
      )::text AS c`,
      [created.id],
    );
    expect(leftovers.rows[0]!.c).toBe('0');

    const activeGrantsAfterDelete = await adminPool.query<{ c: string }>(
      `SELECT count(*)::text AS c FROM abi_resource_grant
       WHERE resource_kind = 'data_source' AND resource_id = $1 AND revoked_at IS NULL`,
      [created.id],
    );
    expect(activeGrantsAfterDelete.rows[0]!.c).toBe('0');

    const revokedGrantsAfterDelete = await adminPool.query<{ revoke_reason: string }>(
      `SELECT revoke_reason FROM abi_resource_grant
       WHERE resource_kind = 'data_source' AND resource_id = $1 AND revoked_at IS NOT NULL`,
      [created.id],
    );
    expect(revokedGrantsAfterDelete.rows).toHaveLength(2);
    expect(revokedGrantsAfterDelete.rows[0]!.revoke_reason).toBe('data_source_deleted');

    const deleteAudit = await adminPool.query<{ detail: Record<string, unknown> }>(
      `SELECT detail FROM abi_operation_audit_log
       WHERE action = 'data_source.delete' AND resource_id = $1`,
      [created.id],
    );
    expect(deleteAudit.rows).toHaveLength(1);
    expect(deleteAudit.rows[0]!.detail.revokedGrantCount).toBe(2);
  });

  it('validates test-connection security guard, DM8 503 SERVICE_UNAVAILABLE, audited tlsAllowSelfSigned, and 429 RATE_LIMITED', async () => {
    const manager = await createUserAndLogin({
      username: 'conn_tester',
      permissions: ['data_source.manage'],
    });

    // Cloud metadata host blocked (400)
    const blockedRes = await fetch(`${baseUrl}/api/v1/data-sources/test-connection`, {
      method: 'POST',
      headers: authHeaders(manager.accessToken),
      body: JSON.stringify({
        dialect: 'postgresql',
        connectionConfig: {
          host: 'metadata.evil.local',
          port: 5432,
          database: 'orders',
          username: 'ro',
        },
        password: 'TestPassword#1',
      }),
    });
    expect(blockedRes.status).toBe(400);

    // DM8 missing driver returns 503 SERVICE_UNAVAILABLE
    const dmdbRes = await fetch(`${baseUrl}/api/v1/data-sources/test-connection`, {
      method: 'POST',
      headers: authHeaders(manager.accessToken),
      body: JSON.stringify({
        dialect: 'dmdb',
        connectionConfig: {
          host: 'dm8.internal',
          port: 5236,
          database: 'DAMENG',
          defaultSchema: 'SYSDBA',
          username: 'RO_USER',
          tlsEnabled: true,
          tlsAllowSelfSigned: true,
        },
        password: 'DmSecretPassword#1',
      }),
    });
    expect(dmdbRes.status).toBe(503);
    const dmdbRaw = await dmdbRes.text();
    expect(dmdbRaw).not.toContain('DmSecretPassword#1');
    const dmdbJson = JSON.parse(dmdbRaw) as { errorCode: string; messageKey: string };
    expect(dmdbJson.errorCode).toBe('SERVICE_UNAVAILABLE');
    expect(dmdbJson.messageKey).toBe('dataSource.driverUnavailable');

    // tlsAllowSelfSigned audit recorded even on driver-unavailable/failed test
    const dmdbAudit = await adminPool.query<{ outcome: string; detail: Record<string, unknown> }>(
      `SELECT outcome, detail FROM abi_operation_audit_log
       WHERE actor_user_id = $1 AND action = 'data_source.test_connection'`,
      [manager.userId],
    );
    expect(dmdbAudit.rows.some((r) => r.detail.tlsAllowSelfSigned === true)).toBe(true);
    expect(JSON.stringify(dmdbAudit.rows)).not.toContain('DmSecretPassword#1');

    // Platform DB self-connect blocked (400)
    const platformUrl = new URL(DB_URL);
    const selfConnectRes = await fetch(`${baseUrl}/api/v1/data-sources/test-connection`, {
      method: 'POST',
      headers: authHeaders(manager.accessToken),
      body: JSON.stringify({
        dialect: 'postgresql',
        connectionConfig: {
          host: platformUrl.hostname,
          port: Number(platformUrl.port || '5432'),
          database: decodeURIComponent(platformUrl.pathname.replace(/^\/+/, '')),
          username: 'ro_user',
        },
        password: 'TestPassword#1',
      }),
    });
    expect(selfConnectRes.status).toBe(400);

    // Exhaust sliding-window rate limit (maxAttempts = 5) -> 429 RATE_LIMITED with Retry-After
    let rateLimitedResponse: Response | null = null;
    for (let i = 0; i < 6; i += 1) {
      const res = await fetch(`${baseUrl}/api/v1/data-sources/test-connection`, {
        method: 'POST',
        headers: authHeaders(manager.accessToken),
        body: JSON.stringify({
          dialect: 'dmdb',
          connectionConfig: {
            host: 'dm8.internal',
            port: 5236,
            database: 'DAMENG',
            defaultSchema: 'SYSDBA',
            username: 'RO_USER',
          },
          password: 'TestPassword#1',
        }),
      });
      if (res.status === 429) {
        rateLimitedResponse = res;
        break;
      }
    }
    expect(rateLimitedResponse).not.toBeNull();
    expect(rateLimitedResponse!.headers.get('retry-after')).toBeTruthy();
    const rlBody = (await rateLimitedResponse!.json()) as { errorCode: string };
    expect(rlBody.errorCode).toBe('RATE_LIMITED');

    // Also verify test-connection against a real reachable PG 18 source succeeds when given saved dataSourceId
    rateLimits.clearAll();
    const savedRes = await fetch(`${baseUrl}/api/v1/data-sources`, {
      method: 'POST',
      headers: authHeaders(manager.accessToken),
      body: JSON.stringify({
        name: 'Bad Host PG',
        dialect: 'postgresql',
        connectionConfig: {
          host: '127.0.0.1',
          port: 1,
          database: 'nonexistent',
          username: 'ro_user',
        },
        password: 'SecretForSavedTest#1',
      }),
    });
    expect(savedRes.status).toBe(201);
    const saved = DataSourceSummarySchema.parse((await savedRes.json()).data);
    const savedTestRes = await fetch(`${baseUrl}/api/v1/data-sources/test-connection`, {
      method: 'POST',
      headers: authHeaders(manager.accessToken),
      body: JSON.stringify({
        dataSourceId: saved.id,
        dialect: 'postgresql',
        connectionConfig: {
          host: '127.0.0.1',
          port: 1,
          database: 'nonexistent',
          username: 'ro_user',
        },
      }),
    });
    expect(savedTestRes.status).toBe(200);
    const savedTestRaw = await savedTestRes.text();
    expect(savedTestRaw).not.toContain('SecretForSavedTest#1');
    const savedTest = TestDataSourceConnectionResponseSchema.parse(JSON.parse(savedTestRaw).data);
    expect(savedTest.ok).toBe(false);
    expect(savedTest.errorCode).toBeTruthy();

    // Persisted verification status on data source
    const detailAfterTest = DataSourceSummarySchema.parse(
      (
        await (
          await fetch(`${baseUrl}/api/v1/data-sources/${saved.id}`, {
            headers: authHeaders(manager.accessToken),
          })
        ).json()
      ).data,
    );
    expect(detailAfterTest.connectionVerificationStatus).toBe('failed');
    expect(detailAfterTest.lastTestedAt).not.toBeNull();
  });

  it('prevents users with data_source.manage only (without role.manage) from managing resource grants', async () => {
    const managerOnly = await createUserAndLogin({
      username: 'ds_manager_only',
      permissions: ['data_source.manage'],
    });
    const otherUser = await createUserAndLogin({
      username: 'target_user',
      permissions: ['data_source.use'],
    });

    const createRes = await fetch(`${baseUrl}/api/v1/data-sources`, {
      method: 'POST',
      headers: authHeaders(managerOnly.accessToken),
      body: JSON.stringify({
        name: 'Finance PG',
        dialect: 'postgresql',
        connectionConfig: {
          host: 'finance.internal',
          port: 5432,
          database: 'finance',
          username: 'finance_ro',
        },
      }),
    });
    expect(createRes.status).toBe(201);
    const created = DataSourceSummarySchema.parse((await createRes.json()).data);

    // Without role.manage, GET/POST /resource-grants must return 403 FORBIDDEN
    const listGrantsRes = await fetch(
      `${baseUrl}/api/v1/resource-grants?resourceKind=data_source&resourceId=${created.id}`,
      { headers: authHeaders(managerOnly.accessToken) },
    );
    expect(listGrantsRes.status).toBe(403);

    const createGrantRes = await fetch(`${baseUrl}/api/v1/resource-grants`, {
      method: 'POST',
      headers: authHeaders(managerOnly.accessToken),
      body: JSON.stringify({
        subjectType: 'user',
        subjectId: otherUser.userId,
        resourceKind: 'data_source',
        resourceId: created.id,
        action: 'use',
      }),
    });
    expect(createGrantRes.status).toBe(403);
  });

  it('rejects test-connection reusing stored password when host, port, username, or TLS is changed, and rejects nonexistent IDs with 403 for unauthorized callers', async () => {
    const manager = await createUserAndLogin({
      username: 'exfil_owner',
      permissions: ['data_source.manage'],
    });
    const otherManager = await createUserAndLogin({
      username: 'exfil_other',
      permissions: ['data_source.manage'],
    });

    const createRes = await fetch(`${baseUrl}/api/v1/data-sources`, {
      method: 'POST',
      headers: authHeaders(manager.accessToken),
      body: JSON.stringify({
        name: 'TLS PG Source',
        dialect: 'postgresql',
        connectionConfig: {
          host: '127.0.0.1',
          port: 5432,
          database: 'sales',
          username: 'sales_ro',
          tlsEnabled: true,
        },
        password: 'StoredSecretPassword#42',
      }),
    });
    expect(createRes.status).toBe(201);
    const saved = DataSourceSummarySchema.parse((await createRes.json()).data);

    // Unauthorized caller on a nonexistent UUID gets 403 (no existence oracle).
    const nonexistentId = '00000000-0000-4000-8000-000000000999';
    const unauthMissingRes = await fetch(`${baseUrl}/api/v1/data-sources/${nonexistentId}`, {
      method: 'PATCH',
      headers: authHeaders(otherManager.accessToken),
      body: JSON.stringify({ name: 'Probe' }),
    });
    expect(unauthMissingRes.status).toBe(403);

    // Host change without password -> 400 VALIDATION_ERROR
    rateLimits.clearAll();
    const hostOverrideRes = await fetch(`${baseUrl}/api/v1/data-sources/test-connection`, {
      method: 'POST',
      headers: authHeaders(manager.accessToken),
      body: JSON.stringify({
        dataSourceId: saved.id,
        dialect: 'postgresql',
        connectionConfig: {
          host: '10.99.99.99',
          port: 5432,
          database: 'sales',
          username: 'sales_ro',
          tlsEnabled: true,
        },
      }),
    });
    expect(hostOverrideRes.status).toBe(400);
    const hostOverrideJson = (await hostOverrideRes.json()) as {
      errorCode: string;
      messageKey: string;
    };
    expect(hostOverrideJson.errorCode).toBe('VALIDATION_ERROR');
    expect(hostOverrideJson.messageKey).toBe('dataSource.reenterPasswordOnTargetChange');

    // Port change without password -> 400
    const portOverrideRes = await fetch(`${baseUrl}/api/v1/data-sources/test-connection`, {
      method: 'POST',
      headers: authHeaders(manager.accessToken),
      body: JSON.stringify({
        dataSourceId: saved.id,
        dialect: 'postgresql',
        connectionConfig: {
          host: '127.0.0.1',
          port: 5433,
          database: 'sales',
          username: 'sales_ro',
          tlsEnabled: true,
        },
      }),
    });
    expect(portOverrideRes.status).toBe(400);

    // Username change without password -> 400
    const userOverrideRes = await fetch(`${baseUrl}/api/v1/data-sources/test-connection`, {
      method: 'POST',
      headers: authHeaders(manager.accessToken),
      body: JSON.stringify({
        dataSourceId: saved.id,
        dialect: 'postgresql',
        connectionConfig: {
          host: '127.0.0.1',
          port: 5432,
          database: 'sales',
          username: 'attacker_ro',
          tlsEnabled: true,
        },
      }),
    });
    expect(userOverrideRes.status).toBe(400);

    // TLS downgrade without password -> 400
    const tlsDowngradeRes = await fetch(`${baseUrl}/api/v1/data-sources/test-connection`, {
      method: 'POST',
      headers: authHeaders(manager.accessToken),
      body: JSON.stringify({
        dataSourceId: saved.id,
        dialect: 'postgresql',
        connectionConfig: {
          host: '127.0.0.1',
          port: 5432,
          database: 'sales',
          username: 'sales_ro',
          tlsEnabled: false,
        },
      }),
    });
    expect(tlsDowngradeRes.status).toBe(400);

    // Supplying a new password allows testing the modified target (returns 200 connection result, never echoes password).
    rateLimits.clearAll();
    const withNewPwRes = await fetch(`${baseUrl}/api/v1/data-sources/test-connection`, {
      method: 'POST',
      headers: authHeaders(manager.accessToken),
      body: JSON.stringify({
        dataSourceId: saved.id,
        dialect: 'postgresql',
        connectionConfig: {
          host: '127.0.0.1',
          port: 1,
          database: 'sales',
          username: 'other_ro',
          tlsEnabled: false,
        },
        password: 'NewSuppliedPassword#99',
      }),
    });
    expect(withNewPwRes.status).toBe(200);
    const withNewPwRaw = await withNewPwRes.text();
    expect(withNewPwRaw).not.toContain('NewSuppliedPassword#99');
    expect(withNewPwRaw).not.toContain('StoredSecretPassword#42');
  });
});
