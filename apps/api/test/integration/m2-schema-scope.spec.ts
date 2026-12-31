import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ApprovedScopeResponseSchema,
  DataSourceCatalogResponseSchema,
  DataSourceSummarySchema,
  RawSchemaWithScopeResponseSchema,
  SchemaSnapshotSchema,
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

interface ExternalPgContainer {
  containerName: string;
  port: number;
  adminPool: pg.Pool;
  database: string;
  roUser: string;
  roPassword: string;
  stop: () => Promise<void>;
}

function startExternalPgContainer(): ExternalPgContainer {
  const containerName = `abi-m2-t5-bizpg-${process.pid}-${randomBytes(4).toString('hex')}`;
  const superPassword = randomBytes(12).toString('hex');
  const roPassword = randomBytes(12).toString('hex');
  const database = 'biz_db';
  const roUser = 'biz_ro';

  const run = spawnSync(
    'docker',
    [
      'run',
      '-d',
      '--name',
      containerName,
      '-e',
      `POSTGRES_DB=${database}`,
      '-e',
      'POSTGRES_USER=postgres',
      '-e',
      `POSTGRES_PASSWORD=${superPassword}`,
      '-p',
      '127.0.0.1::5432',
      'postgres:18',
    ],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  );
  if (run.status !== 0) {
    throw new Error(`Failed to start external biz PG container: ${run.stderr.trim()}`);
  }

  const cleanup = () => {
    spawnSync('docker', ['rm', '-f', containerName], { stdio: 'ignore' });
  };

  try {
    const deadline = Date.now() + 30_000;
    let ready = false;
    while (Date.now() < deadline) {
      const check = spawnSync(
        'docker',
        [
          'exec',
          '-e',
          `PGPASSWORD=${superPassword}`,
          containerName,
          'psql',
          '-h',
          '127.0.0.1',
          '-U',
          'postgres',
          '-d',
          database,
          '-v',
          'ON_ERROR_STOP=1',
          '-tAc',
          'SELECT 1',
        ],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
      );
      if (check.status === 0 && check.stdout.trim() === '1') {
        ready = true;
        break;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
    }
    if (!ready) {
      throw new Error(`Timed out waiting for external biz PG container ${containerName}`);
    }

    const portRes = spawnSync('docker', ['port', containerName, '5432/tcp'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const match = portRes.stdout.trim().match(/:(\d+)$/m);
    if (!match) {
      throw new Error(`Could not resolve port for ${containerName}: ${portRes.stdout.trim()}`);
    }
    const port = Number(match[1]);

    const adminPool = new Pool({
      host: '127.0.0.1',
      port,
      database,
      user: 'postgres',
      password: superPassword,
      max: 3,
    });

    return {
      containerName,
      port,
      adminPool,
      database,
      roUser,
      roPassword,
      stop: async () => {
        await adminPool.end().catch(() => undefined);
        cleanup();
      },
    };
  } catch (err) {
    cleanup();
    throw err;
  }
}

describe('M2-5 schema snapshot, approved scope, drift detection, and catalog isolation (real PG 18)', () => {
  let adminPool: pg.Pool;
  let bizPg: ExternalPgContainer;
  let storageDir: string;
  let app: INestApplication;
  let baseUrl: string;
  let passwords: PasswordService;
  let rateLimits: RateLimitService;

  let currentNow = new Date('2026-12-31T14:00:00.000Z');
  const testClock: Clock = { now: () => currentNow };

  function makeConfig(): AppConfig {
    return {
      nodeEnv: 'test',
      port: 0,
      host: '127.0.0.1',
      platformDbUrl: DB_URL,
      platformDbPoolMax: 6,
      jwtSecret: 'm2-t5-integration-jwt-secret-32-chars!!',
      dataSourceSecretKey: Buffer.alloc(32, 25).toString('base64'),
      bootstrapAdminToken: 'bootstrap-secret-token-for-m2-t5-tests-64-chars-abcdef0123456789',
      accessTokenTtlSeconds: 900,
      authRateLimitEnabled: false,
      authRateLimitWindowSeconds: 60,
      authRateLimitMaxAttempts: 100,
      storagePath: storageDir,
      sandboxStatus: 'placeholder',
      modelConfigured: false,
      dmdbModulePath: null,
    };
  }

  async function resetBizDatabase(): Promise<void> {
    await bizPg.adminPool.query(`
      DROP TABLE IF EXISTS public.orders CASCADE;
      DROP TABLE IF EXISTS public.customers CASCADE;
      DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${bizPg.roUser}') THEN
          CREATE ROLE ${bizPg.roUser} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD '${bizPg.roPassword}';
        END IF;
      END $$;
      CREATE TABLE public.orders (
        id BIGINT PRIMARY KEY,
        amount NUMERIC(18, 2) NOT NULL,
        legacy_note TEXT,
        customer_email VARCHAR(255)
      );
      COMMENT ON COLUMN public.orders.amount IS 'Order gross amount';
      CREATE TABLE public.customers (
        id BIGINT PRIMARY KEY,
        full_name VARCHAR(120) NOT NULL,
        phone VARCHAR(32)
      );
      GRANT USAGE ON SCHEMA public TO ${bizPg.roUser};
      GRANT SELECT ON ALL TABLES IN SCHEMA public TO ${bizPg.roUser};
      ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO ${bizPg.roUser};
    `);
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
        [`role_${params.username}_${randomBytes(3).toString('hex')}`],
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
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: params.username, password }),
    });
    expect(loginRes.status).toBe(200);
    const loginJson = (await loginRes.json()) as { data: { accessToken: string } };
    return { userId, accessToken: loginJson.data.accessToken };
  }

  async function apiRequest(
    path: string,
    token: string,
    init?: RequestInit,
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    const res = await fetch(`${baseUrl}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
        ...(init?.headers ?? {}),
      },
    });
    const body = (await res.json()) as Record<string, unknown>;
    return { status: res.status, body };
  }

  async function createBizDataSource(adminToken: string) {
    const res = await apiRequest('/api/v1/data-sources', adminToken, {
      method: 'POST',
      body: JSON.stringify({
        name: 'External Biz PG',
        dialect: 'postgresql',
        connectionConfig: {
          host: '127.0.0.1',
          port: bizPg.port,
          database: bizPg.database,
          username: bizPg.roUser,
          tlsEnabled: false,
          tlsAllowSelfSigned: false,
          connectTimeoutMs: 5000,
          poolMax: 2,
        },
        password: bizPg.roPassword,
      }),
    });
    expect(res.status).toBe(201);
    return DataSourceSummarySchema.parse(res.body.data);
  }

  beforeAll(async () => {
    storageDir = mkdtempSync(join(tmpdir(), 'abi-m2-t5-'));
    adminPool = new Pool({ connectionString: DB_URL, max: 4 });
    await applyMigrations(adminPool, MIGRATIONS_DIR);

    bizPg = startExternalPgContainer();
    await resetBizDatabase();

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
    rateLimits = app.get(RateLimitService);
  }, 60_000);

  afterAll(async () => {
    if (app) await app.close();
    if (bizPg) await bizPg.stop();
    if (adminPool) await adminPool.end();
    if (storageDir) rmSync(storageDir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    // Only reset tables; keep pool manager live so subsequent tests can connect cleanly.
    currentNow = new Date('2026-12-31T14:00:00.000Z');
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
    await resetBizDatabase();
  });

  it('syncs snapshot with empty initial approved scope & catalog, enforces ADD/DROP drift detection, and isolates catalog access', async () => {
    const admin = await createUserAndLogin({
      username: 'schema_admin',
      builtinRoleId: ADMIN_ROLE_ID,
    });
    const manageOnlyUser = await createUserAndLogin({
      username: 'manage_only',
      permissions: ['data_source.manage'],
    });
    const analyst = await createUserAndLogin({
      username: 'bi_analyst',
      permissions: ['data_source.use'],
    });

    const ds = await createBizDataSource(admin.accessToken);

    // Grant analyst explicit `use` access on this source
    const grantRes = await apiRequest('/api/v1/resource-grants', admin.accessToken, {
      method: 'POST',
      body: JSON.stringify({
        subjectType: 'user',
        subjectId: analyst.userId,
        resourceKind: 'data_source',
        resourceId: ds.id,
        action: 'use',
      }),
    });
    expect(grantRes.status).toBe(201);
    const analystGrantId = (grantRes.body.data as { id: string }).id;

    // 1. Sync schema snapshot from real external PG 18
    const sync1 = await apiRequest(
      `/api/v1/data-sources/${ds.id}/sync-schema`,
      admin.accessToken,
      { method: 'POST' },
    );
    expect(sync1.status).toBe(200);
    const snapshot1 = SchemaSnapshotSchema.parse(sync1.body.data);
    expect(snapshot1.database).toBe('biz_db');
    expect(snapshot1.tables.map((t) => `${t.schema}.${t.name}`)).toEqual([
      'public.customers',
      'public.orders',
    ]);
    const ordersTable = snapshot1.tables.find((t) => t.name === 'orders')!;
    expect(ordersTable.columns.find((c) => c.name === 'amount')?.comment).toBe(
      'Order gross amount',
    );
    expect(ordersTable.columns.find((c) => c.name === 'customer_email')?.isSensitive).toBe(true);

    // Initial approved scope is empty
    const scopeInitial = await apiRequest(
      `/api/v1/data-sources/${ds.id}/approved-scope`,
      admin.accessToken,
    );
    expect(scopeInitial.status).toBe(200);
    expect(ApprovedScopeResponseSchema.parse(scopeInitial.body.data).entries).toEqual([]);

    // Consumer catalog is empty before approval
    const catalogEmpty = await apiRequest(
      `/api/v1/data-sources/${ds.id}/catalog`,
      analyst.accessToken,
    );
    expect(catalogEmpty.status).toBe(200);
    expect(DataSourceCatalogResponseSchema.parse(catalogEmpty.body.data).tables).toEqual([]);

    // 2. Manage-only admin (even creator with `data_source.use` function perm, NO `use` grant) gets 403 + denied audit on /catalog
    const adminCatalogDenied = await apiRequest(
      `/api/v1/data-sources/${ds.id}/catalog`,
      admin.accessToken,
    );
    expect(adminCatalogDenied.status).toBe(403);

    const manageOnlyCatalogDenied = await apiRequest(
      `/api/v1/data-sources/${ds.id}/catalog`,
      manageOnlyUser.accessToken,
    );
    expect(manageOnlyCatalogDenied.status).toBe(403);

    const deniedAudits = await adminPool.query<{ action: string; actor_user_id: string }>(
      `SELECT action, actor_user_id FROM abi_operation_audit_log WHERE outcome = 'denied'`,
    );
    expect(deniedAudits.rows.some((r) => r.actor_user_id === admin.userId)).toBe(true);
    expect(deniedAudits.rows.some((r) => r.actor_user_id === manageOnlyUser.userId)).toBe(true);

    // Analyst (use-only) cannot hit management endpoints
    expect(
      (
        await apiRequest(`/api/v1/data-sources/${ds.id}/schema/raw`, analyst.accessToken)
      ).status,
    ).toBe(403);
    expect(
      (
        await apiRequest(`/api/v1/data-sources/${ds.id}/approved-scope`, analyst.accessToken)
      ).status,
    ).toBe(403);

    // 3. Reject wildcard and unknown columns
    const wildcardRes = await apiRequest(
      `/api/v1/data-sources/${ds.id}/approved-scope`,
      admin.accessToken,
      {
        method: 'PUT',
        body: JSON.stringify({
          columns: [
            { database: 'biz_db', schema: 'public', table: 'orders', column: '*' },
          ],
        }),
      },
    );
    expect(wildcardRes.status).toBe(400);

    const unknownRes = await apiRequest(
      `/api/v1/data-sources/${ds.id}/approved-scope`,
      admin.accessToken,
      {
        method: 'PUT',
        body: JSON.stringify({
          columns: [
            { database: 'biz_db', schema: 'public', table: 'orders', column: 'ghost_col' },
          ],
        }),
      },
    );
    expect(unknownRes.status).toBe(400);

    // Save explicit columns (id, amount, legacy_note) — customer_email stays excluded
    const saveRes = await apiRequest(
      `/api/v1/data-sources/${ds.id}/approved-scope`,
      admin.accessToken,
      {
        method: 'PUT',
        body: JSON.stringify({
          columns: [
            { database: 'biz_db', schema: 'public', table: 'orders', column: 'id' },
            { database: 'biz_db', schema: 'public', table: 'orders', column: 'amount' },
            { database: 'biz_db', schema: 'public', table: 'orders', column: 'legacy_note' },
          ],
        }),
      },
    );
    expect(saveRes.status).toBe(200);
    const savedScope = ApprovedScopeResponseSchema.parse(saveRes.body.data);
    expect(savedScope.entries.map((e) => e.column)).toEqual(['amount', 'id', 'legacy_note']);

    const catalogAfterSave = await apiRequest(
      `/api/v1/data-sources/${ds.id}/catalog`,
      analyst.accessToken,
    );
    expect(catalogAfterSave.status).toBe(200);
    const catalog1 = DataSourceCatalogResponseSchema.parse(catalogAfterSave.body.data);
    expect(catalog1.tables).toHaveLength(1);
    expect(catalog1.tables[0]?.columns.map((c) => c.name)).toEqual([
      'id',
      'amount',
      'legacy_note',
    ]);

    // 4. ALTER TABLE ADD COLUMN on real external PG -> re-sync MUST NOT auto-approve new column
    await bizPg.adminPool.query(
      'ALTER TABLE public.orders ADD COLUMN secret_margin NUMERIC(10, 2)',
    );
    const sync2 = await apiRequest(
      `/api/v1/data-sources/${ds.id}/sync-schema`,
      admin.accessToken,
      { method: 'POST' },
    );
    expect(sync2.status).toBe(200);
    const snapshot2 = SchemaSnapshotSchema.parse(sync2.body.data);
    expect(snapshot2.schemaFingerprint).not.toBe(snapshot1.schemaFingerprint);
    expect(
      snapshot2.tables
        .find((t) => t.name === 'orders')!
        .columns.some((c) => c.name === 'secret_margin'),
    ).toBe(true);

    const catalogAfterAdd = await apiRequest(
      `/api/v1/data-sources/${ds.id}/catalog`,
      analyst.accessToken,
    );
    expect(
      DataSourceCatalogResponseSchema.parse(catalogAfterAdd.body.data).tables[0]?.columns.some(
        (c) => c.name === 'secret_margin',
      ),
    ).toBe(false);

    // 5. ALTER TABLE DROP COLUMN on real external PG -> drifted/missing flagged, NOT silently deleted, hidden from catalog
    await bizPg.adminPool.query('ALTER TABLE public.orders DROP COLUMN legacy_note');
    const sync3 = await apiRequest(
      `/api/v1/data-sources/${ds.id}/sync-schema`,
      admin.accessToken,
      { method: 'POST' },
    );
    expect(sync3.status).toBe(200);

    const rawAfterDrop = await apiRequest(
      `/api/v1/data-sources/${ds.id}/schema/raw`,
      admin.accessToken,
    );
    expect(rawAfterDrop.status).toBe(200);
    const rawParsed = RawSchemaWithScopeResponseSchema.parse(rawAfterDrop.body.data);
    expect(rawParsed.driftedEntries).toHaveLength(1);
    expect(rawParsed.driftedEntries[0]?.column).toBe('legacy_note');
    expect(rawParsed.driftedEntries[0]?.driftStatus).toBe('missing_column');
    expect(
      rawParsed.approvedColumns.some((c) => c.column === 'legacy_note'),
    ).toBe(true);

    const catalogAfterDrop = await apiRequest(
      `/api/v1/data-sources/${ds.id}/catalog`,
      analyst.accessToken,
    );
    expect(
      DataSourceCatalogResponseSchema.parse(catalogAfterDrop.body.data).tables[0]?.columns.map(
        (c) => c.name,
      ),
    ).toEqual(['id', 'amount']);

    // Retaining drifted column while saving is allowed; removing it cleans up drift cleanly
    const retainRes = await apiRequest(
      `/api/v1/data-sources/${ds.id}/approved-scope`,
      admin.accessToken,
      {
        method: 'PUT',
        body: JSON.stringify({
          columns: [
            { database: 'biz_db', schema: 'public', table: 'orders', column: 'id' },
            { database: 'biz_db', schema: 'public', table: 'orders', column: 'amount' },
            { database: 'biz_db', schema: 'public', table: 'orders', column: 'legacy_note' },
          ],
        }),
      },
    );
    expect(retainRes.status).toBe(200);

    const cleanupRes = await apiRequest(
      `/api/v1/data-sources/${ds.id}/approved-scope`,
      admin.accessToken,
      {
        method: 'PUT',
        body: JSON.stringify({
          columns: [
            { database: 'biz_db', schema: 'public', table: 'orders', column: 'id' },
            { database: 'biz_db', schema: 'public', table: 'orders', column: 'amount' },
          ],
        }),
      },
    );
    expect(cleanupRes.status).toBe(200);
    const cleanedRaw = RawSchemaWithScopeResponseSchema.parse(
      (await apiRequest(`/api/v1/data-sources/${ds.id}/schema/raw`, admin.accessToken)).body.data,
    );
    expect(cleanedRaw.driftedEntries).toEqual([]);

    // 6. Revoking `use` grant immediately denies analyst on /catalog
    const revokeRes = await apiRequest(
      `/api/v1/resource-grants/${analystGrantId}/revoke`,
      admin.accessToken,
      {
        method: 'POST',
        body: JSON.stringify({ reason: 'access removed' }),
      },
    );
    expect(revokeRes.status).toBe(200);

    const catalogAfterRevoke = await apiRequest(
      `/api/v1/data-sources/${ds.id}/catalog`,
      analyst.accessToken,
    );
    expect(catalogAfterRevoke.status).toBe(403);

    // 7. Disabling source blocks sync-schema and catalog (while raw schema stays readable for admin)
    const disableRes = await apiRequest(
      `/api/v1/data-sources/${ds.id}/disable`,
      admin.accessToken,
      { method: 'POST' },
    );
    expect(disableRes.status).toBe(200);
    expect(
      (
        await apiRequest(`/api/v1/data-sources/${ds.id}/sync-schema`, admin.accessToken, {
          method: 'POST',
        })
      ).status,
    ).toBe(409);
    expect(
      (await apiRequest(`/api/v1/data-sources/${ds.id}/schema/raw`, admin.accessToken)).status,
    ).toBe(200);

    // Check audit trail contains sync & scope diff entries
    const audits = await adminPool.query<{ action: string; detail: Record<string, unknown> }>(
      `SELECT action, detail FROM abi_operation_audit_log WHERE action IN ('data_source.sync_schema', 'data_source.update_approved_scope') ORDER BY occurred_at ASC, id ASC`,
    );
    expect(audits.rows.filter((r) => r.action === 'data_source.sync_schema').length).toBe(3);
    const scopeAudits = audits.rows.filter((r) => r.action === 'data_source.update_approved_scope');
    expect(scopeAudits.length).toBe(3);
    expect(
      scopeAudits.map((r) => ({
        beforeCount: r.detail.beforeCount,
        afterCount: r.detail.afterCount,
      })),
    ).toContainEqual({ beforeCount: 0, afterCount: 3 });
  });
});
