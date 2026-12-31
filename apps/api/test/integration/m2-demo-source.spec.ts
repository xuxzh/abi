import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BUILTIN_ROLE_PERMISSIONS,
  DemoSourceProvisionResponseSchema,
  DemoSourceRemoveResponseSchema,
  RawSchemaWithScopeResponseSchema,
} from '@abi/shared';
import { RequestMethod, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import cookieParser from 'cookie-parser';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AppModule } from '../../src/app.module.js';
import { CLOCK, type Clock } from '../../src/core/clock/clock.js';
import { APP_CONFIG, type AppConfig, type DemoDbConfig } from '../../src/core/config/app-config.js';
import { applyMigrations } from '../../src/core/database/migration-runner.js';
import { requestContextMiddleware } from '../../src/core/http/request-context.middleware.js';
import { DNS_LOOKUP, type DnsLookup } from '../../src/data/connection-security-guard.service.js';
import { PasswordService } from '../../src/identity/password.service.js';
import { RateLimitService } from '../../src/identity/rate-limit.service.js';

const { Pool, Client } = pg;
const TEST_DB_URL = process.env.ABI_TEST_DB_URL?.trim();
if (!TEST_DB_URL) {
  throw new Error(
    'ABI_TEST_DB_URL must be explicitly set to an isolated PostgreSQL 18 test database.',
  );
}
const DB_URL: string = TEST_DB_URL;

function resolveDemoDbFromEnv(): DemoDbConfig {
  const host = process.env.DEMO_DB_HOST?.trim();
  const port = Number.parseInt(process.env.DEMO_DB_PORT?.trim() ?? '', 10);
  const database = process.env.DEMO_DB_NAME?.trim();
  const ownerUser = process.env.DEMO_OWNER_USER?.trim();
  const ownerPassword = process.env.DEMO_OWNER_PASSWORD?.trim();
  const roUser = process.env.DEMO_RO_USER?.trim();
  const roPassword = process.env.DEMO_RO_PASSWORD?.trim();
  if (!host || !Number.isInteger(port) || !database || !ownerUser || !ownerPassword || !roUser || !roPassword) {
    throw new Error(
      'DEMO_DB_* environment variables must be set (run via scripts/with-ephemeral-pg.mjs).',
    );
  }
  return { host, port, database, ownerUser, ownerPassword, roUser, roPassword };
}

const DEMO_DB = resolveDemoDbFromEnv();
const PLATFORM_DB_TARGET = new URL(DB_URL);
const PLATFORM_DB_NAME = decodeURIComponent(PLATFORM_DB_TARGET.pathname.replace(/^\/+/, ''));

const API_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const MIGRATIONS_DIR = resolve(API_ROOT, 'src/core/database/migrations');
const ADMIN_ROLE_ID = 'a1b00000-0000-4000-8000-000000000001';

