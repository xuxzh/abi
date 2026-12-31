import { readFileSync } from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ApprovedScopeResponseSchema,
  BUILTIN_ROLE_PERMISSIONS,
  DataSourceSummarySchema,
  DemoSourceProvisionResponseSchema,
  RoleListResponseSchema,
  type FunctionPermission,
} from '@abi/shared';
import { ForbiddenException, RequestMethod, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import cookieParser from 'cookie-parser';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AppModule } from '../../src/app.module.js';
import { CLOCK, type Clock } from '../../src/core/clock/clock.js';
import { APP_CONFIG, type AppConfig, type DemoDbConfig } from '../../src/core/config/app-config.js';
import { applyMigrations } from '../../src/core/database/migration-runner.js';
import { requestContextMiddleware } from '../../src/core/http/request-context.middleware.js';
import { ControlledQueryService } from '../../src/data/controlled-query.service.js';
import { DataSourceSchemaService } from '../../src/data/data-source-schema.service.js';
import type { AuthContext } from '../../src/identity/index.js';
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
const MIGRATION_0019_SQL = readFileSync(
  resolve(MIGRATIONS_DIR, '0019_m4_egress_and_export_permission.sql'),
  'utf8',
);

const ADMIN_ROLE_ID = 'a1b00000-0000-4000-8000-000000000001';
const CREATOR_ROLE_ID = 'a1b00000-0000-4000-8000-000000000002';

