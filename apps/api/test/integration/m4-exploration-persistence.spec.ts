import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ConversationExplorationSummarySchema,
  CreateConversationResponseSchema,
  DataRetentionPurgeResponseSchema,
  EXPLORATION_RESULT_MAX_BYTES,
  EXPLORATION_RESULT_MAX_ROWS,
  ExplorationQueryResultReadResponseSchema,
  SkillListResponseSchema,
  apiSuccessEnvelopeSchema,
} from '@abi/shared';
import { RequestMethod, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import cookieParser from 'cookie-parser';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DataRetentionService } from '../../src/agent/data-retention.service.js';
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
const DAY_MS = 86_400_000;

describe('M4-5 Exploration persistence, live re-read authz, retention & X06 skills (real PG 18)', () => {
  let pool: pg.Pool;
  let storageDir: string;
  let app: INestApplication;
  let baseUrl: string;
  let passwords: PasswordService;
  let retention: DataRetentionService;
  let exploration: ExplorationPersistenceService;

  let currentNow = new Date('2026-12-31T12:00:00.000Z');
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
      jwtSecret: 'm4-t44-integration-jwt-secret-32-chars!!',
      dataSourceSecretKey: Buffer.alloc(32, 44).toString('base64'),
      bootstrapAdminToken: 'bootstrap-secret-token-for-m4-t44-tests-64-chars-abcdef0123456789',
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
    currentNow = new Date('2026-12-31T12:00:00.000Z');
    await resetPlatformTables(pool, { resetSystemSettings: false });
    await pool.query(`DELETE FROM abi_system_setting WHERE key = 'explorationResult.retentionDays'`);
  }

  async function createUserAndLogin(params: {
    username: string;
    roleIds: string[];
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

    const loginRes = await fetch(`${baseUrl}/api/v1/auth/login`, {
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
    columns?: string[];
  }): Promise<{ dataSourceId: string; grantId: string }> {
    const cols = params.columns ?? ['month', 'currency', 'net_sales'];
    const dsRes = await pool.query<{ id: string }>(
      `INSERT INTO abi_data_source (
         name, dialect, status, is_demo, egress_policy, allow_export,
         host, port, database_name, default_schema, username, created_by, updated_by
       )
       VALUES (
         'Demo Orders', 'postgresql', 'active', false, 'controlled_aggregate', true,
         '127.0.0.1', 5432, 'abi_demo', 'public', 'abi_demo_ro', $1, $1
       )
       RETURNING id`,
      [params.ownerUserId],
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
          dataType: name === 'net_sales' ? 'numeric' : 'text',
          logicalType: name === 'net_sales' ? 'decimal' : 'string',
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

  async function seedConversationAndTask(params: {
    userId: string;
    accessToken: string;
    title?: string;
  }): Promise<{ conversationId: string; taskId: string }> {
    const convRes = await fetch(`${baseUrl}/api/v1/conversations`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${params.accessToken}`,
      },
      body: JSON.stringify({
        clientCreationId: randomUUID(),
        title: params.title ?? 'Exploration Test',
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
         'send', 'succeeded', '{"content":"Monthly valid sales"}'::jsonb, '{}'::jsonb, $5, $5, $5
       )
       RETURNING id`,
      [conversationId, params.userId, randomUUID(), 'c'.repeat(64), currentNow.toISOString()],
    );
    const taskId = taskRes.rows[0]!.id;

    await pool.query(
      `INSERT INTO abi_agent_message (conversation_id, task_id, owner_user_id, role, status, content)
       VALUES ($1, $2, $3, 'assistant', 'completed', 'Here is your analysis.')`,
      [conversationId, taskId, params.userId],
    );

    return { conversationId, taskId };
  }

  beforeAll(async () => {
    storageDir = mkdtempSync(join(tmpdir(), 'abi-m4-t44-storage-'));
    pool = new Pool({ connectionString: DB_URL, max: 6 });

    // Verify 0021 applies idempotently under least-privilege app role.
    await applyMigrations(pool, MIGRATIONS_DIR);
    const rerun = await applyMigrations(pool, MIGRATIONS_DIR);
    expect(rerun.appliedNow).toEqual([]);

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

    app = moduleRef.createNestApplication();
    app.use(cookieParser());
    app.use(requestContextMiddleware);
    app.setGlobalPrefix('api/v1', {
      exclude: [
        { path: 'health', method: RequestMethod.GET },
        { path: 'ready', method: RequestMethod.GET },
      ],
    });
    await app.init();
    await app.listen(0, '127.0.0.1');
    const addr = app.getHttpServer().address();
    baseUrl = `http://127.0.0.1:${addr.port}`;

    passwords = app.get(PasswordService);
    retention = app.get(DataRetentionService);
    exploration = app.get(ExplorationPersistenceService);
  });

  beforeEach(async () => {
    await resetState();
  });

  afterAll(async () => {
    if (pool) {
      await pool.query(
        `INSERT INTO abi_system_setting (key, value, version)
         VALUES ('explorationResult.retentionDays', '7'::jsonb, 1)
         ON CONFLICT (key) DO NOTHING`,
      );
    }
    if (app) await app.close();
    if (pool) await pool.end();
    if (storageDir) rmSync(storageDir, { recursive: true, force: true });
  });

  it('defaults conversation exploration columns and exposes all 4 built-in verified skills', async () => {
    const alice = await createUserAndLogin({ username: 'alice', roleIds: [ADMIN_ROLE_ID] });
    const { conversationId } = await seedConversationAndTask({
      userId: alice.userId,
      accessToken: alice.accessToken,
    });

    const convRow = await pool.query<{
      active_data_source_mode: string;
      active_data_source_id: string | null;
      confirmed_context: Record<string, unknown>;
    }>(
      `SELECT active_data_source_mode, active_data_source_id, confirmed_context
       FROM abi_agent_conversation WHERE id = $1`,
      [conversationId],
    );
    expect(convRow.rows[0]).toEqual({
      active_data_source_mode: 'none',
      active_data_source_id: null,
      confirmed_context: {},
    });

    const skillsRes = await fetch(`${baseUrl}/api/v1/skills`, {
      headers: { authorization: `Bearer ${alice.accessToken}` },
    });
    expect(skillsRes.status).toBe(200);
    const skillsData = apiSuccessEnvelopeSchema(SkillListResponseSchema).parse(
      await skillsRes.json(),
    ).data;
    expect(skillsData.items.map((s) => s.id).sort()).toEqual([
      'data-discovery',
      'sql-development',
      'structured-answer',
      'trend-analysis',
    ]);
  });

  it('bounds persisted results to 2,000 rows and 2 MiB and validates S11 presentations', async () => {
    const alice = await createUserAndLogin({ username: 'alice', roleIds: [ADMIN_ROLE_ID] });
    const { dataSourceId } = await seedDataSourceWithScope({ ownerUserId: alice.userId });
    const { conversationId, taskId } = await seedConversationAndTask({
      userId: alice.userId,
      accessToken: alice.accessToken,
    });

    // 1. Row cap (2,050 -> 2,000)
    const manyRows = Array.from({ length: 2_050 }, (_, i) => [
      '2026-12',
      'CNY',
      `${i}.00`,
    ]);
    const rowCapped = await exploration.saveQueryResult({
      conversationId,
      taskId,
      ownerUserId: alice.userId,
      dataSourceId,
      dataSourceName: 'Demo Orders',
      dialect: 'postgresql',
      sqlText: 'SELECT month, currency, net_sales FROM orders',
      paramNames: [],
      referencedColumns: [
        { database: 'abi_demo', schema: 'public', table: 'orders', column: 'month' },
        { database: 'abi_demo', schema: 'public', table: 'orders', column: 'currency' },
        { database: 'abi_demo', schema: 'public', table: 'orders', column: 'net_sales' },
      ],
      columns: [
        { name: 'month', logicalType: 'string' },
        { name: 'currency', logicalType: 'string' },
        { name: 'net_sales', logicalType: 'decimal' },
      ],
      rows: manyRows,
      sourceTruncated: false,
      durationMs: 25,
      egressPolicyApplied: 'controlled_aggregate',
      egressDecision: 'aggregate_allowed',
    });
    expect(rowCapped.rowCount).toBe(EXPLORATION_RESULT_MAX_ROWS);
    expect(rowCapped.truncated).toBe(true);
    expect(rowCapped.truncationReason).toBe('row_limit');

    // 2. Byte cap (>2 MiB UTF-8 JSON)
    const bigStr = '中'.repeat(34_000);
    const byteCapped = await exploration.saveQueryResult({
      conversationId,
      taskId,
      ownerUserId: alice.userId,
      dataSourceId,
      dataSourceName: 'Demo Orders',
      dialect: 'postgresql',
      sqlText: 'SELECT month, currency, net_sales FROM orders',
      paramNames: [],
      referencedColumns: [
        { database: 'abi_demo', schema: 'public', table: 'orders', column: 'month' },
      ],
      columns: [
        { name: 'month', logicalType: 'string' },
        { name: 'currency', logicalType: 'string' },
        { name: 'net_sales', logicalType: 'decimal' },
      ],
      rows: Array.from({ length: 30 }, () => ['2026-12', bigStr, '1.00']),
      sourceTruncated: false,
      durationMs: 40,
      egressPolicyApplied: 'controlled_detail',
      egressDecision: 'detail_allowed',
    });
    expect(byteCapped.truncated).toBe(true);
    expect(byteCapped.truncationReason).toBe('byte_limit');
    expect(byteCapped.rowsByteSize).toBeLessThanOrEqual(EXPLORATION_RESULT_MAX_BYTES);

    // 3. S11 Presentation referencing valid resultId
    const presentation = await exploration.savePresentation({
      conversationId,
      taskId,
      ownerUserId: alice.userId,
      input: {
        title: 'Monthly Valid Sales',
        periodLabel: '2026-12',
        caveats: ['Amounts split by currency.'],
        disclosures: { dataSourceIds: [dataSourceId], appliedMetricCodes: ['valid_sales'] },
        blocks: [
          {
            type: 'kpi_cards',
            id: 'k1',
            items: [{ id: 'total', label: 'Sales', resultId: rowCapped.id, column: 'net_sales' }],
          },
          {
            type: 'table',
            id: 't1',
            resultId: rowCapped.id,
            columns: [{ column: 'month' }, { column: 'currency' }, { column: 'net_sales' }],
          },
          {
            type: 'chart',
            id: 'c1',
            resultId: rowCapped.id,
            chartType: 'bar',
            xColumn: 'month',
            series: [{ column: 'net_sales' }],
            groupByColumn: 'currency',
          },
        ],
      },
    });
    expect(presentation.validatedResultIds).toEqual([rowCapped.id]);

    // 4. Clarification record
    const clarification = await exploration.createClarification({
      conversationId,
      taskId,
      ownerUserId: alice.userId,
      question: 'Which currency should be displayed?',
      ambiguityTags: ['currency'],
      options: [
        { id: 'cny', label: 'CNY' },
        { id: 'usd', label: 'USD' },
      ],
      allowFreeText: true,
    });
    expect(clarification.status).toBe('open');

    // Summary endpoint exposes redacted metadata only (no business rows / sqlText).
    const summaryRes = await fetch(
      `${baseUrl}/api/v1/conversations/${conversationId}/exploration`,
      { headers: { authorization: `Bearer ${alice.accessToken}` } },
    );
    expect(summaryRes.status).toBe(200);
    const summary = apiSuccessEnvelopeSchema(ConversationExplorationSummarySchema).parse(
      await summaryRes.json(),
    ).data;
    expect(summary.results).toHaveLength(2);
    expect(summary.results.every((r) => r.sqlText === null)).toBe(true);
    expect(summary.presentations).toHaveLength(1);
    expect(summary.clarifications).toHaveLength(1);
  });

  it('enforces real-time re-read checks for owner, scope removal, drift, source disable, and grant revoke', async () => {
    const alice = await createUserAndLogin({ username: 'alice', roleIds: [ADMIN_ROLE_ID] });
    const bob = await createUserAndLogin({ username: 'bob', roleIds: [CREATOR_ROLE_ID] });
    const { dataSourceId, grantId } = await seedDataSourceWithScope({ ownerUserId: alice.userId });
    const { conversationId, taskId } = await seedConversationAndTask({
      userId: alice.userId,
      accessToken: alice.accessToken,
    });

    const saved = await exploration.saveQueryResult({
      conversationId,
      taskId,
      ownerUserId: alice.userId,
      dataSourceId,
      dataSourceName: 'Demo Orders',
      dialect: 'postgresql',
      sqlText: 'SELECT month, net_sales FROM orders',
      paramNames: [],
      referencedColumns: [
        { database: 'abi_demo', schema: 'public', table: 'orders', column: 'month' },
        { database: 'abi_demo', schema: 'public', table: 'orders', column: 'net_sales' },
      ],
      columns: [
        { name: 'month', logicalType: 'string' },
        { name: 'net_sales', logicalType: 'decimal' },
      ],
      rows: [['2026-12', '8888.88']],
      sourceTruncated: false,
      durationMs: 12,
      egressPolicyApplied: 'controlled_aggregate',
      egressDecision: 'aggregate_allowed',
    });

    // 1. Authorized owner reads full rows & SQL.
    const okRes = await fetch(`${baseUrl}/api/v1/exploration/results/${saved.id}`, {
      headers: { authorization: `Bearer ${alice.accessToken}` },
    });
    expect(okRes.status).toBe(200);
    const okData = apiSuccessEnvelopeSchema(ExplorationQueryResultReadResponseSchema).parse(
      await okRes.json(),
    ).data;
    expect(okData.availability).toBe('available');
    if (okData.availability === 'available') {
      expect(okData.rows).toEqual([['2026-12', '8888.88']]);
      expect(okData.result.sqlText).toBe('SELECT month, net_sales FROM orders');
    }

    // 2. Other user gets 404.
    const bobRes = await fetch(`${baseUrl}/api/v1/exploration/results/${saved.id}`, {
      headers: { authorization: `Bearer ${bob.accessToken}` },
    });
    expect(bobRes.status).toBe(404);

    // 3. Column removed from Approved Scope -> unapproved_column
    await pool.query(
      `DELETE FROM abi_data_source_approved_column
       WHERE data_source_id = $1 AND column_name = 'net_sales'`,
      [dataSourceId],
    );
    const unapprovedData = apiSuccessEnvelopeSchema(ExplorationQueryResultReadResponseSchema).parse(
      await (
        await fetch(`${baseUrl}/api/v1/exploration/results/${saved.id}`, {
          headers: { authorization: `Bearer ${alice.accessToken}` },
        })
      ).json(),
    ).data;
    expect(unapprovedData.availability).toBe('redacted');
    if (unapprovedData.availability === 'redacted') {
      expect(unapprovedData.reason).toBe('unapproved_column');
      expect(unapprovedData.result.sqlText).toBeNull();
    }

    // Restore approved column, then drop it from schema snapshot -> scope_drifted
    await pool.query(
      `INSERT INTO abi_data_source_approved_column (
         data_source_id, database_name, schema_name, table_name, column_name,
         egress_mode, approved_by
       )
       VALUES ($1, 'abi_demo', 'public', 'orders', 'net_sales', 'inherit', $2)`,
      [dataSourceId, alice.userId],
    );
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
            columns: [{ name: 'month', dataType: 'text', logicalType: 'string', nullable: false }],
          },
        ]),
      ],
    );
    const driftedData = apiSuccessEnvelopeSchema(ExplorationQueryResultReadResponseSchema).parse(
      await (
        await fetch(`${baseUrl}/api/v1/exploration/results/${saved.id}`, {
          headers: { authorization: `Bearer ${alice.accessToken}` },
        })
      ).json(),
    ).data;
    expect(driftedData.availability).toBe('redacted');
    if (driftedData.availability === 'redacted') {
      expect(driftedData.reason).toBe('scope_drifted');
    }

    // 4. Disable data source -> data_source_inactive
    await pool.query(`UPDATE abi_data_source SET status = 'disabled' WHERE id = $1`, [
      dataSourceId,
    ]);
    const inactiveData = apiSuccessEnvelopeSchema(ExplorationQueryResultReadResponseSchema).parse(
      await (
        await fetch(`${baseUrl}/api/v1/exploration/results/${saved.id}`, {
          headers: { authorization: `Bearer ${alice.accessToken}` },
        })
      ).json(),
    ).data;
    expect(inactiveData.availability).toBe('redacted');
    if (inactiveData.availability === 'redacted') {
      expect(inactiveData.reason).toBe('data_source_inactive');
    }

    // 5. Re-enable data source, revoke grant -> permission_denied
    await pool.query(`UPDATE abi_data_source SET status = 'active' WHERE id = $1`, [dataSourceId]);
    await pool.query(`UPDATE abi_resource_grant SET revoked_at = now() WHERE id = $1`, [grantId]);
    const revokedData = apiSuccessEnvelopeSchema(ExplorationQueryResultReadResponseSchema).parse(
      await (
        await fetch(`${baseUrl}/api/v1/exploration/results/${saved.id}`, {
          headers: { authorization: `Bearer ${alice.accessToken}` },
        })
      ).json(),
    ).data;
    expect(revokedData.availability).toBe('redacted');
    if (revokedData.availability === 'redacted') {
      expect(revokedData.reason).toBe('permission_denied');
    }
  });

  it('purges only expired result row snapshots after 7 days while preserving metadata and cascades on delete', async () => {
    const alice = await createUserAndLogin({ username: 'alice', roleIds: [ADMIN_ROLE_ID] });
    const { dataSourceId } = await seedDataSourceWithScope({ ownerUserId: alice.userId });
    const { conversationId, taskId } = await seedConversationAndTask({
      userId: alice.userId,
      accessToken: alice.accessToken,
    });

    const saved = await exploration.saveQueryResult({
      conversationId,
      taskId,
      ownerUserId: alice.userId,
      dataSourceId,
      dataSourceName: 'Demo Orders',
      dialect: 'postgresql',
      sqlText: 'SELECT month, net_sales FROM orders',
      paramNames: [],
      referencedColumns: [
        { database: 'abi_demo', schema: 'public', table: 'orders', column: 'month' },
        { database: 'abi_demo', schema: 'public', table: 'orders', column: 'net_sales' },
      ],
      columns: [
        { name: 'month', logicalType: 'string' },
        { name: 'net_sales', logicalType: 'decimal' },
      ],
      rows: [['2026-12', '500.00']],
      sourceTruncated: false,
      durationMs: 9,
      egressPolicyApplied: 'controlled_aggregate',
      egressDecision: 'aggregate_allowed',
    });

    await exploration.savePresentation({
      conversationId,
      taskId,
      ownerUserId: alice.userId,
      input: {
        title: 'Summary',
        caveats: [],
        disclosures: { dataSourceIds: [dataSourceId] },
        blocks: [{ type: 'table', id: 't1', resultId: saved.id, columns: [{ column: 'month' }] }],
      },
    });
    await exploration.createClarification({
      conversationId,
      taskId,
      ownerUserId: alice.userId,
      question: 'Confirm period?',
      ambiguityTags: ['time_range'],
    });

    // At +6 days: NOT purged.
    const day6 = new Date(currentNow.getTime() + 6 * DAY_MS);
    const earlyPurge = await retention.purgeExpiredData({ nowOverride: day6, batchSize: 10 });
    expect(DataRetentionPurgeResponseSchema.parse(earlyPurge).purgedExplorationResults).toBe(0);

    // At +8 days: row snapshot purged, metadata & conversation preserved!
    currentNow = new Date(currentNow.getTime() + 8 * DAY_MS);
    const latePurge = await retention.purgeExpiredData({ nowOverride: currentNow, batchSize: 10 });
    expect(DataRetentionPurgeResponseSchema.parse(latePurge)).toMatchObject({
      explorationResultRetentionDays: 7,
      purgedExplorationResults: 1,
    });

    // DB row still exists with rows = NULL, rows_byte_size = 0, rows_purged_at IS NOT NULL
    const rowCheck = await pool.query<{
      rows: unknown;
      rows_byte_size: number;
      rows_purged_at: Date | null;
    }>(
      `SELECT rows, rows_byte_size, rows_purged_at
       FROM abi_exploration_query_result WHERE id = $1`,
      [saved.id],
    );
    expect(rowCheck.rows[0]?.rows).toBeNull();
    expect(rowCheck.rows[0]?.rows_byte_size).toBe(0);
    expect(rowCheck.rows[0]?.rows_purged_at).not.toBeNull();

    // Conversation messages still exist.
    const msgCheck = await pool.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM abi_agent_message WHERE conversation_id = $1`,
      [conversationId],
    );
    expect(msgCheck.rows[0]?.cnt).toBe(1);

    // Refresh session after advancing test clock past JWT TTL (+8 days).
    const reloginRes = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'alice', password: 'Password123!' }),
    });
    expect(reloginRes.status).toBe(200);
    const freshToken = ((await reloginRes.json()) as { data: { accessToken: string } }).data
      .accessToken;

    // Re-read returns redacted expired placeholder.
    const expiredReadRes = await fetch(`${baseUrl}/api/v1/exploration/results/${saved.id}`, {
      headers: { authorization: `Bearer ${freshToken}` },
    });
    expect(expiredReadRes.status).toBe(200);
    const expiredRead = apiSuccessEnvelopeSchema(ExplorationQueryResultReadResponseSchema).parse(
      await expiredReadRes.json(),
    ).data;
    expect(expiredRead.availability).toBe('redacted');
    if (expiredRead.availability === 'redacted') {
      expect(expiredRead.reason).toBe('expired');
      expect(expiredRead.result.rowsPurgedAt).not.toBeNull();
    }

    // Deleting conversation immediately cascades and deletes all 3 exploration tables.
    const delRes = await fetch(`${baseUrl}/api/v1/conversations/${conversationId}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${freshToken}` },
    });
    expect(delRes.status).toBe(200);

    for (const table of [
      'abi_exploration_query_result',
      'abi_exploration_presentation',
      'abi_exploration_clarification',
    ]) {
      const cnt = await pool.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt FROM ${table} WHERE conversation_id = $1`,
        [conversationId],
      );
      expect(cnt.rows[0]?.cnt).toBe(0);
    }
  });
});
