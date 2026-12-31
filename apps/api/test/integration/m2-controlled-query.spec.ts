import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ControlledQueryResponseSchema, DataSourceSummarySchema } from '@abi/shared';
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
import { ControlledQueryConcurrencyService } from '../../src/data/controlled-query-concurrency.service.js';
import { computeSqlFingerprint } from '../../src/data/controlled-query.service.js';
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
  const containerName = `abi-m2-t6-bizpg-${process.pid}-${randomBytes(4).toString('hex')}`;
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
      max: 4,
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

describe('M2-6 controlled query runtime, scope gate, cancellation, and operation audit (real PG 18)', () => {
  let adminPool: pg.Pool;
  let bizPg: ExternalPgContainer;
  let storageDir: string;
  let app: INestApplication;
  let baseUrl: string;
  let passwords: PasswordService;
  let rateLimits: RateLimitService;
  let concurrency: ControlledQueryConcurrencyService;

  const testClock: Clock = { now: () => new Date('2026-12-31T15:00:00.000Z') };

  function makeConfig(): AppConfig {
    return {
      nodeEnv: 'test',
      port: 0,
      host: '127.0.0.1',
      platformDbUrl: DB_URL,
      platformDbPoolMax: 6,
      jwtSecret: 'm2-t6-integration-jwt-secret-32-chars!!',
      dataSourceSecretKey: Buffer.alloc(32, 26).toString('base64'),
      bootstrapAdminToken: 'bootstrap-secret-token-for-m2-t6-tests-64-chars-abcdef0123456789',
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

  async function seedBizDatabase(): Promise<void> {
    await bizPg.adminPool.query(`
      DROP TABLE IF EXISTS public.orders CASCADE;
      DROP TABLE IF EXISTS public.customers CASCADE;
      DO $$
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${bizPg.roUser}') THEN
          CREATE ROLE ${bizPg.roUser} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD '${bizPg.roPassword}';
        END IF;
      END $$;
      CREATE TABLE public.customers (
        id BIGINT PRIMARY KEY,
        full_name VARCHAR(120) NOT NULL,
        secret_phone VARCHAR(32) NOT NULL
      );
      CREATE TABLE public.orders (
        id BIGINT PRIMARY KEY,
        customer_id BIGINT NOT NULL REFERENCES public.customers(id),
        status VARCHAR(32) NOT NULL,
        amount NUMERIC(38, 10) NOT NULL,
        legacy_code VARCHAR(32),
        secret_note TEXT
      );
      INSERT INTO public.customers (id, full_name, secret_phone) VALUES
        (9007199254740993101, 'Alice Secret Co', '13800001111'),
        (9007199254740993102, 'Bob Retail Ltd', '13900002222');
      INSERT INTO public.orders (id, customer_id, status, amount, legacy_code, secret_note) VALUES
        (1, 9007199254740993101, 'paid', '99999999999999999999999999.1234567891', 'OLD-1', 'TOP_SECRET_ROW_MARKER_ALPHA'),
        (2, 9007199254740993101, 'paid', '12345.6789000000', 'OLD-2', 'TOP_SECRET_ROW_MARKER_BETA'),
        (3, 9007199254740993102, 'cancelled', '0.0000000001', 'OLD-3', 'TOP_SECRET_ROW_MARKER_GAMMA');
      GRANT USAGE ON SCHEMA public TO ${bizPg.roUser};
      GRANT SELECT ON ALL TABLES IN SCHEMA public TO ${bizPg.roUser};
    `);
  }

  async function createUserAndLogin(params: {
    username: string;
    permissions?: readonly string[];
    builtinRoleId?: string;
  }): Promise<{ userId: string; accessToken: string }> {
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
    const loginBody = (await loginRes.json()) as { data: { accessToken: string } };
    return { userId, accessToken: loginBody.data.accessToken };
  }

  async function apiFetch(
    path: string,
    accessToken: string,
    init?: RequestInit,
  ): Promise<Response> {
    const headers = new Headers(init?.headers);
    headers.set('Authorization', `Bearer ${accessToken}`);
    if (init?.body && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }
    return fetch(`${baseUrl}${path}`, { ...init, headers });
  }

  async function setupApprovedSource(adminToken: string): Promise<string> {
    const createRes = await apiFetch('/api/v1/data-sources', adminToken, {
      method: 'POST',
      body: JSON.stringify({
        name: 'Controlled Query Biz PG',
        dialect: 'postgresql',
        connectionConfig: {
          host: '127.0.0.1',
          port: bizPg.port,
          database: bizPg.database,
          defaultSchema: 'public',
          username: bizPg.roUser,
          tlsEnabled: false,
          tlsAllowSelfSigned: false,
          connectTimeoutMs: 5_000,
          poolMax: 4,
        },
        password: bizPg.roPassword,
      }),
    });
    expect(createRes.status).toBe(201);
    const ds = DataSourceSummarySchema.parse(((await createRes.json()) as { data: unknown }).data);

    const syncRes = await apiFetch(`/api/v1/data-sources/${ds.id}/sync-schema`, adminToken, {
      method: 'POST',
    });
    expect(syncRes.status).toBe(200);

    // Approve non-sensitive columns only (exclude secret_phone and secret_note).
    const approveRes = await apiFetch(`/api/v1/data-sources/${ds.id}/approved-scope`, adminToken, {
      method: 'PUT',
      body: JSON.stringify({
        columns: [
          { database: bizPg.database, schema: 'public', table: 'customers', column: 'id' },
          { database: bizPg.database, schema: 'public', table: 'customers', column: 'full_name' },
          { database: bizPg.database, schema: 'public', table: 'orders', column: 'id' },
          { database: bizPg.database, schema: 'public', table: 'orders', column: 'customer_id' },
          { database: bizPg.database, schema: 'public', table: 'orders', column: 'status' },
          { database: bizPg.database, schema: 'public', table: 'orders', column: 'amount' },
          { database: bizPg.database, schema: 'public', table: 'orders', column: 'legacy_code' },
        ],
      }),
    });
    expect(approveRes.status).toBe(200);
    return ds.id;
  }

  beforeAll(async () => {
    storageDir = mkdtempSync(join(tmpdir(), 'abi-m2-t6-storage-'));
    adminPool = new Pool({ connectionString: DB_URL, max: 4 });
    await applyMigrations(adminPool, MIGRATIONS_DIR);

    bizPg = startExternalPgContainer();
    await seedBizDatabase();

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
    baseUrl = await app.getUrl();

    passwords = app.get(PasswordService);
    rateLimits = app.get(RateLimitService);
    concurrency = app.get(ControlledQueryConcurrencyService);
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await bizPg?.stop();
    await adminPool?.end();
    if (storageDir) {
      rmSync(storageDir, { recursive: true, force: true });
    }
  });

  beforeEach(async () => {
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
  });

  it('executes authorized read-only named-param query with exact decimals, truncation, and redacted audit', async () => {
    const admin = await createUserAndLogin({ username: 'admin_t6', builtinRoleId: ADMIN_ROLE_ID });
    const analyst = await createUserAndLogin({
      username: 'analyst_t6',
      permissions: ['data_source.use', 'sql_workbench.use'],
    });

    const dsId = await setupApprovedSource(admin.accessToken);
    const grantRes = await apiFetch('/api/v1/resource-grants', admin.accessToken, {
      method: 'POST',
      body: JSON.stringify({
        subjectType: 'user',
        subjectId: analyst.userId,
        resourceKind: 'data_source',
        resourceId: dsId,
        action: 'use',
      }),
    });
    expect(grantRes.status).toBe(201);

    const sql = `
      SELECT o.id, c.id AS customer_id, c.full_name, o.amount
      FROM public.orders o
      INNER JOIN public.customers c ON o.customer_id = c.id
      WHERE o.status = :status
      ORDER BY o.id ASC
    `;
    const queryRes = await apiFetch(`/api/v1/data-sources/${dsId}/query`, analyst.accessToken, {
      method: 'POST',
      body: JSON.stringify({
        sql,
        params: { status: 'paid' },
        maxRows: 1,
        timeoutMs: 10_000,
      }),
    });
    expect(queryRes.status).toBe(200);
    const parsed = ControlledQueryResponseSchema.parse(
      ((await queryRes.json()) as { data: unknown }).data,
    );
    expect(parsed.truncated).toBe(true);
    expect(parsed.rowCount).toBe(1);
    expect(parsed.executionStatus).toBe('completed');
    expect(parsed.rows).toEqual([
      [
        '1',
        '9007199254740993101',
        'Alice Secret Co',
        '99999999999999999999999999.1234567891',
      ],
    ]);

    // Verify Operation Audit contains fingerprint/status/rowCount/truncated/elapsedMs and ZERO result rows or credentials.
    const auditRes = await adminPool.query<{
      outcome: string;
      detail: Record<string, unknown>;
    }>(
      `SELECT outcome, detail FROM abi_operation_audit_log
       WHERE action = 'data_source.controlled_query' AND resource_id = $1`,
      [dsId],
    );
    expect(auditRes.rows).toHaveLength(1);
    const auditRow = auditRes.rows[0]!;
    expect(auditRow.outcome).toBe('allowed');
    expect(auditRow.detail.executionStatus).toBe('succeeded');
    expect(auditRow.detail.sqlFingerprint).toBe(computeSqlFingerprint(sql));
    expect(auditRow.detail.rowCount).toBe(1);
    expect(auditRow.detail.truncated).toBe(true);
    expect(typeof auditRow.detail.elapsedMs).toBe('number');

    const serializedDetail = JSON.stringify(auditRow.detail);
    expect(serializedDetail).not.toContain('Alice Secret Co');
    expect(serializedDetail).not.toContain('99999999999999999999999999.1234567891');
    expect(serializedDetail).not.toContain(bizPg.roPassword);
    expect(serializedDetail).not.toContain('paid'); // param values never logged!
  });

  it('immediately returns 403 when missing sql_workbench.use or after use grant revocation', async () => {
    const admin = await createUserAndLogin({ username: 'admin_authz', builtinRoleId: ADMIN_ROLE_ID });
    const noWorkbench = await createUserAndLogin({
      username: 'no_wb',
      permissions: ['data_source.use'],
    });
    const analyst = await createUserAndLogin({
      username: 'analyst_revoke',
      permissions: ['data_source.use', 'sql_workbench.use'],
    });

    const dsId = await setupApprovedSource(admin.accessToken);

    // Grant use to both users.
    await apiFetch('/api/v1/resource-grants', admin.accessToken, {
      method: 'POST',
      body: JSON.stringify({
        subjectType: 'user',
        subjectId: noWorkbench.userId,
        resourceKind: 'data_source',
        resourceId: dsId,
        action: 'use',
      }),
    });
    const grantRes = await apiFetch('/api/v1/resource-grants', admin.accessToken, {
      method: 'POST',
      body: JSON.stringify({
        subjectType: 'user',
        subjectId: analyst.userId,
        resourceKind: 'data_source',
        resourceId: dsId,
        action: 'use',
      }),
    });
    const grantId = ((await grantRes.json()) as { data: { id: string } }).data.id;

    // Missing sql_workbench.use -> immediate 403.
    const wbDenied = await apiFetch(`/api/v1/data-sources/${dsId}/query`, noWorkbench.accessToken, {
      method: 'POST',
      body: JSON.stringify({ sql: 'SELECT id FROM public.orders' }),
    });
    expect(wbDenied.status).toBe(403);

    // Admin without explicit use grant -> immediate 403 (no admin bypass).
    const adminDenied = await apiFetch(`/api/v1/data-sources/${dsId}/query`, admin.accessToken, {
      method: 'POST',
      body: JSON.stringify({ sql: 'SELECT id FROM public.orders' }),
    });
    expect(adminDenied.status).toBe(403);

    // Analyst succeeds before revocation.
    const okRes = await apiFetch(`/api/v1/data-sources/${dsId}/query`, analyst.accessToken, {
      method: 'POST',
      body: JSON.stringify({ sql: 'SELECT id FROM public.orders' }),
    });
    expect(okRes.status).toBe(200);

    // Revoke use grant -> immediate 403.
    const revokeRes = await apiFetch(`/api/v1/resource-grants/${grantId}/revoke`, admin.accessToken, {
      method: 'POST',
      body: JSON.stringify({ reason: 'access ended' }),
    });
    expect(revokeRes.status).toBe(200);

    const revokedDenied = await apiFetch(`/api/v1/data-sources/${dsId}/query`, analyst.accessToken, {
      method: 'POST',
      body: JSON.stringify({ sql: 'SELECT id FROM public.orders' }),
    });
    expect(revokedDenied.status).toBe(403);

    const deniedAudits = await adminPool.query<{ outcome: string; detail: Record<string, unknown> }>(
      `SELECT outcome, detail FROM abi_operation_audit_log
       WHERE action = 'data_source.controlled_query' AND outcome = 'denied'`,
    );
    expect(deniedAudits.rows.length).toBeGreaterThanOrEqual(3);
    for (const row of deniedAudits.rows) {
      expect(row.detail.executionStatus).toBe('denied');
      expect(typeof row.detail.sqlFingerprint).toBe('string');
    }
  });

  it('refuses writes, SELECT *, unapproved WHERE columns, ambiguous columns, and returns PG syntax error location', async () => {
    const admin = await createUserAndLogin({ username: 'admin_gate', builtinRoleId: ADMIN_ROLE_ID });
    const analyst = await createUserAndLogin({
      username: 'analyst_gate',
      permissions: ['data_source.use', 'sql_workbench.use'],
    });
    const dsId = await setupApprovedSource(admin.accessToken);
    await apiFetch('/api/v1/resource-grants', admin.accessToken, {
      method: 'POST',
      body: JSON.stringify({
        subjectType: 'user',
        subjectId: analyst.userId,
        resourceKind: 'data_source',
        resourceId: dsId,
        action: 'use',
      }),
    });

    const cases = [
      { sql: 'DELETE FROM public.orders WHERE id = 1', key: 'controlledQuery.readOnlyViolation' },
      { sql: 'SELECT * FROM public.orders', key: 'controlledQuery.wildcardForbidden' },
      {
        sql: "SELECT id FROM public.orders WHERE secret_note = 'TOP_SECRET'",
        key: 'controlledQuery.scopeViolation',
      },
      {
        sql: 'SELECT id FROM public.orders o JOIN public.customers c ON o.customer_id = c.id',
        key: 'controlledQuery.ambiguousColumn',
      },
    ];

    for (const c of cases) {
      const res = await apiFetch(`/api/v1/data-sources/${dsId}/query`, analyst.accessToken, {
        method: 'POST',
        body: JSON.stringify({ sql: c.sql }),
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { messageKey?: string };
      expect(body.messageKey).toBe(c.key);
    }

    // PG syntax error (passes static read-only & approved scope checks) returns sqlLocation line/column.
    const syntaxRes = await apiFetch(`/api/v1/data-sources/${dsId}/query`, analyst.accessToken, {
      method: 'POST',
      body: JSON.stringify({ sql: "SELECT id\nFROM public.orders\nWHERE status = = 'paid'" }),
    });
    expect(syntaxRes.status).toBe(400);
    const syntaxBody = (await syntaxRes.json()) as {
      messageKey?: string;
      sqlLocation?: { line?: number; column?: number };
    };
    expect(syntaxBody.messageKey).toBe('controlledQuery.failed');
    expect(syntaxBody.sqlLocation?.line).toBe(3);
    expect(syntaxBody.sqlLocation?.column).toBeGreaterThanOrEqual(1);

    // Ensure no secret marker ever appears in audit logs.
    const auditDump = await adminPool.query<{ detail: Record<string, unknown> }>(
      `SELECT detail FROM abi_operation_audit_log WHERE action = 'data_source.controlled_query'`,
    );
    expect(auditDump.rows.length).toBeGreaterThanOrEqual(5);
    expect(JSON.stringify(auditDump.rows)).not.toContain('TOP_SECRET_ROW_MARKER_ALPHA');
  });

  it('cancels a slow read-only query on HTTP abort and releases the concurrency slot', async () => {
    const admin = await createUserAndLogin({ username: 'admin_cancel', builtinRoleId: ADMIN_ROLE_ID });
    const analyst = await createUserAndLogin({
      username: 'analyst_cancel',
      permissions: ['data_source.use', 'sql_workbench.use'],
    });
    const dsId = await setupApprovedSource(admin.accessToken);
    await apiFetch('/api/v1/resource-grants', admin.accessToken, {
      method: 'POST',
      body: JSON.stringify({
        subjectType: 'user',
        subjectId: analyst.userId,
        resourceKind: 'data_source',
        resourceId: dsId,
        action: 'use',
      }),
    });

    const slowSql = `
      WITH RECURSIVE r (n) AS (
        SELECT 1
        UNION ALL
        SELECT n + 1 FROM r WHERE n < 20000000
      )
      SELECT COUNT(*) AS cnt FROM r
    `;
    const controller = new AbortController();
    const requestPromise = apiFetch(`/api/v1/data-sources/${dsId}/query`, analyst.accessToken, {
      method: 'POST',
      body: JSON.stringify({ sql: slowSql, timeoutMs: 30_000 }),
      signal: controller.signal,
    }).catch((err) => err);

    // Wait briefly until server acquires concurrency slot and begins executing.
    const waitStart = Date.now();
    while (concurrency.getSnapshot().globalInFlight === 0 && Date.now() - waitStart < 5_000) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(concurrency.getSnapshot().globalInFlight).toBe(1);

    // Abort HTTP request from client side -> server cancels PG backend and releases slot.
    controller.abort();
    await requestPromise;

    const releaseDeadline = Date.now() + 8_000;
    while (concurrency.getSnapshot().globalInFlight > 0 && Date.now() < releaseDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(concurrency.getSnapshot().globalInFlight).toBe(0);

    // Wait briefly for best-effort audit write to settle.
    await new Promise((resolve) => setTimeout(resolve, 150));
    const cancelAudit = await adminPool.query<{
      outcome: string;
      detail: Record<string, unknown>;
    }>(
      `SELECT outcome, detail FROM abi_operation_audit_log
       WHERE action = 'data_source.controlled_query'
         AND detail->>'sqlFingerprint' = $1`,
      [computeSqlFingerprint(slowSql)],
    );
    expect(cancelAudit.rows).toHaveLength(1);
    expect(cancelAudit.rows[0]!.outcome).toBe('failed');
    expect(cancelAudit.rows[0]!.detail.executionStatus).toBe('cancelled');

    // Follow-up fast query succeeds cleanly with released slot.
    const followUp = await apiFetch(`/api/v1/data-sources/${dsId}/query`, analyst.accessToken, {
      method: 'POST',
      body: JSON.stringify({ sql: 'SELECT COUNT(*) AS cnt FROM public.orders' }),
    });
    expect(followUp.status).toBe(200);
  }, 30_000);
});