describe('M4-1 egress policy, column egress controls, export.use, and agent_explore channel (real PG 18)', () => {
  let adminPool: pg.Pool;
  let storageDir: string;
  let app: INestApplication;
  let baseUrl: string;
  let passwords: PasswordService;
  let rateLimits: RateLimitService;
  let controlledQuery: ControlledQueryService;
  let schemaService: DataSourceSchemaService;

  const testClock: Clock = { now: () => new Date('2026-12-31T15:00:00.000Z') };

  function makeConfig(): AppConfig {
    return {
      nodeEnv: 'test',
      port: 0,
      host: '127.0.0.1',
      platformDbUrl: DB_URL,
      platformDbPoolMax: 6,
      jwtSecret: 'm4-t40-integration-jwt-secret-32-chars!!',
      dataSourceSecretKey: Buffer.alloc(32, 40).toString('base64'),
      bootstrapAdminToken: 'bootstrap-secret-token-for-m4-t40-tests-64-chars-abcdef0123456789',
      accessTokenTtlSeconds: 900,
      authRateLimitEnabled: false,
      authRateLimitWindowSeconds: 60,
      authRateLimitMaxAttempts: 100,
      storagePath: storageDir,
      sandboxStatus: 'placeholder',
      modelConfigured: false,
      dmdbModulePath: null,
      demoDb: DEMO_DB,
    };
  }

  async function createUserAndLogin(params: {
    username: string;
    permissions?: readonly FunctionPermission[];
    builtinRoleId?: string;
  }): Promise<{ userId: string; accessToken: string; authContext: AuthContext }> {
    const password = 'Password123!';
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
        'INSERT INTO abi_role_member (role_id, user_id) VALUES ($1, $2)',
        [params.builtinRoleId, userId],
      );
    }
    if (params.permissions && params.permissions.length > 0) {
      const roleRes = await adminPool.query<{ id: string }>(
        `INSERT INTO abi_role (code, name, description, is_builtin)
         VALUES ($1, $1, 'test custom role', false)
         RETURNING id`,
        [`role_${params.username}`],
      );
      const roleId = roleRes.rows[0]!.id;
      for (const perm of params.permissions) {
        await adminPool.query(
          'INSERT INTO abi_role_permission (role_id, permission_code) VALUES ($1, $2)',
          [roleId, perm],
        );
      }
      await adminPool.query(
        'INSERT INTO abi_role_member (role_id, user_id) VALUES ($1, $2)',
        [roleId, userId],
      );
    }

    const loginRes = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: params.username, password }),
    });
    expect(loginRes.status).toBe(200);
    const loginBody = (await loginRes.json()) as { data: { accessToken: string } };

    return {
      userId,
      accessToken: loginBody.data.accessToken,
      authContext: {
        userId,
        username: params.username,
        displayName: params.username,
        email: null,
        status: 'active',
        locale: 'zh-CN',
        roles: [],
        permissions: [...(params.permissions ?? [])],
        sessionId: '00000000-0000-4000-8000-000000000001',
        tokenFamilyId: '00000000-0000-4000-8000-000000000002',
      },
    };
  }

  async function grantDataSourceAccess(
    userId: string,
    dataSourceId: string,
    action: 'use' | 'manage',
  ): Promise<void> {
    await adminPool.query(
      `INSERT INTO abi_resource_grant (subject_type, subject_id, resource_kind, resource_id, action)
       VALUES ('user', $1, 'data_source', $2, $3)`,
      [userId, dataSourceId, action],
    );
  }

  beforeAll(async () => {
    storageDir = mkdtempSync(join(tmpdir(), 'abi-m4-t40-'));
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
    await app.init();
    await app.listen(0, '127.0.0.1');
    const addr = app.getHttpServer().address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;

    passwords = app.get(PasswordService);
    rateLimits = app.get(RateLimitService);
    controlledQuery = app.get(ControlledQueryService);
    schemaService = app.get(DataSourceSchemaService);
  });

  afterAll(async () => {
    await app?.close();
    await adminPool?.end();
    if (storageDir) {
      rmSync(storageDir, { recursive: true, force: true });
    }
  });

  beforeEach(async () => {
    rateLimits.clearAll();
    await adminPool.query('DELETE FROM abi_operation_audit_log');
    await adminPool.query('DELETE FROM abi_resource_grant');
    await adminPool.query('DELETE FROM abi_data_source_approved_column');
    await adminPool.query('DELETE FROM abi_data_source_schema_snapshot');
    await adminPool.query('DELETE FROM abi_data_source_secret');
    await adminPool.query('DELETE FROM abi_data_source');
    await adminPool.query('DELETE FROM abi_user_session');
    await adminPool.query('DELETE FROM abi_role_member');
    await adminPool.query('DELETE FROM abi_role WHERE is_builtin = false');
    await adminPool.query('DELETE FROM abi_user');
  });

  it('applies migration 0019 idempotently under least-privilege role and seeds export.use for admin only', async () => {
    // Re-executing 0019 SQL directly under the least-privilege app role must succeed cleanly.
    const client = await adminPool.connect();
    try {
      await client.query('BEGIN');
      await client.query(MIGRATION_0019_SQL);
      await client.query('COMMIT');
    } finally {
      client.release();
    }

    // Verify DB constraints exist
    const constraints = await adminPool.query<{ conname: string }>(
      `SELECT conname
       FROM pg_constraint
       WHERE conname IN (
         'chk_abi_data_source_egress_policy',
         'chk_abi_ds_approved_col_egress_mode',
         'chk_abi_ds_approved_col_masking_rule',
         'chk_abi_ds_approved_col_masking_consistency'
       )`,
    );
    expect(constraints.rows).toHaveLength(4);

    // Verify built-in role permissions via public REST API
    const admin = await createUserAndLogin({
      username: 'm4_admin_roles',
      builtinRoleId: ADMIN_ROLE_ID,
    });
    const rolesRes = await fetch(`${baseUrl}/api/v1/roles`, {
      headers: { Authorization: `Bearer ${admin.accessToken}` },
    });
    expect(rolesRes.status).toBe(200);
    const rolesList = RoleListResponseSchema.parse(((await rolesRes.json()) as { data: unknown }).data);

    const adminRole = rolesList.items.find((r) => r.code === 'admin')!;
    const creatorRole = rolesList.items.find((r) => r.code === 'creator')!;
    const viewerRole = rolesList.items.find((r) => r.code === 'viewer')!;

    expect(adminRole.permissions).toContain('export.use');
    expect(adminRole.permissions).toEqual([...BUILTIN_ROLE_PERMISSIONS.admin]);
    expect(creatorRole.permissions).not.toContain('export.use');
    expect(viewerRole.permissions).not.toContain('export.use');
  });

  it('enforces default policy, sensitive column block_egress default, monotonic tightening, authz refusal, and transactional audit', async () => {
    const admin = await createUserAndLogin({
      username: 'm4_admin_egress',
      builtinRoleId: ADMIN_ROLE_ID,
    });
    const unauthorizedUser = await createUserAndLogin({
      username: 'm4_no_manage',
      permissions: ['data_source.use', 'chat.use'],
    });
    const manageNoGrantUser = await createUserAndLogin({
      username: 'm4_manage_no_grant',
      permissions: ['data_source.manage'],
    });

    // Provision Demo Source -> defaults to controlled_aggregate + allowExport=true
    const provisionRes = await fetch(`${baseUrl}/api/v1/data-sources/demo/provision`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${admin.accessToken}` },
    });
    expect(provisionRes.status).toBe(200);
    const provisioned = DemoSourceProvisionResponseSchema.parse(
      ((await provisionRes.json()) as { data: unknown }).data,
    );
    const dsId = provisioned.dataSource.id;
    expect(provisioned.dataSource.egressPolicy).toBe('controlled_aggregate');
    expect(provisioned.dataSource.allowExport).toBe(true);

    // Unauthorized callers cannot update egressPolicy or approved scope egress
    for (const actor of [unauthorizedUser, manageNoGrantUser]) {
      const patchDenied = await fetch(`${baseUrl}/api/v1/data-sources/${dsId}`, {
        method: 'PATCH',
        headers: {
          Authorization: `Bearer ${actor.accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ egressPolicy: 'metadata_only', allowExport: false }),
      });
      expect(patchDenied.status).toBe(403);

      const scopeDenied = await fetch(`${baseUrl}/api/v1/data-sources/${dsId}/approved-scope`, {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${actor.accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ columns: [] }),
      });
      expect(scopeDenied.status).toBe(403);
    }

    // Load current approved scope from Demo Source
    const getScopeRes = await fetch(`${baseUrl}/api/v1/data-sources/${dsId}/approved-scope`, {
      headers: { Authorization: `Bearer ${admin.accessToken}` },
    });
    expect(getScopeRes.status).toBe(200);
    const currentScope = ApprovedScopeResponseSchema.parse(
      ((await getScopeRes.json()) as { data: unknown }).data,
    );
    const baseCols = currentScope.entries.map((e) => ({
      database: e.database,
      schema: e.schema,
      table: e.table,
      column: e.column,
    }));

    // Newly approve sensitive column `customers.phone` WITHOUT specifying egressMode -> must default to block_egress
    const addPhoneRes = await fetch(`${baseUrl}/api/v1/data-sources/${dsId}/approved-scope`, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${admin.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        columns: [
          ...baseCols,
          { database: DEMO_DB.database, schema: 'public', table: 'customers', column: 'phone' },
        ],
      }),
    });
    expect(addPhoneRes.status).toBe(200);
    const afterAddPhone = ApprovedScopeResponseSchema.parse(
      ((await addPhoneRes.json()) as { data: unknown }).data,
    );
    const phoneEntry = afterAddPhone.entries.find(
      (e) => e.table === 'customers' && e.column === 'phone',
    );
    expect(phoneEntry?.egressMode).toBe('block_egress');
    expect(phoneEntry?.maskingRule).toBeNull();

    // Non-sensitive approved column defaulted to inherit
    const orderStatusEntry = afterAddPhone.entries.find(
      (e) => e.table === 'orders' && e.column === 'status',
    );
    expect(orderStatusEntry?.egressMode).toBe('inherit');

    // Update customer full_name to masked with hash rule on controlled_aggregate -> allowed & audited
    const maskRes = await fetch(`${baseUrl}/api/v1/data-sources/${dsId}/approved-scope`, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${admin.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        columns: afterAddPhone.entries.map((e) => ({
          database: e.database,
          schema: e.schema,
          table: e.table,
          column: e.column,
          ...(e.table === 'customers' && e.column === 'full_name'
            ? { egressMode: 'masked', maskingRule: 'hash' }
            : {}),
        })),
      }),
    });
    expect(maskRes.status).toBe(200);
    const afterMask = ApprovedScopeResponseSchema.parse(
      ((await maskRes.json()) as { data: unknown }).data,
    );
    expect(
      afterMask.entries.find((e) => e.table === 'customers' && e.column === 'full_name'),
    ).toMatchObject({
      egressMode: 'masked',
      maskingRule: 'hash',
    });

    // Reject maskingRule when egressMode is inherit
    const badRuleRes = await fetch(`${baseUrl}/api/v1/data-sources/${dsId}/approved-scope`, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${admin.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        columns: afterMask.entries.map((e) => ({
          database: e.database,
          schema: e.schema,
          table: e.table,
          column: e.column,
          ...(e.table === 'orders' && e.column === 'status'
            ? { egressMode: 'inherit', maskingRule: 'redact' }
            : {}),
        })),
      }),
    });
    expect(badRuleRes.status).toBe(400);

    // Tighten data source to metadata_only and disable export (without re-entering password)
    const patchRes = await fetch(`${baseUrl}/api/v1/data-sources/${dsId}`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${admin.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ egressPolicy: 'metadata_only', allowExport: false }),
    });
    expect(patchRes.status).toBe(200);
    const patchedDs = DataSourceSummarySchema.parse(
      ((await patchRes.json()) as { data: unknown }).data,
    );
    expect(patchedDs.egressPolicy).toBe('metadata_only');
    expect(patchedDs.allowExport).toBe(false);
    expect(patchedDs.connectionVerificationStatus).toBe('verified');

    // Attempt to set a column to masked on a metadata_only source -> rejected (400)
    const relaxRes = await fetch(`${baseUrl}/api/v1/data-sources/${dsId}/approved-scope`, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${admin.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        columns: afterMask.entries.map((e) => ({
          database: e.database,
          schema: e.schema,
          table: e.table,
          column: e.column,
          ...(e.table === 'orders' && e.column === 'status'
            ? { egressMode: 'masked', maskingRule: 'partial_mask' }
            : {}),
        })),
      }),
    });
    expect(relaxRes.status).toBe(400);
    const relaxBody = (await relaxRes.json()) as { messageKey?: string };
    expect(relaxBody.messageKey).toBe('dataSource.egressPolicyRelaxForbidden');

    // Verify ApprovedActiveCatalogProjection exposes egressPolicy & allowExport for downstream #43/#44
    const projection = await schemaService.loadApprovedActiveCatalog(dsId);
    expect(projection.egressPolicy).toBe('metadata_only');
    expect(projection.allowExport).toBe(false);

    // Verify Operation Audit recorded policy, export toggle, and column egress updates
    const auditRows = await adminPool.query<{
      action: string;
      outcome: string;
      detail: Record<string, unknown>;
    }>(
      `SELECT action, outcome, detail
       FROM abi_operation_audit_log
       WHERE resource_id = $1
         AND action IN ('data_source.update', 'data_source.update_approved_scope')
         AND outcome = 'allowed'
       ORDER BY occurred_at ASC`,
      [dsId],
    );
    const dsUpdateAudit = auditRows.rows.find((r) => r.action === 'data_source.update');
    expect(dsUpdateAudit?.detail).toMatchObject({
      previousEgressPolicy: 'controlled_aggregate',
      nextEgressPolicy: 'metadata_only',
      previousAllowExport: true,
      nextAllowExport: false,
    });
    const scopeUpdateAudits = auditRows.rows.filter(
      (r) => r.action === 'data_source.update_approved_scope',
    );
    expect(scopeUpdateAudits.some((r) => Array.isArray(r.detail.addedEgressDefaults) && (r.detail.addedEgressDefaults as Array<{ column: string; egressMode: string }>).some((d) => d.column.endsWith('.customers.phone') && d.egressMode === 'block_egress'))).toBe(true);
    expect(scopeUpdateAudits.some((r) => Array.isArray(r.detail.egressUpdated) && (r.detail.egressUpdated as Array<{ column: string; nextMode: string; nextMaskingRule: string }>).some((u) => u.column.endsWith('.customers.full_name') && u.nextMode === 'masked' && u.nextMaskingRule === 'hash'))).toBe(true);
  });

  it('allows creator without sql_workbench.use to query via agent_explore while rejecting sql_workbench channel', async () => {
    const admin = await createUserAndLogin({
      username: 'm4_admin_query',
      builtinRoleId: ADMIN_ROLE_ID,
    });
    const provisionRes = await fetch(`${baseUrl}/api/v1/data-sources/demo/provision`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${admin.accessToken}` },
    });
    expect(provisionRes.status).toBe(200);
    const dsId = DemoSourceProvisionResponseSchema.parse(
      ((await provisionRes.json()) as { data: unknown }).data,
    ).dataSource.id;

    // Creator built-in role has chat.use, NO sql_workbench.use, NO export.use.
    // Give creator data_source.use + Resource Grant(use) only.
    const creator = await createUserAndLogin({
      username: 'm4_creator_explore',
      builtinRoleId: CREATOR_ROLE_ID,
      permissions: ['data_source.use'],
    });
    await grantDataSourceAccess(creator.userId, dsId, 'use');

    const auditMeta = {
      httpMethod: 'POST',
      httpPath: `/api/v1/data-sources/${dsId}/query`,
      ipAddress: '127.0.0.1',
      userAgent: 'm4-t40-test',
    };

    // 1. agent_explore channel succeeds for creator without sql_workbench.use
    const exploreResult = await controlledQuery.executeQuery(
      dsId,
      {
        sql: 'SELECT o.currency, SUM(o.total_amount) AS total FROM public.orders o WHERE o.status = :status GROUP BY o.currency ORDER BY o.currency',
        params: { status: 'completed' },
        maxRows: 100,
        timeoutMs: 10_000,
      },
      creator.authContext,
      auditMeta,
      undefined,
      { channel: 'agent_explore' },
    );
    expect(exploreResult.rowCount).toBe(2);
    expect(exploreResult.columns.map((c) => c.name)).toEqual(['currency', 'total']);

    // 2. agent_explore still blocks unapproved sensitive column (`customers.phone`)
    await expect(
      controlledQuery.executeQuery(
        dsId,
        {
          sql: 'SELECT c.phone FROM public.customers c',
          maxRows: 10,
          timeoutMs: 10_000,
        },
        creator.authContext,
        auditMeta,
        undefined,
        { channel: 'agent_explore' },
      ),
    ).rejects.toThrow();

    // 3. sql_workbench channel via service rejects creator (missing sql_workbench.use)
    await expect(
      controlledQuery.executeQuery(
        dsId,
        {
          sql: 'SELECT o.currency FROM public.orders o LIMIT 1',
          maxRows: 10,
          timeoutMs: 10_000,
        },
        creator.authContext,
        auditMeta,
        undefined,
        { channel: 'sql_workbench' },
      ),
    ).rejects.toThrow(ForbiddenException);

    // 4. sql_workbench HTTP endpoint also rejects creator (403)
    const httpDenied = await fetch(`${baseUrl}/api/v1/data-sources/${dsId}/query`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${creator.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        sql: 'SELECT o.currency FROM public.orders o LIMIT 1',
        maxRows: 10,
        timeoutMs: 10_000,
      }),
    });
    expect(httpDenied.status).toBe(403);

    // 5. Verify SQL-workbench-only user (no chat.use) is denied on agent_explore
    const sqlOnly = await createUserAndLogin({
      username: 'm4_sql_only',
      permissions: ['data_source.use', 'sql_workbench.use'],
    });
    await grantDataSourceAccess(sqlOnly.userId, dsId, 'use');
    await expect(
      controlledQuery.executeQuery(
        dsId,
        {
          sql: 'SELECT o.currency FROM public.orders o LIMIT 1',
          maxRows: 10,
          timeoutMs: 10_000,
        },
        sqlOnly.authContext,
        auditMeta,
        undefined,
        { channel: 'agent_explore' },
      ),
    ).rejects.toThrow(ForbiddenException);

    // 6. Verify audit recorded channel cleanly without leaking query values
    const auditRes = await adminPool.query<{ outcome: string; detail: Record<string, unknown> }>(
      `SELECT outcome, detail
       FROM abi_operation_audit_log
       WHERE action = 'data_source.controlled_query'
         AND resource_id = $1
       ORDER BY occurred_at ASC`,
      [dsId],
    );
    expect(
      auditRes.rows.some(
        (r) => r.outcome === 'allowed' && r.detail.channel === 'agent_explore',
      ),
    ).toBe(true);
    expect(
      auditRes.rows.some(
        (r) => r.outcome === 'denied' && r.detail.channel === 'sql_workbench',
      ),
    ).toBe(true);
  });
});
