import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ConfirmSemanticEntriesResponseSchema,
  ConfirmedSemanticCatalogResponseSchema,
  DemoSourceProvisionResponseSchema,
  RawSchemaWithScopeResponseSchema,
  SemanticCatalogManageResponseSchema,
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
  if (
    !host ||
    !Number.isInteger(port) ||
    !database ||
    !ownerUser ||
    !ownerPassword ||
    !roUser ||
    !roPassword
  ) {
    throw new Error(
      'DEMO_DB_* environment variables must be set (run via scripts/with-ephemeral-pg.mjs).',
    );
  }
  return { host, port, database, ownerUser, ownerPassword, roUser, roPassword };
}

const DEMO_DB = resolveDemoDbFromEnv();
const API_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const MIGRATIONS_DIR = resolve(API_ROOT, 'src/core/database/migrations');
const ADMIN_ROLE_ID = 'a1b00000-0000-4000-8000-000000000001';

describe('M4-2 Semantic Catalog, drift联动, and Demo Source seed semantics (real PG 18 + abi_demo)', () => {
  let adminPool: pg.Pool;
  let storageDir: string;
  let app: INestApplication;
  let baseUrl: string;
  let passwords: PasswordService;
  let rateLimits: RateLimitService;

  const currentNow = new Date('2026-12-31T15:00:00.000Z');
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
      jwtSecret: 'm4-t41-integration-jwt-secret-32-chars!!',
      dataSourceSecretKey: Buffer.alloc(32, 41).toString('base64'),
      bootstrapAdminToken: 'bootstrap-secret-token-for-m4-t41-tests-64-chars-abcdef0123456789',
      accessTokenTtlSeconds: 900,
      authRateLimitEnabled: true,
      authRateLimitWindowSeconds: 60,
      authRateLimitMaxAttempts: 50,
      storagePath: storageDir,
      sandboxStatus: 'placeholder',
      modelConfigured: false,
      dmdbModulePath: null,
      demoDb: DEMO_DB,
    };
  }

  async function resetState(): Promise<void> {
    rateLimits.clearAll();
    await adminPool.query('DELETE FROM abi_semantic_table');
    await adminPool.query('DELETE FROM abi_semantic_column');
    await adminPool.query('DELETE FROM abi_semantic_relation');
    await adminPool.query('DELETE FROM abi_semantic_term');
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
    const body = (await loginRes.json()) as { data: { accessToken: string } };
    return { userId, accessToken: body.data.accessToken };
  }

  async function grantDataSourceAccess(
    adminToken: string,
    userId: string,
    dataSourceId: string,
    action: 'use' | 'manage',
  ): Promise<void> {
    const res = await fetch(`${baseUrl}/api/v1/resource-grants`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        subjectType: 'user',
        subjectId: userId,
        resourceKind: 'data_source',
        resourceId: dataSourceId,
        action,
      }),
    });
    expect(res.status).toBe(201);
  }

  async function provisionDemo(adminToken: string) {
    const res = await fetch(`${baseUrl}/api/v1/data-sources/demo/provision`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(res.status).toBe(200);
    return DemoSourceProvisionResponseSchema.parse(
      ((await res.json()) as { data: unknown }).data,
    );
  }

  beforeAll(async () => {
    storageDir = mkdtempSync(join(tmpdir(), 'abi-m4-t41-'));
    adminPool = new Pool({ connectionString: DB_URL });
    const first = await applyMigrations(adminPool, MIGRATIONS_DIR);
    expect(first.appliedNow.some((n) => n.startsWith('0020_')) || first.skippedCount > 0).toBe(true);
    const second = await applyMigrations(adminPool, MIGRATIONS_DIR);
    expect(second.appliedNow).toEqual([]);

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

  it('seeds confirmed Demo Source semantics idempotently, excludes sensitive columns, and cascades delete on remove', async () => {
    const admin = await createUserAndLogin('sem_admin', { admin: true });
    const analyst = await createUserAndLogin('sem_analyst', {
      permissions: ['data_source.use'],
    });

    const prov1 = await provisionDemo(admin.accessToken);
    const demoId = prov1.dataSource.id;
    await grantDataSourceAccess(admin.accessToken, analyst.userId, demoId, 'use');

    // Consumer catalog exposes seeded confirmed semantics immediately
    const catalogRes = await fetch(`${baseUrl}/api/v1/data-sources/${demoId}/semantics/catalog`, {
      headers: { Authorization: `Bearer ${analyst.accessToken}` },
    });
    expect(catalogRes.status).toBe(200);
    const catalog = ConfirmedSemanticCatalogResponseSchema.parse(
      ((await catalogRes.json()) as { data: unknown }).data,
    );
    expect(catalog.tables.map((t) => t.table).sort()).toEqual([
      'customers',
      'order_items',
      'orders',
      'products',
    ]);
    expect(catalog.relations).toHaveLength(3);
    expect(catalog.driftWarnings).toEqual([]);
    expect(catalog.columns.find((c) => c.table === 'orders' && c.column === 'status')?.enumValues.map((e) => e.value).sort()).toEqual(['cancelled', 'completed']);
    expect(catalog.terms.find((t) => t.code === 'valid_order')?.kind).toBe('term');
    const salesMetric = catalog.terms.find((t) => t.code === 'valid_sales_amount');
    expect(salesMetric?.kind).toBe('metric');
    expect(salesMetric?.currencyNote).toMatch(/CNY/);
    expect(salesMetric?.currencyNote).toMatch(/USD/);

    // Excluded sensitive columns absent from both Approved Scope and seeded semantics
    const rawRes = await fetch(`${baseUrl}/api/v1/data-sources/${demoId}/schema/raw`, {
      headers: { Authorization: `Bearer ${admin.accessToken}` },
    });
    const raw = RawSchemaWithScopeResponseSchema.parse(((await rawRes.json()) as { data: unknown }).data);
    const approvedSet = new Set(raw.approvedColumns.map((c) => `${c.table}.${c.column}`));
    expect(approvedSet.has('customers.phone')).toBe(false);
    expect(approvedSet.has('customers.email')).toBe(false);
    expect(approvedSet.has('customers.address')).toBe(false);
    expect(catalog.columns.some((c) => c.table === 'customers' && ['phone', 'email', 'address'].includes(c.column))).toBe(false);

    const manageBefore = SemanticCatalogManageResponseSchema.parse(
      ((await (await fetch(`${baseUrl}/api/v1/data-sources/${demoId}/semantics`, {
        headers: { Authorization: `Bearer ${admin.accessToken}` },
      })).json()) as { data: unknown }).data,
    );
    expect(manageBefore.summary.draftCount).toBe(0);
    expect(manageBefore.summary.driftedCount).toBe(0);
    expect(manageBefore.summary.unapprovedCount).toBe(0);

    // Tamper by deleting one demo term, then rebuild -> restored idempotently with same counts
    const validOrderId = manageBefore.terms.find((t) => t.code === 'valid_order')!.id;
    const delRes = await fetch(`${baseUrl}/api/v1/data-sources/${demoId}/semantics/terms/${validOrderId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${admin.accessToken}` },
    });
    expect(delRes.status).toBe(200);

    const prov2 = await provisionDemo(admin.accessToken);
    expect(prov2.rebuilt).toBe(true);
    const manageAfter = SemanticCatalogManageResponseSchema.parse(
      ((await (await fetch(`${baseUrl}/api/v1/data-sources/${demoId}/semantics`, {
        headers: { Authorization: `Bearer ${admin.accessToken}` },
      })).json()) as { data: unknown }).data,
    );
    expect(manageAfter.summary).toEqual(manageBefore.summary);

    // Removing Demo Source cascades delete of all 4 semantic tables
    const removeRes = await fetch(`${baseUrl}/api/v1/data-sources/demo`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${admin.accessToken}` },
    });
    expect(removeRes.status).toBe(200);
    for (const tbl of [
      'abi_semantic_table',
      'abi_semantic_column',
      'abi_semantic_relation',
      'abi_semantic_term',
    ]) {
      const cnt = await adminPool.query<{ cnt: string }>(`SELECT COUNT(*)::text AS cnt FROM ${tbl} WHERE data_source_id = $1`, [demoId]);
      expect(cnt.rows[0]?.cnt).toBe('0');
    }
  });

  it('enforces CRUD, draft invisibility on consumer catalog, confirmation audit, and strict authorization (no 404 oracle, no manage bypass)', async () => {
    const admin = await createUserAndLogin('crud_admin', { admin: true });
    const analyst = await createUserAndLogin('crud_analyst', {
      permissions: ['data_source.use'],
    });
    const outsider = await createUserAndLogin('crud_outsider', {
      permissions: ['data_source.manage', 'data_source.use'],
    });

    const prov = await provisionDemo(admin.accessToken);
    const demoId = prov.dataSource.id;
    const nonexistentId = '99999999-9999-4999-8999-999999999999';

    // Manage-only creator does NOT get implicit use access to consumer catalog
    const manageOnlyCatalogRes = await fetch(
      `${baseUrl}/api/v1/data-sources/${demoId}/semantics/catalog`,
      { headers: { Authorization: `Bearer ${admin.accessToken}` } },
    );
    expect(manageOnlyCatalogRes.status).toBe(403);

    // Cross-user without Resource Grant gets 403 on BOTH existing and non-existent IDs (no 404 oracle)
    expect(
      (await fetch(`${baseUrl}/api/v1/data-sources/${demoId}/semantics`, {
        headers: { Authorization: `Bearer ${outsider.accessToken}` },
      })).status,
    ).toBe(403);
    expect(
      (await fetch(`${baseUrl}/api/v1/data-sources/${nonexistentId}/semantics`, {
        headers: { Authorization: `Bearer ${outsider.accessToken}` },
      })).status,
    ).toBe(403);
    expect(
      (await fetch(`${baseUrl}/api/v1/data-sources/${demoId}/semantics/catalog`, {
        headers: { Authorization: `Bearer ${outsider.accessToken}` },
      })).status,
    ).toBe(403);
    expect(
      (await fetch(`${baseUrl}/api/v1/data-sources/${nonexistentId}/semantics/catalog`, {
        headers: { Authorization: `Bearer ${outsider.accessToken}` },
      })).status,
    ).toBe(403);

    await grantDataSourceAccess(admin.accessToken, analyst.userId, demoId, 'use');

    // Create a DRAFT metric
    const createTermRes = await fetch(`${baseUrl}/api/v1/data-sources/${demoId}/semantics/terms`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${admin.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        kind: 'metric',
        code: 'avg_discount',
        name: '平均折扣金额',
        definition: '所有订单的平均折扣金额',
        aggregationSql: 'AVG(orders.discount_amount)',
        referencedColumns: [
          { database: DEMO_DB.database, schema: 'public', table: 'orders', column: 'discount_amount' },
        ],
        unit: 'currency',
      }),
    });
    expect(createTermRes.status).toBe(201);
    const createdTerm = ((await createTermRes.json()) as { data: { id: string; status: string } }).data;
    expect(createdTerm.status).toBe('draft');

    // Duplicate code returns 409
    const dupRes = await fetch(`${baseUrl}/api/v1/data-sources/${demoId}/semantics/terms`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${admin.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        kind: 'metric',
        code: 'avg_discount',
        name: '重复指标',
        definition: 'dup',
      }),
    });
    expect(dupRes.status).toBe(409);

    // Draft metric MUST NOT appear on consumer catalog
    const catalogBefore = ConfirmedSemanticCatalogResponseSchema.parse(
      ((await (await fetch(`${baseUrl}/api/v1/data-sources/${demoId}/semantics/catalog`, {
        headers: { Authorization: `Bearer ${analyst.accessToken}` },
      })).json()) as { data: unknown }).data,
    );
    expect(catalogBefore.terms.some((t) => t.code === 'avg_discount')).toBe(false);

    // Confirm the draft metric
    const confirmRes = await fetch(`${baseUrl}/api/v1/data-sources/${demoId}/semantics/confirm`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${admin.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        entries: [{ entryType: 'term', id: createdTerm.id }],
      }),
    });
    expect(confirmRes.status).toBe(200);
    const confirmBody = ConfirmSemanticEntriesResponseSchema.parse(
      ((await confirmRes.json()) as { data: unknown }).data,
    );
    expect(confirmBody.confirmedCount).toBe(1);

    // Now visible on consumer catalog
    const catalogAfter = ConfirmedSemanticCatalogResponseSchema.parse(
      ((await (await fetch(`${baseUrl}/api/v1/data-sources/${demoId}/semantics/catalog`, {
        headers: { Authorization: `Bearer ${analyst.accessToken}` },
      })).json()) as { data: unknown }).data,
    );
    expect(catalogAfter.terms.some((t) => t.code === 'avg_discount')).toBe(true);

    // Operation Audit recorded create + confirm
    const auditRows = await adminPool.query<{ action: string; outcome: string }>(
      `SELECT action, outcome FROM abi_operation_audit_log
       WHERE action LIKE 'semantic_catalog.%'
       ORDER BY occurred_at ASC`,
    );
    expect(auditRows.rows.some((r) => r.action === 'semantic_catalog.create_term' && r.outcome === 'allowed')).toBe(true);
    expect(auditRows.rows.some((r) => r.action === 'semantic_catalog.confirm' && r.outcome === 'allowed')).toBe(true);
  });

  it('detects real abi_demo ALTER TABLE drift and Approved Scope shrinkage, retains records in manage view, excludes from consumer catalog with redacted warnings', async () => {
    const admin = await createUserAndLogin('drift_admin', { admin: true });
    const analyst = await createUserAndLogin('drift_analyst', {
      permissions: ['data_source.use'],
    });

    const prov = await provisionDemo(admin.accessToken);
    const demoId = prov.dataSource.id;
    await grantDataSourceAccess(admin.accessToken, analyst.userId, demoId, 'use');

    // Add a confirmed metric referencing orders.discount_amount
    const metricRes = await fetch(`${baseUrl}/api/v1/data-sources/${demoId}/semantics/terms`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${admin.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        kind: 'metric',
        code: 'total_discount',
        name: '总折扣金额',
        definition: '已完成订单的折扣总额',
        aggregationSql: 'SUM(orders.discount_amount)',
        referencedColumns: [
          { database: DEMO_DB.database, schema: 'public', table: 'orders', column: 'discount_amount' },
          { database: DEMO_DB.database, schema: 'public', table: 'orders', column: 'status' },
        ],
        status: 'confirmed',
      }),
    });
    expect(metricRes.status).toBe(201);

    // Add a confirmed metric referencing customers.region (which we will unapprove next)
    const regionMetricRes = await fetch(`${baseUrl}/api/v1/data-sources/${demoId}/semantics/terms`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${admin.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        kind: 'metric',
        code: 'regional_customers',
        name: '区域客户数',
        definition: '按大区统计客户数量',
        aggregationSql: 'COUNT(DISTINCT customers.id)',
        referencedColumns: [
          { database: DEMO_DB.database, schema: 'public', table: 'customers', column: 'id' },
          { database: DEMO_DB.database, schema: 'public', table: 'customers', column: 'region' },
        ],
        status: 'confirmed',
      }),
    });
    expect(regionMetricRes.status).toBe(201);

    // Real DDL drift in abi_demo: drop discount_amount and add promo_note
    const ownerClient = new Client({
      host: DEMO_DB.host,
      port: DEMO_DB.port,
      database: DEMO_DB.database,
      user: DEMO_DB.ownerUser,
      password: DEMO_DB.ownerPassword,
    });
    await ownerClient.connect();
    try {
      await ownerClient.query('ALTER TABLE public.orders DROP COLUMN discount_amount');
      await ownerClient.query('ALTER TABLE public.orders ADD COLUMN promo_note VARCHAR(64)');
    } finally {
      await ownerClient.end();
    }

    // Re-sync schema snapshot
    const syncRes = await fetch(`${baseUrl}/api/v1/data-sources/${demoId}/sync-schema`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${admin.accessToken}` },
    });
    expect(syncRes.status).toBe(200);

    // Shrink Approved Scope: remove customers.region
    const rawRes = await fetch(`${baseUrl}/api/v1/data-sources/${demoId}/schema/raw`, {
      headers: { Authorization: `Bearer ${admin.accessToken}` },
    });
    const raw = RawSchemaWithScopeResponseSchema.parse(((await rawRes.json()) as { data: unknown }).data);
    const nextCols = raw.approvedColumns
      .filter((c) => !(c.table === 'customers' && c.column === 'region'))
      .map(({ database, schema, table, column }) => ({ database, schema, table, column }));
    const scopeRes = await fetch(`${baseUrl}/api/v1/data-sources/${demoId}/approved-scope`, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${admin.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ columns: nextCols }),
    });
    expect(scopeRes.status).toBe(200);

    // Manage view RETAINS both records with explicit drift statuses and diagnostic refs
    const manageRes = await fetch(`${baseUrl}/api/v1/data-sources/${demoId}/semantics`, {
      headers: { Authorization: `Bearer ${admin.accessToken}` },
    });
    expect(manageRes.status).toBe(200);
    const manage = SemanticCatalogManageResponseSchema.parse(
      ((await manageRes.json()) as { data: unknown }).data,
    );
    expect(manage.terms.find((t) => t.code === 'total_discount')?.driftStatus).toBe('drifted_ref');
    expect(manage.terms.find((t) => t.code === 'regional_customers')?.driftStatus).toBe('unapproved_ref');
    expect(manage.columns.find((c) => c.table === 'orders' && c.column === 'discount_amount')?.driftStatus).toBe('drifted_ref');
    expect(manage.columns.find((c) => c.table === 'customers' && c.column === 'region')?.driftStatus).toBe('unapproved_ref');

    // Consumer view AUTOMATICALLY excludes drifted/unapproved entries and warns WITHOUT leaking unapproved column names
    const consumerRes = await fetch(`${baseUrl}/api/v1/data-sources/${demoId}/semantics/catalog`, {
      headers: { Authorization: `Bearer ${analyst.accessToken}` },
    });
    expect(consumerRes.status).toBe(200);
    const consumer = ConfirmedSemanticCatalogResponseSchema.parse(
      ((await consumerRes.json()) as { data: unknown }).data,
    );
    expect(consumer.terms.some((t) => t.code === 'total_discount')).toBe(false);
    expect(consumer.terms.some((t) => t.code === 'regional_customers')).toBe(false);
    expect(consumer.columns.some((c) => c.column === 'discount_amount')).toBe(false);
    expect(consumer.columns.some((c) => c.column === 'region')).toBe(false);
    expect(consumer.driftWarnings.some((w) => w.key === 'total_discount' && w.driftStatus === 'drifted_ref')).toBe(true);
    expect(consumer.driftWarnings.some((w) => w.key === 'regional_customers' && w.driftStatus === 'unapproved_ref')).toBe(true);
    expect(JSON.stringify(consumer)).not.toContain('customers.region');
    expect(JSON.stringify(consumer)).not.toContain('discount_amount');
    expect(JSON.stringify(consumer)).not.toContain('promo_note');

    // Restore abi_demo cleanly
    await provisionDemo(admin.accessToken);
  });
});
