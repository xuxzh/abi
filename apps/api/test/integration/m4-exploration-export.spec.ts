import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CreateConversationResponseSchema,
  apiSuccessEnvelopeSchema,
} from '@abi/shared';
import { RequestMethod, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import cookieParser from 'cookie-parser';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ExplorationPersistenceService } from '../../src/agent/exploration-persistence.service.js';
import { TASK_DISPATCHER } from '../../src/agent/task-admission.service.js';
import { AppModule } from '../../src/app.module.js';
import { CLOCK, type Clock } from '../../src/core/clock/clock.js';
import { APP_CONFIG, type AppConfig } from '../../src/core/config/app-config.js';
import { applyMigrations } from '../../src/core/database/migration-runner.js';
import { requestContextMiddleware } from '../../src/core/http/request-context.middleware.js';
import { PasswordService } from '../../src/identity/password.service.js';
import { resetPlatformTables } from './helpers/reset-m3-tables.js';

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
const CREATOR_ROLE_ID = 'a1b00000-0000-4000-8000-000000000002';

describe('M4-9 Synchronous CSV/Markdown export, live authz, formula guard, persistent rate limit, and redacted audit (real PG 18)', () => {
  let pool: pg.Pool;
  let storageDir: string;
  let app: INestApplication;
  let baseUrl: string;
  let passwords: PasswordService;
  let exploration: ExplorationPersistenceService;

  let currentNow = new Date('2026-12-31T12:00:10.000Z');
  const testClock: Clock = {
    now: () => new Date(currentNow.getTime()),
  };

  function makeConfig(): AppConfig {
    return {
      nodeEnv: 'test',
      port: 0,
      host: '127.0.0.1',
      platformDbUrl: DB_URL,
      platformDbPoolMax: 10,
      jwtSecret: 'm4-t48-integration-jwt-secret-32-chars!!',
      dataSourceSecretKey: Buffer.alloc(32, 48).toString('base64'),
      bootstrapAdminToken: 'bootstrap-secret-token-for-m4-t48-tests-64-chars-abcdef0123456789',
      accessTokenTtlSeconds: 900,
      authRateLimitEnabled: false,
      authRateLimitWindowSeconds: 300,
      authRateLimitMaxAttempts: 50,
      storagePath: storageDir,
      sandboxStatus: 'placeholder',
      modelConfigured: false,
    };
  }

  async function createAppInstance(): Promise<{
    app: INestApplication;
    baseUrl: string;
    passwords: PasswordService;
    exploration: ExplorationPersistenceService;
  }> {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(APP_CONFIG)
      .useValue(makeConfig())
      .overrideProvider(CLOCK)
      .useValue(testClock)
      .overrideProvider(TASK_DISPATCHER)
      .useValue({ dispatch: async () => undefined })
      .compile();

    const instance = moduleRef.createNestApplication();
    instance.use(cookieParser());
    instance.use(requestContextMiddleware);
    instance.setGlobalPrefix('api/v1', {
      exclude: [
        { path: 'health', method: RequestMethod.GET },
        { path: 'ready', method: RequestMethod.GET },
      ],
    });
    await instance.init();
    await instance.listen(0, '127.0.0.1');
    const addr = instance.getHttpServer().address();
    return {
      app: instance,
      baseUrl: `http://127.0.0.1:${addr.port}`,
      passwords: instance.get(PasswordService),
      exploration: instance.get(ExplorationPersistenceService),
    };
  }

  async function resetState(): Promise<void> {
    currentNow = new Date('2026-12-31T12:00:10.000Z');
    await resetPlatformTables(pool, { resetSystemSettings: false });
    await pool.query(
      `DELETE FROM abi_system_setting
       WHERE key IN (
         'exploration.exportMaxRows',
         'exploration.exportMaxBytes',
         'exploration.exportRateLimitPerUserPerMinute'
       )`,
    );
    await pool.query(
      `INSERT INTO abi_system_setting (key, value, version)
       VALUES
         ('exploration.exportMaxRows', '5000'::jsonb, 1),
         ('exploration.exportMaxBytes', '10485760'::jsonb, 1),
         ('exploration.exportRateLimitPerUserPerMinute', '5'::jsonb, 1)
       ON CONFLICT (key) DO NOTHING`,
    );
  }

  async function createUserAndLogin(params: {
    username: string;
    roleIds: string[];
    activeBaseUrl?: string;
  }): Promise<{ userId: string; accessToken: string }> {
    const password = 'Password123!';
    const hash = await passwords.hashPassword(password);
    const res = await pool.query<{ id: string }>(
      `INSERT INTO abi_user (username, display_name, password_hash, status)
       VALUES ($1, $2, $3, 'active')
       RETURNING id`,
      [params.username, params.username, hash],
    );
    const userId = res.rows[0]!.id;
    for (const roleId of params.roleIds) {
      await pool.query(
        `INSERT INTO abi_role_member (role_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
        [roleId, userId],
      );
    }

    const targetUrl = params.activeBaseUrl ?? baseUrl;
    const loginRes = await fetch(`${targetUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: params.username, password }),
    });
    expect(loginRes.status).toBe(200);
    const payload = (await loginRes.json()) as { data: { accessToken: string } };
    return { userId, accessToken: payload.data.accessToken };
  }

  async function seedDataSourceWithScope(params: {
    ownerUserId: string;
    allowExport?: boolean;
    status?: 'active' | 'disabled';
    columns?: string[];
  }): Promise<{ dataSourceId: string; grantId: string }> {
    const cols = params.columns ?? ['label', 'amount'];
    const dsRes = await pool.query<{ id: string }>(
      `INSERT INTO abi_data_source (
         name, dialect, status, is_demo, egress_policy, allow_export,
         host, port, database_name, default_schema, username, created_by, updated_by
       )
       VALUES (
         'Demo Orders', 'postgresql', $2, false, 'controlled_aggregate', $3,
         '127.0.0.1', 5432, 'abi_demo', 'public', 'abi_demo_ro', $1, $1
       )
       RETURNING id`,
      [params.ownerUserId, params.status ?? 'active', params.allowExport ?? true],
    );
    const dataSourceId = dsRes.rows[0]!.id;

    const grantRes = await pool.query<{ id: string }>(
      `INSERT INTO abi_resource_grant (
         subject_type, subject_id, resource_kind, resource_id, action, created_by
       )
       VALUES ('user', $1, 'data_source', $2, 'use', $1)
       RETURNING id`,
      [params.ownerUserId, dataSourceId],
    );
    const grantId = grantRes.rows[0]!.id;

    const snapshotTables = [
      {
        database: 'abi_demo',
        schema: 'public',
        name: 'orders',
        type: 'table',
        columns: cols.map((name) => ({
          name,
          dataType: name === 'amount' ? 'numeric' : 'text',
          logicalType: name === 'amount' ? 'decimal' : 'string',
          nullable: false,
        })),
      },
    ];
    await pool.query(
      `INSERT INTO abi_data_source_schema_snapshot (
         data_source_id, database_name, schema_fingerprint, status, truncated, tables, synced_at
       )
       VALUES ($1, 'abi_demo', $2, 'ok', false, $3::jsonb, now())`,
      [dataSourceId, 'b'.repeat(64), JSON.stringify(snapshotTables)],
    );

    for (const col of cols) {
      await pool.query(
        `INSERT INTO abi_data_source_approved_column (
           data_source_id, database_name, schema_name, table_name, column_name,
           egress_mode, approved_by
         )
         VALUES ($1, 'abi_demo', 'public', 'orders', $2, 'inherit', $3)`,
        [dataSourceId, col, params.ownerUserId],
      );
    }

    return { dataSourceId, grantId };
  }

  async function seedConversationTaskResult(params: {
    userId: string;
    accessToken: string;
    dataSourceId: string;
    rows?: Array<Array<string | number | boolean | null>>;
    truncated?: boolean;
    createPresentation?: boolean;
  }): Promise<{
    conversationId: string;
    taskId: string;
    resultId: string;
    presentationId: string | null;
  }> {
    const convRes = await fetch(`${baseUrl}/api/v1/conversations`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${params.accessToken}`,
      },
      body: JSON.stringify({
        clientCreationId: randomUUID(),
        title: 'Export Test',
      }),
    });
    expect(convRes.status).toBe(201);
    const conversationId = apiSuccessEnvelopeSchema(CreateConversationResponseSchema).parse(
      await convRes.json(),
    ).data.conversation.id;

    const taskRes = await pool.query<{ id: string }>(
      `INSERT INTO abi_agent_task (
         conversation_id, owner_user_id, client_request_id, request_fingerprint,
         action, status, input_snapshot, config_snapshot, accepted_at, started_at, finished_at
       )
       VALUES (
         $1, $2, $3, $4,
         'send', 'succeeded', '{"content":"Export check"}'::jsonb, '{}'::jsonb, $5, $5, $5
       )
       RETURNING id`,
      [conversationId, params.userId, randomUUID(), 'c'.repeat(64), currentNow.toISOString()],
    );
    const taskId = taskRes.rows[0]!.id;

    await pool.query(
      `INSERT INTO abi_agent_message (conversation_id, task_id, owner_user_id, role, status, content)
       VALUES ($1, $2, $3, 'assistant', 'completed', 'Q4 valid sales totaled 12345678901234567890.1234 CNY.')`,
      [conversationId, taskId, params.userId],
    );

    const saved = await exploration.saveQueryResult({
      conversationId,
      taskId,
      ownerUserId: params.userId,
      dataSourceId: params.dataSourceId,
      dataSourceName: 'Demo Orders',
      dialect: 'postgresql',
      sqlText: "SELECT label, amount FROM orders WHERE status = 'completed'",
      paramNames: [],
      referencedColumns: [
        { database: 'abi_demo', schema: 'public', table: 'orders', column: 'label' },
        { database: 'abi_demo', schema: 'public', table: 'orders', column: 'amount' },
      ],
      columns: [
        { name: 'label', logicalType: 'string' },
        { name: 'amount', logicalType: 'decimal' },
      ],
      rows: params.rows ?? [
        ['=SUM(A1:A2)', '12345678901234567890.1234'],
        ['  =CMD()', '-123.4500'],
        ['+1+1', '42.00'],
        ['@secret_marker', '0.01'],
        ['\t=1', '1.00'],
        ['\r=2', '2.00'],
      ],
      sourceTruncated: params.truncated ?? false,
      durationMs: 18,
      egressPolicyApplied: 'controlled_aggregate',
      egressDecision: 'aggregate_allowed',
    });

    let presentationId: string | null = null;
    if (params.createPresentation) {
      const pres = await exploration.savePresentation({
        conversationId,
        taskId,
        ownerUserId: params.userId,
        input: {
          title: 'Monthly Valid Sales',
          periodLabel: '2026-07 ~ 2026-12',
          caveats: ['Correlation does not imply causation.'],
          disclosures: {
            dataSourceIds: [params.dataSourceId],
            appliedMetricCodes: ['valid_sales'],
            notes: 'Cancelled orders excluded.',
          },
          blocks: [
            {
              type: 'table',
              id: 't1',
              title: 'Breakdown',
              resultId: saved.id,
              columns: [
                { column: 'label', label: 'Label' },
                { column: 'amount', label: 'Amount' },
              ],
            },
          ],
        },
      });
      presentationId = pres.id;
    }

    return { conversationId, taskId, resultId: saved.id, presentationId };
  }

  async function postExport(
    token: string,
    body: Record<string, unknown>,
    targetBaseUrl = baseUrl,
  ): Promise<Response> {
    return fetch(`${targetBaseUrl}/api/v1/exploration/exports`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(body),
    });
  }

  beforeAll(async () => {
    storageDir = mkdtempSync(join(tmpdir(), 'abi-m4-t48-storage-'));
    pool = new Pool({ connectionString: DB_URL, max: 6 });

    await applyMigrations(pool, MIGRATIONS_DIR);
    const created = await createAppInstance();
    app = created.app;
    baseUrl = created.baseUrl;
    passwords = created.passwords;
    exploration = created.exploration;
  });

  beforeEach(async () => {
    await resetState();
  });

  afterAll(async () => {
    await app?.close();
    await pool?.end();
    if (storageDir) {
      rmSync(storageDir, { recursive: true, force: true });
    }
  });

  it('streams raw CSV with formula injection defense and Markdown report with disclosures, and writes redacted audit rows', async () => {
    const admin = await createUserAndLogin({ username: 'exp_admin', roleIds: [ADMIN_ROLE_ID] });
    const { dataSourceId } = await seedDataSourceWithScope({ ownerUserId: admin.userId });
    const seeded = await seedConversationTaskResult({
      userId: admin.userId,
      accessToken: admin.accessToken,
      dataSourceId,
      truncated: true,
      createPresentation: true,
    });

    const csvRes = await postExport(admin.accessToken, {
      format: 'csv',
      resultId: seeded.resultId,
    });
    expect(csvRes.status).toBe(200);
    expect(csvRes.headers.get('content-type')).toBe('text/csv; charset=utf-8');
    expect(csvRes.headers.get('content-disposition')).toMatch(/^attachment; filename="/);
    expect(csvRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(csvRes.headers.get('x-abi-export-truncated')).toBe('true');
    expect(csvRes.headers.get('x-abi-export-row-count')).toBe('6');
    expect(csvRes.headers.get('x-abi-export-formula-guard-count')).toBe('6');

    const csvText = await csvRes.text();
    expect(csvText).toContain("'=SUM(A1:A2),12345678901234567890.1234");
    expect(csvText).toContain("'  =CMD(),-123.4500");
    expect(csvText).toContain("'+1+1,42.00");
    expect(csvText).toContain("'@secret_marker,0.01");
    expect(csvText).toContain("'\t=1,1.00");
    expect(csvText).toContain('"\'\r=2",2.00');

    const mdRes = await postExport(admin.accessToken, {
      format: 'markdown',
      presentationId: seeded.presentationId,
    });
    expect(mdRes.status).toBe(200);
    expect(mdRes.headers.get('content-type')).toBe('text/markdown; charset=utf-8');
    const mdText = await mdRes.text();
    expect(mdText).toContain('# Monthly Valid Sales');
    expect(mdText).toContain('2026-07 ~ 2026-12');
    expect(mdText).toContain('valid_sales');
    expect(mdText).toContain('Q4 valid sales totaled 12345678901234567890.1234 CNY.');
    expect(mdText).toContain('```sql');

    // Also supports taskId lookup
    const mdTaskRes = await postExport(admin.accessToken, {
      format: 'markdown',
      taskId: seeded.taskId,
    });
    expect(mdTaskRes.status).toBe(200);
    expect(await mdTaskRes.text()).toContain('# Monthly Valid Sales');

    // Verify zero cell content / SQL leaked into operation audit log
    const auditRows = await pool.query<{
      action: string;
      outcome: string;
      detail: Record<string, unknown>;
    }>(
      `SELECT action, outcome, detail
       FROM abi_operation_audit_log
       WHERE action = 'exploration.export'
       ORDER BY occurred_at ASC`,
    );
    expect(auditRows.rows).toHaveLength(3);
    for (const r of auditRows.rows) {
      expect(r.outcome).toBe('allowed');
      const raw = JSON.stringify(r.detail);
      expect(raw).not.toContain('SUM(A1:A2)');
      expect(raw).not.toContain('secret_marker');
      expect(raw).not.toContain('12345678901234567890');
      expect(raw).not.toContain('SELECT label');
    }
  });

  it('denies missing export.use, revoked grant, allow_export=false, inactive source, removed column, drift, and cross-user with single denied audit', async () => {
    const admin = await createUserAndLogin({ username: 'exp_adm2', roleIds: [ADMIN_ROLE_ID] });
    const creator = await createUserAndLogin({
      username: 'exp_creator',
      roleIds: [CREATOR_ROLE_ID],
    });
    const { dataSourceId, grantId } = await seedDataSourceWithScope({ ownerUserId: admin.userId });
    const seeded = await seedConversationTaskResult({
      userId: admin.userId,
      accessToken: admin.accessToken,
      dataSourceId,
    });

    // 1. Creator lacks export.use -> 403
    const noPermRes = await postExport(creator.accessToken, {
      format: 'csv',
      resultId: seeded.resultId,
    });
    expect(noPermRes.status).toBe(403);

    // 2. Allow export disabled -> 403
    await pool.query(`UPDATE abi_data_source SET allow_export = false WHERE id = $1`, [
      dataSourceId,
    ]);
    expect(
      (await postExport(admin.accessToken, { format: 'csv', resultId: seeded.resultId })).status,
    ).toBe(403);
    await pool.query(`UPDATE abi_data_source SET allow_export = true WHERE id = $1`, [
      dataSourceId,
    ]);

    // 3. Inactive data source -> 403
    await pool.query(`UPDATE abi_data_source SET status = 'disabled' WHERE id = $1`, [
      dataSourceId,
    ]);
    expect(
      (await postExport(admin.accessToken, { format: 'csv', resultId: seeded.resultId })).status,
    ).toBe(403);
    await pool.query(`UPDATE abi_data_source SET status = 'active' WHERE id = $1`, [dataSourceId]);

    // 4. Schema drift (drop 'amount' from snapshot) -> 403
    await pool.query(
      `UPDATE abi_data_source_schema_snapshot
       SET tables = $2::jsonb
       WHERE data_source_id = $1`,
      [
        dataSourceId,
        JSON.stringify([
          {
            database: 'abi_demo',
            schema: 'public',
            name: 'orders',
            type: 'table',
            columns: [{ name: 'label', dataType: 'text', logicalType: 'string', nullable: false }],
          },
        ]),
      ],
    );
    expect(
      (await postExport(admin.accessToken, { format: 'csv', resultId: seeded.resultId })).status,
    ).toBe(403);

    // 5. Unapproved column (remove 'amount' from approved scope) -> 403
    await pool.query(
      `DELETE FROM abi_data_source_approved_column WHERE data_source_id = $1 AND column_name = 'amount'`,
      [dataSourceId],
    );
    expect(
      (await postExport(admin.accessToken, { format: 'csv', resultId: seeded.resultId })).status,
    ).toBe(403);

    // 6. Revoked Resource Grant(use) -> 403
    await pool.query(`UPDATE abi_resource_grant SET revoked_at = now() WHERE id = $1`, [grantId]);
    expect(
      (await postExport(admin.accessToken, { format: 'csv', resultId: seeded.resultId })).status,
    ).toBe(403);

    // 7. Cross-user export attempt by another admin -> 404 + denied audit
    const otherAdmin = await createUserAndLogin({ username: 'exp_adm3', roleIds: [ADMIN_ROLE_ID] });
    expect(
      (await postExport(otherAdmin.accessToken, { format: 'csv', resultId: seeded.resultId }))
        .status,
    ).toBe(404);

    const deniedAudits = await pool.query<{ detail: Record<string, unknown> }>(
      `SELECT detail
       FROM abi_operation_audit_log
       WHERE action = 'exploration.export' AND outcome = 'denied'
       ORDER BY occurred_at ASC`,
    );
    // Exactly 1 denied audit per rejected call (7 total — no double logging!)
    expect(deniedAudits.rows).toHaveLength(7);
    const reasons = deniedAudits.rows.map((r) => r.detail.reason);
    expect(reasons.sort()).toEqual(
      [
        'missing_export_permission',
        'data_source_export_disabled',
        'data_source_inactive',
        'scope_drifted',
        'unapproved_column',
        'data_source_permission_denied',
        'cross_user_denied',
      ].sort(),
    );
    for (const r of deniedAudits.rows) {
      const raw = JSON.stringify(r.detail);
      expect(raw).not.toContain('SUM(A1:A2)');
      expect(raw).not.toContain('secret_marker');
      expect(raw).not.toContain('12345678901234567890');
    }
  });

  it('enforces row/byte limits with EXPORT_LIMIT_EXCEEDED and persists rate limit across API restart', async () => {
    const admin = await createUserAndLogin({ username: 'exp_rl', roleIds: [ADMIN_ROLE_ID] });
    const { dataSourceId } = await seedDataSourceWithScope({ ownerUserId: admin.userId });

    // Row limit check
    const manyRows = Array.from({ length: 120 }, (_, i) => [`r${i}`, '1.00']);
    const rowSeeded = await seedConversationTaskResult({
      userId: admin.userId,
      accessToken: admin.accessToken,
      dataSourceId,
      rows: manyRows,
    });
    await pool.query(
      `UPDATE abi_system_setting SET value = '100'::jsonb WHERE key = 'exploration.exportMaxRows'`,
    );
    const rowLimitRes = await postExport(admin.accessToken, {
      format: 'csv',
      resultId: rowSeeded.resultId,
    });
    expect(rowLimitRes.status).toBe(400);
    expect(((await rowLimitRes.json()) as { errorCode: string }).errorCode).toBe(
      'EXPORT_LIMIT_EXCEEDED',
    );

    // Reset row limit and test persistent rate limit across restart.
    // The oversized maxRows rejection above must NOT consume a 5/min quota slot.
    await pool.query(
      `UPDATE abi_system_setting SET value = '5000'::jsonb WHERE key = 'exploration.exportMaxRows'`,
    );
    const smallSeeded = await seedConversationTaskResult({
      userId: admin.userId,
      accessToken: admin.accessToken,
      dataSourceId,
    });

    // Calls #1, #2, and #3 on instance 1 succeed
    expect(
      (await postExport(admin.accessToken, { format: 'csv', resultId: smallSeeded.resultId }))
        .status,
    ).toBe(200);
    expect(
      (await postExport(admin.accessToken, { format: 'csv', resultId: smallSeeded.resultId }))
        .status,
    ).toBe(200);
    expect(
      (await postExport(admin.accessToken, { format: 'csv', resultId: smallSeeded.resultId }))
        .status,
    ).toBe(200);

    // Restart NestJS app completely against the same PG 18 & clock
    await app.close();
    const restarted = await createAppInstance();
    app = restarted.app;
    baseUrl = restarted.baseUrl;
    passwords = restarted.passwords;
    exploration = restarted.exploration;

    // Calls #4 and #5 on restarted instance succeed
    expect(
      (
        await postExport(
          admin.accessToken,
          { format: 'csv', resultId: smallSeeded.resultId },
          baseUrl,
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await postExport(
          admin.accessToken,
          { format: 'csv', resultId: smallSeeded.resultId },
          baseUrl,
        )
      ).status,
    ).toBe(200);

    // Call #6 on restarted instance MUST be rejected with 429 RATE_LIMITED and Retry-After
    const blockedRes = await postExport(
      admin.accessToken,
      { format: 'csv', resultId: smallSeeded.resultId },
      baseUrl,
    );
    expect(blockedRes.status).toBe(429);
    const retryAfter = Number.parseInt(blockedRes.headers.get('retry-after') ?? '', 10);
    expect(retryAfter).toBeGreaterThanOrEqual(1);
    expect(retryAfter).toBeLessThanOrEqual(60);
    expect(((await blockedRes.json()) as { errorCode: string }).errorCode).toBe('RATE_LIMITED');
  });
});
