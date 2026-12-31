import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DialectListResponseSchema } from '@abi/shared';
import { RequestMethod, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import cookieParser from 'cookie-parser';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AppModule } from '../../src/app.module.js';
import { CLOCK, type Clock } from '../../src/core/clock/clock.js';
import { APP_CONFIG, type AppConfig } from '../../src/core/config/app-config.js';
import { applyMigrations, getMigrationStatus } from '../../src/core/database/migration-runner.js';
import { requestContextMiddleware } from '../../src/core/http/request-context.middleware.js';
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
const VIEWER_ROLE_ID = 'a1b00000-0000-4000-8000-000000000003';

describe('M2-1 database baseline, constraints, and dialects endpoint (real PG 18)', () => {
  let adminPool: pg.Pool;
  let storageDir: string;
  let app: INestApplication;
  let baseUrl: string;
  let passwords: PasswordService;

  const fixedNow = new Date('2026-12-31T12:00:00.000Z');
  const testClock: Clock = { now: () => fixedNow };

  function makeConfig(): AppConfig {
    return {
      nodeEnv: 'test',
      port: 0,
      host: '127.0.0.1',
      platformDbUrl: DB_URL,
      platformDbPoolMax: 6,
      jwtSecret: 'm2-t1-integration-jwt-secret-32-chars!!',
      dataSourceSecretKey: Buffer.alloc(32, 11).toString('base64'),
      bootstrapAdminToken: 'bootstrap-secret-token-for-m2-t1-tests-64-chars-abcdef0123456789',
      accessTokenTtlSeconds: 900,
      authRateLimitEnabled: false,
      authRateLimitWindowSeconds: 300,
      authRateLimitMaxAttempts: 50,
      storagePath: storageDir,
      sandboxStatus: 'placeholder',
      modelConfigured: false,
      dmdbModulePath: null,
    };
  }

  async function resetState(): Promise<void> {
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
    password: string;
    permissions: string[];
  }): Promise<{ userId: string; accessToken: string }> {
    const hash = await passwords.hashPassword(params.password);
    const userRes = await adminPool.query<{ id: string }>(
      `INSERT INTO abi_user (username, display_name, password_hash, status)
       VALUES ($1, $1, $2, 'active')
       RETURNING id`,
      [params.username, hash],
    );
    const userId = userRes.rows[0]!.id;

    if (params.permissions.length > 0) {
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
    } else {
      await adminPool.query(
        `INSERT INTO abi_role_member (role_id, user_id) VALUES ($1, $2)`,
        [VIEWER_ROLE_ID, userId],
      );
    }

    const loginRes = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: params.username, password: params.password }),
    });
    expect(loginRes.status).toBe(200);
    const payload = (await loginRes.json()) as { data: { accessToken: string } };
    return { userId, accessToken: payload.data.accessToken };
  }

  beforeAll(async () => {
    storageDir = mkdtempSync(join(tmpdir(), 'abi-m2-t1-'));
    adminPool = new Pool({ connectionString: DB_URL, max: 4 });
    await applyMigrations(adminPool, MIGRATIONS_DIR);
    // Re-run migration to confirm idempotency
    const secondRun = await applyMigrations(adminPool, MIGRATIONS_DIR);
    expect(secondRun.appliedNow).toEqual([]);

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
    const addr = app.getHttpServer().address();
    baseUrl = `http://127.0.0.1:${addr.port}`;
    passwords = app.get(PasswordService);
  });

  afterAll(async () => {
    if (app) await app.close();
    if (adminPool) await adminPool.end();
    if (storageDir) rmSync(storageDir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    await resetState();
  });

  it('creates all four M2 tables, updates schema_baseline to m2, and enforces foreign key / unique constraints', async () => {
    const status = await getMigrationStatus(adminPool, MIGRATIONS_DIR);
    expect(status.pending).toEqual([]);
    expect(status.mismatches).toEqual([]);

    const meta = await adminPool.query<{ schema_baseline: string }>(
      'SELECT schema_baseline FROM abi_instance_meta WHERE id = 1',
    );
    expect(meta.rows[0]?.schema_baseline).toBe('m2');

    // Insert a valid data source and dependent records
    const ds = await adminPool.query<{ id: string }>(
      `INSERT INTO abi_data_source (name, dialect, host, port, database_name, username)
       VALUES ('Orders PG', 'postgresql', '10.0.0.10', 5432, 'orders', 'orders_ro')
       RETURNING id`,
    );
    const dsId = ds.rows[0]!.id;

    // Invalid dialect rejected by CHECK
    await expect(
      adminPool.query(
        `INSERT INTO abi_data_source (name, dialect, host, port, database_name, username)
         VALUES ('Legacy', 'rest_api', '10.0.0.10', 80, 'api', 'ro')`,
      ),
    ).rejects.toThrow();

    // 1:1 secret row
    await adminPool.query(
      `INSERT INTO abi_data_source_secret (data_source_id, secret_kind, key_version, algorithm, iv, auth_tag, ciphertext)
       VALUES ($1, 'database_password', 'v1', 'aes-256-gcm', 'iv', 'tag', 'cipher')`,
      [dsId],
    );
    // Duplicate secret row rejected
    await expect(
      adminPool.query(
        `INSERT INTO abi_data_source_secret (data_source_id, secret_kind, key_version, algorithm, iv, auth_tag, ciphertext)
         VALUES ($1, 'database_password', 'v1', 'aes-256-gcm', 'iv2', 'tag2', 'cipher2')`,
        [dsId],
      ),
    ).rejects.toThrow();

    // Schema snapshot unique per data_source_id
    await adminPool.query(
      `INSERT INTO abi_data_source_schema_snapshot (data_source_id, database_name, schema_fingerprint, status, tables)
       VALUES ($1, 'orders', $2, 'ok', '[]'::jsonb)`,
      [dsId, 'a'.repeat(64)],
    );
    await expect(
      adminPool.query(
        `INSERT INTO abi_data_source_schema_snapshot (data_source_id, database_name, schema_fingerprint, status, tables)
         VALUES ($1, 'orders', $2, 'ok', '[]'::jsonb)`,
        [dsId, 'b'.repeat(64)],
      ),
    ).rejects.toThrow();

    // Explicit approved column unique constraint
    await adminPool.query(
      `INSERT INTO abi_data_source_approved_column (data_source_id, database_name, schema_name, table_name, column_name)
       VALUES ($1, 'orders', 'public', 'invoices', 'id')`,
      [dsId],
    );
    await expect(
      adminPool.query(
        `INSERT INTO abi_data_source_approved_column (data_source_id, database_name, schema_name, table_name, column_name)
         VALUES ($1, 'orders', 'public', 'invoices', 'id')`,
        [dsId],
      ),
    ).rejects.toThrow();

    // Deleting data source cascades secret, snapshot, and approved columns
    await adminPool.query('DELETE FROM abi_data_source WHERE id = $1', [dsId]);
    const leftovers = await adminPool.query<{ c: string }>(
      `SELECT (
        (SELECT count(*) FROM abi_data_source_secret WHERE data_source_id = $1) +
        (SELECT count(*) FROM abi_data_source_schema_snapshot WHERE data_source_id = $1) +
        (SELECT count(*) FROM abi_data_source_approved_column WHERE data_source_id = $1)
      )::text AS c`,
      [dsId],
    );
    expect(leftovers.rows[0]?.c).toBe('0');
  });

  it('enforces auth and OR-permission (data_source.use OR data_source.manage) on GET /api/v1/data-sources/dialects', async () => {
    // Unauthenticated -> 401
    const anonRes = await fetch(`${baseUrl}/api/v1/data-sources/dialects`);
    expect(anonRes.status).toBe(401);

    // Neither permission -> 403 + operation audit
    const viewer = await createUserAndLogin({
      username: 'viewer_nods',
      password: 'Password123!',
      permissions: [],
    });
    const deniedRes = await fetch(`${baseUrl}/api/v1/data-sources/dialects`, {
      headers: { authorization: `Bearer ${viewer.accessToken}` },
    });
    expect(deniedRes.status).toBe(403);
    const deniedBody = (await deniedRes.json()) as { errorCode: string };
    expect(deniedBody.errorCode).toBe('FORBIDDEN');

    const auditRows = await adminPool.query<{ outcome: string; action: string }>(
      `SELECT outcome, action FROM abi_operation_audit_log WHERE actor_user_id = $1`,
      [viewer.userId],
    );
    expect(auditRows.rows.some((r) => r.outcome === 'denied')).toBe(true);

    // Only data_source.use -> 200
    const useOnly = await createUserAndLogin({
      username: 'ds_user',
      password: 'Password123!',
      permissions: ['data_source.use'],
    });
    const useRes = await fetch(`${baseUrl}/api/v1/data-sources/dialects`, {
      headers: { authorization: `Bearer ${useOnly.accessToken}` },
    });
    expect(useRes.status).toBe(200);
    const useJson = (await useRes.json()) as { data: unknown };
    const parsedUse = DialectListResponseSchema.parse(useJson.data);
    expect(parsedUse.dialects.map((d) => d.dialect)).toEqual([
      'postgresql',
      'mysql',
      'mssql',
      'dmdb',
    ]);
    // pg, mysql, and mssql are installed; dmdb is absent so must truthfully report unavailable
    expect(parsedUse.dialects.find((d) => d.dialect === 'postgresql')?.available).toBe(true);
    expect(parsedUse.dialects.find((d) => d.dialect === 'mysql')?.available).toBe(true);
    expect(parsedUse.dialects.find((d) => d.dialect === 'mssql')?.available).toBe(true);
    const dmdb = parsedUse.dialects.find((d) => d.dialect === 'dmdb')!;
    expect(dmdb.available).toBe(false);
    expect(dmdb.reasonCode).toBe('DRIVER_NOT_INSTALLED');
    expect(dmdb.supports.serverSideCancel).toBe(false);

    // Only data_source.manage -> 200
    const manageOnly = await createUserAndLogin({
      username: 'ds_manager',
      password: 'Password123!',
      permissions: ['data_source.manage'],
    });
    const manageRes = await fetch(`${baseUrl}/api/v1/data-sources/dialects`, {
      headers: { authorization: `Bearer ${manageOnly.accessToken}` },
    });
    expect(manageRes.status).toBe(200);
  });
});