describe('M2-7 isolated Demo Source dual-role PG 18 & lifecycle (real PG 18)', () => {
  let adminPool: pg.Pool;
  let storageDir: string;
  let app: INestApplication;
  let baseUrl: string;
  let passwords: PasswordService;
  let rateLimits: RateLimitService;

  const currentNow = new Date('2026-12-31T12:00:00.000Z');
  const testClock: Clock = { now: () => currentNow };

  const stubDnsLookup: DnsLookup = async (hostname: string) => {
    if (hostname === '127.0.0.1') return [{ address: '127.0.0.1', family: 4 }];
    return [{ address: '10.20.30.40', family: 4 }];
  };

  function makeConfig(): AppConfig {
    return {
      nodeEnv: 'test',
      port: 0,
      host: '127.0.0.1',
      platformDbUrl: DB_URL,
      platformDbPoolMax: 6,
      jwtSecret: 'm2-t7-integration-jwt-secret-32-chars!!',
      dataSourceSecretKey: Buffer.alloc(32, 27).toString('base64'),
      bootstrapAdminToken: 'bootstrap-secret-token-for-m2-t7-tests-64-chars-abcdef0123456789',
      accessTokenTtlSeconds: 900,
      authRateLimitEnabled: true,
      authRateLimitWindowSeconds: 60,
      authRateLimitMaxAttempts: 20,
      storagePath: storageDir,
      sandboxStatus: 'placeholder',
      modelConfigured: false,
      dmdbModulePath: null,
      demoDb: DEMO_DB,
    };
  }

  async function resetState(): Promise<void> {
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

  async function createUserAndLogin(
    username: string,
    opts: { admin?: boolean; permissions?: string[] } = {},
  ): Promise<{ userId: string; accessToken: string }> {
    const password = 'ValidPassword#123';
    const hash = await passwords.hashPassword(password);
    const userRes = await adminPool.query<{ id: string }>(
      `INSERT INTO abi_user (username, display_name, password_hash, status)
       VALUES ($1, $2, $3, 'active')
       RETURNING id`,
      [username, username, hash],
    );
    const userId = userRes.rows[0]!.id;

    if (opts.admin) {
      await adminPool.query(
        'INSERT INTO abi_role_member (user_id, role_id) VALUES ($1, $2)',
        [userId, ADMIN_ROLE_ID],
      );
    } else if (opts.permissions && opts.permissions.length > 0) {
      const roleCode = `role_${username}`;
      const roleRes = await adminPool.query<{ id: string }>(
        `INSERT INTO abi_role (code, name, is_builtin) VALUES ($1, $2, false) RETURNING id`,
        [roleCode, roleCode],
      );
      const roleId = roleRes.rows[0]!.id;
      for (const perm of opts.permissions) {
        await adminPool.query(
          'INSERT INTO abi_role_permission (role_id, permission_code) VALUES ($1, $2)',
          [roleId, perm],
        );
      }
      await adminPool.query(
        'INSERT INTO abi_role_member (user_id, role_id) VALUES ($1, $2)',
        [userId, roleId],
      );
    }

    const loginRes = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
    expect(loginRes.status).toBe(200);
    const loginBody = (await loginRes.json()) as { data: { accessToken: string } };
    return { userId, accessToken: loginBody.data.accessToken };
  }

  beforeAll(async () => {
    storageDir = mkdtempSync(join(tmpdir(), 'abi-m2-t7-'));
    adminPool = new Pool({ connectionString: DB_URL });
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
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    baseUrl = `http://127.0.0.1:${port}`;

    passwords = moduleRef.get(PasswordService);
    rateLimits = moduleRef.get(RateLimitService);
  });

  beforeEach(async () => {
    await resetState();
  });

  afterAll(async () => {
    if (app) await app.close();
    if (adminPool) await adminPool.end();
    if (storageDir) rmSync(storageDir, { recursive: true, force: true });
  });

  it('enforces dual-role PG 18 isolation: demo roles cannot connect to platform DB, and abi_demo_ro is read-only on abi_demo', async () => {
    const admin = await createUserAndLogin('iso_admin', { admin: true });

    const provRes = await fetch(`${baseUrl}/api/v1/data-sources/demo/provision`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${admin.accessToken}` },
    });
    expect(provRes.status).toBe(200);

    // 1. abi_demo_ro can read synthetic tables in abi_demo
    const roClient = new Client({
      host: DEMO_DB.host,
      port: DEMO_DB.port,
      database: DEMO_DB.database,
      user: DEMO_DB.roUser,
      password: DEMO_DB.roPassword,
    });
    await roClient.connect();
    try {
      const res = await roClient.query<{ cnt: string }>('SELECT COUNT(*)::text AS cnt FROM public.customers');
      expect(res.rows[0]?.cnt).toBe('12');

      // 2. abi_demo_ro cannot write to abi_demo (INSERT / CREATE / DROP rejected by PG)
      await expect(
        roClient.query(
          "INSERT INTO public.products (id, product_code, name, category, unit_price, active) VALUES (999, 'X', 'Bad', 'x', 1.00, true)",
        ),
      ).rejects.toThrow(/permission denied/i);
      await expect(roClient.query('CREATE TABLE public.should_fail (id int)')).rejects.toThrow(
        /permission denied/i,
      );
      await expect(roClient.query('DROP TABLE public.orders')).rejects.toThrow(
        /must be owner|permission denied/i,
      );
    } finally {
      await roClient.end();
    }

    // 3. abi_demo_ro CANNOT connect to platform DB
    const roPlatformClient = new Client({
      host: DEMO_DB.host,
      port: DEMO_DB.port,
      database: PLATFORM_DB_NAME,
      user: DEMO_DB.roUser,
      password: DEMO_DB.roPassword,
    });
    await expect(roPlatformClient.connect()).rejects.toThrow(/permission denied/i);
    await roPlatformClient.end().catch(() => undefined);

    // 4. abi_demo_owner CANNOT connect to platform DB
    const ownerPlatformClient = new Client({
      host: DEMO_DB.host,
      port: DEMO_DB.port,
      database: PLATFORM_DB_NAME,
      user: DEMO_DB.ownerUser,
      password: DEMO_DB.ownerPassword,
    });
    await expect(ownerPlatformClient.connect()).rejects.toThrow(/permission denied/i);
    await ownerPlatformClient.end().catch(() => undefined);

    // 5. Neither demo role nor abi_app has superuser / createdb / createrole / replication escalation
    const roleFlags = await adminPool.query<{
      rolname: string;
      rolsuper: boolean;
      rolcreatedb: boolean;
      rolcreaterole: boolean;
      rolreplication: boolean;
    }>(
      `SELECT rolname, rolsuper, rolcreatedb, rolcreaterole, rolreplication
       FROM pg_roles
       WHERE rolname = ANY($1::text[])
       ORDER BY rolname ASC`,
      [['abi_app', DEMO_DB.ownerUser, DEMO_DB.roUser]],
    );
    expect(roleFlags.rows).toEqual([
      {
        rolname: 'abi_app',
        rolsuper: false,
        rolcreatedb: false,
        rolcreaterole: false,
        rolreplication: false,
      },
      {
        rolname: DEMO_DB.ownerUser,
        rolsuper: false,
        rolcreatedb: false,
        rolcreaterole: false,
        rolreplication: false,
      },
      {
        rolname: DEMO_DB.roUser,
        rolsuper: false,
        rolcreatedb: false,
        rolcreaterole: false,
        rolreplication: false,
      },
    ]);
  });

  it('provisions deterministic synthetic data, excludes customers.{phone,email,address} from Approved Scope, does not leak credentials, and preserves unrelated platform state on rebuild/remove', async () => {
    const admin = await createUserAndLogin('demo_admin', { admin: true });
    const analyst = await createUserAndLogin('demo_analyst', {
      permissions: ['data_source.use', 'sql_workbench.use'],
    });
    const viewerOnly = await createUserAndLogin('demo_viewer', {
      permissions: [...BUILTIN_ROLE_PERMISSIONS.viewer],
    });

    // Unauthorized caller (no data_source.manage) is rejected
    const deniedRes = await fetch(`${baseUrl}/api/v1/data-sources/demo/provision`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${viewerOnly.accessToken}` },
    });
    expect(deniedRes.status).toBe(403);

    // Create a real external Data Source & custom role & extra resource grant
    const realDsRes = await fetch(`${baseUrl}/api/v1/data-sources`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${admin.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        name: 'Real Business PG',
        dialect: 'postgresql',
        connectionConfig: {
          host: '10.20.30.40',
          port: 5432,
          database: 'real_sales',
          username: 'real_ro',
        },
        password: 'RealPassword#999',
      }),
    });
    expect(realDsRes.status).toBe(201);
    const realDsBody = (await realDsRes.json()) as { data: { id: string } };
    const realDsId = realDsBody.data.id;

    // Grant analyst use on the real data source
    const grantRealRes = await fetch(`${baseUrl}/api/v1/resource-grants`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${admin.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        subjectType: 'user',
        subjectId: analyst.userId,
        resourceKind: 'data_source',
        resourceId: realDsId,
        action: 'use',
      }),
    });
    expect(grantRealRes.status).toBe(201);

    // Snapshot unrelated state before provision
    const beforeUsers = await adminPool.query('SELECT id, username FROM abi_user ORDER BY id');
    const beforeRoles = await adminPool.query('SELECT id, code FROM abi_role ORDER BY id');

    // Provision Demo Source
    const provText = await fetch(`${baseUrl}/api/v1/data-sources/demo/provision`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${admin.accessToken}` },
    }).then(async (res) => {
      expect(res.status).toBe(200);
      return res.text();
    });
    expect(provText).not.toContain(DEMO_DB.ownerPassword);
    expect(provText).not.toContain(DEMO_DB.roPassword);

    const provParsed = DemoSourceProvisionResponseSchema.parse(
      (JSON.parse(provText) as { data: unknown }).data,
    );
    expect(provParsed.created).toBe(true);
    expect(provParsed.rebuilt).toBe(false);
    expect(provParsed.tableCount).toBe(4);
    expect(provParsed.excludedSensitiveColumnCount).toBe(3);
    expect(provParsed.dataSource.isDemo).toBe(true);
    expect(provParsed.dataSource.hasPassword).toBe(true);
    expect(provParsed.dataSource.canManage).toBe(true);
    // Strict no-bypass rule: creator gets `manage` grant ONLY, not `use`.
    expect(provParsed.dataSource.canUse).toBe(false);

    const demoId = provParsed.dataSource.id;

    // Verify raw schema & approved scope exclude customers.{phone,email,address}
    const rawRes = await fetch(`${baseUrl}/api/v1/data-sources/${demoId}/schema/raw`, {
      headers: { Authorization: `Bearer ${admin.accessToken}` },
    });
    expect(rawRes.status).toBe(200);
    const rawData = RawSchemaWithScopeResponseSchema.parse(
      ((await rawRes.json()) as { data: unknown }).data,
    );
    expect(rawData.snapshot?.tables.map((t) => t.name).sort()).toEqual([
      'customers',
      'order_items',
      'orders',
      'products',
    ]);
    const approvedCols = new Set(
      rawData.approvedColumns.map((entry) => `${entry.table}.${entry.column}`),
    );
    expect(approvedCols.has('customers.phone')).toBe(false);
    expect(approvedCols.has('customers.email')).toBe(false);
    expect(approvedCols.has('customers.address')).toBe(false);
    expect(approvedCols.has('customers.full_name')).toBe(true);
    expect(approvedCols.has('orders.total_amount')).toBe(true);

    // Grant analyst `use` on demo source so removal must cascade-revoke it
    const grantDemoRes = await fetch(`${baseUrl}/api/v1/resource-grants`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${admin.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        subjectType: 'user',
        subjectId: analyst.userId,
        resourceKind: 'data_source',
        resourceId: demoId,
        action: 'use',
      }),
    });
    expect(grantDemoRes.status).toBe(201);

    // Mutate demo DB via owner and rebuild -> deterministic rows restored
    const ownerClient = new Client({
      host: DEMO_DB.host,
      port: DEMO_DB.port,
      database: DEMO_DB.database,
      user: DEMO_DB.ownerUser,
      password: DEMO_DB.ownerPassword,
    });
    await ownerClient.connect();
    try {
      await ownerClient.query('DELETE FROM public.order_items');
    } finally {
      await ownerClient.end();
    }

    const rebuildRes = await fetch(`${baseUrl}/api/v1/data-sources/demo/provision`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${admin.accessToken}` },
    });
    expect(rebuildRes.status).toBe(200);
    const rebuildParsed = DemoSourceProvisionResponseSchema.parse(
      ((await rebuildRes.json()) as { data: unknown }).data,
    );
    expect(rebuildParsed.created).toBe(false);
    expect(rebuildParsed.rebuilt).toBe(true);
    expect(rebuildParsed.dataSource.id).toBe(demoId);

    // Check order_items restored
    const roClient = new Client({
      host: DEMO_DB.host,
      port: DEMO_DB.port,
      database: DEMO_DB.database,
      user: DEMO_DB.roUser,
      password: DEMO_DB.roPassword,
    });
    await roClient.connect();
    try {
      const cnt = await roClient.query<{ cnt: string }>('SELECT COUNT(*)::text AS cnt FROM public.order_items');
      expect(Number(cnt.rows[0]?.cnt)).toBeGreaterThanOrEqual(36);
    } finally {
      await roClient.end();
    }

    // Remove Demo Source -> cascades revoke of demo grants, drops demo tables
    const removeText = await fetch(`${baseUrl}/api/v1/data-sources/demo`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${admin.accessToken}` },
    }).then(async (res) => {
      expect(res.status).toBe(200);
      return res.text();
    });
    expect(removeText).not.toContain(DEMO_DB.ownerPassword);
    expect(removeText).not.toContain(DEMO_DB.roPassword);

    const removeParsed = DemoSourceRemoveResponseSchema.parse(
      (JSON.parse(removeText) as { data: unknown }).data,
    );
    expect(removeParsed.removed).toBe(true);
    expect(removeParsed.dataSourceId).toBe(demoId);
    // admin manage grant + analyst use grant both revoked
    expect(removeParsed.revokedGrantCount).toBe(2);
    expect(removeParsed.tablesDropped).toBe(4);

    // Second remove is cleanly idempotent
    const removeAgainRes = await fetch(`${baseUrl}/api/v1/data-sources/demo`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${admin.accessToken}` },
    });
    expect(removeAgainRes.status).toBe(200);
    const removeAgainParsed = DemoSourceRemoveResponseSchema.parse(
      ((await removeAgainRes.json()) as { data: unknown }).data,
    );
    expect(removeAgainParsed.removed).toBe(false);
    expect(removeAgainParsed.dataSourceId).toBeNull();

    // Unrelated users, roles, real data source, and real data source grants are completely untouched
    const afterUsers = await adminPool.query('SELECT id, username FROM abi_user ORDER BY id');
    const afterRoles = await adminPool.query('SELECT id, code FROM abi_role ORDER BY id');
    expect(afterUsers.rows).toEqual(beforeUsers.rows);
    expect(afterRoles.rows).toEqual(beforeRoles.rows);

    const realDsCheck = await adminPool.query('SELECT id FROM abi_data_source WHERE id = $1', [
      realDsId,
    ]);
    expect(realDsCheck.rows).toHaveLength(1);

    const realGrantCheck = await adminPool.query(
      `SELECT id FROM abi_resource_grant
       WHERE resource_kind = 'data_source' AND resource_id = $1 AND revoked_at IS NULL`,
      [realDsId],
    );
    expect(realGrantCheck.rows).toHaveLength(2); // admin manage + analyst use

    // Operation Audit recorded enable, rebuild, remove, and denied attempt with zero secret echo
    const auditRows = await adminPool.query<{
      action: string;
      outcome: string;
      detail: Record<string, unknown>;
    }>(
      `SELECT action, outcome, detail
       FROM abi_operation_audit_log
       WHERE action IN ('data_source.demo_provision', 'data_source.demo_remove')
       ORDER BY occurred_at ASC`,
    );
    const serializedAudit = JSON.stringify(auditRows.rows);
    expect(serializedAudit).not.toContain(DEMO_DB.ownerPassword);
    expect(serializedAudit).not.toContain(DEMO_DB.roPassword);
    expect(auditRows.rows.some((r) => r.action === 'data_source.demo_provision' && r.outcome === 'allowed' && r.detail.mode === 'enable')).toBe(true);
    expect(auditRows.rows.some((r) => r.action === 'data_source.demo_provision' && r.outcome === 'allowed' && r.detail.mode === 'rebuild')).toBe(true);
    expect(auditRows.rows.some((r) => r.action === 'data_source.demo_remove' && r.outcome === 'allowed')).toBe(true);
  });
});
