import { readFileSync } from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  EgressModelPayloadSchema,
  OperationAuditListResponseSchema,
  SystemSettingsResponseSchema,
  type SystemSettingItem,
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
import { computeSqlFingerprint } from '../../src/data/controlled-query.service.js';
import { EgressGateService } from '../../src/data/egress-gate.service.js';
import { generateTaskEgressSalt } from '../../src/data/egress-gate.js';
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
const MIGRATION_0022_SQL = readFileSync(
  resolve(MIGRATIONS_DIR, '0022_m4_exploration_settings.sql'),
  'utf8',
);

const ADMIN_ROLE_ID = 'a1b00000-0000-4000-8000-000000000001';
const CREATOR_ROLE_ID = 'a1b00000-0000-4000-8000-000000000002';
const RESULT_ID = '11111111-1111-4111-8111-111111111111';
const TASK_ID = '33333333-3333-4333-8333-333333333333';

describe('M4-4 Three-tier Egress Gate, migration 0022 settings & disclosure audit (real PG 18)', () => {
  let adminPool: pg.Pool;
  let storageDir: string;
  let app: INestApplication;
  let baseUrl: string;
  let passwords: PasswordService;
  let egressGate: EgressGateService;
  const fixedNow = new Date('2026-12-31T10:00:00.000Z');
  const testClock: Clock = { now: () => new Date(fixedNow.getTime()) };

  function makeConfig(): AppConfig {
    return {
      nodeEnv: 'test',
      port: 0,
      host: '127.0.0.1',
      platformDbUrl: DB_URL,
      platformDbPoolMax: 6,
      jwtSecret: 'm4-t43-integration-jwt-secret-32-chars!',
      dataSourceSecretKey: Buffer.alloc(32, 11).toString('base64'),
      bootstrapAdminToken: 'm4-t43-bootstrap-token-for-tests-64-chars-abcdef0123456789000',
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
    await adminPool.query('DELETE FROM abi_resource_grant');
    await adminPool.query('DELETE FROM abi_data_source_approved_column');
    await adminPool.query('DELETE FROM abi_data_source_schema_snapshot');
    await adminPool.query('DELETE FROM abi_data_source_secret');
    await adminPool.query('DELETE FROM abi_data_source');
    await adminPool.query('DELETE FROM abi_user_session');
    await adminPool.query('DELETE FROM abi_role_member');
    await adminPool.query('DELETE FROM abi_operation_audit_log');
    await adminPool.query('DELETE FROM abi_access_log');
    await adminPool.query('DELETE FROM abi_user');
    await adminPool.query(
      `UPDATE abi_system_setting SET version = 1, updated_by = NULL, updated_at = now(),
         value = CASE key
           WHEN 'explorationResult.retentionDays' THEN '7'::jsonb
           WHEN 'exploration.maxModelRows' THEN '50'::jsonb
           WHEN 'exploration.maxModelBytes' THEN '16384'::jsonb
           WHEN 'exploration.maxModelCellChars' THEN '256'::jsonb
           WHEN 'exploration.exportMaxRows' THEN '5000'::jsonb
           WHEN 'exploration.exportMaxBytes' THEN '10485760'::jsonb
           WHEN 'exploration.exportRateLimitPerUserPerMinute' THEN '5'::jsonb
           WHEN 'agent.maxModelCallsPerTask' THEN '10'::jsonb
           WHEN 'agent.maxToolCallsPerTask' THEN '15'::jsonb
           ELSE value
         END
       WHERE key IN (
         'explorationResult.retentionDays',
         'exploration.maxModelRows',
         'exploration.maxModelBytes',
         'exploration.maxModelCellChars',
         'exploration.exportMaxRows',
         'exploration.exportMaxBytes',
         'exploration.exportRateLimitPerUserPerMinute',
         'agent.maxModelCallsPerTask',
         'agent.maxToolCallsPerTask'
       )`,
    );
  }

  async function createUserAndLogin(username: string, roleId: string) {
    const hash = await passwords.hashPassword('StrongPass#2026');
    const userRes = await adminPool.query<{ id: string }>(
      `INSERT INTO abi_user (username, display_name, password_hash, status)
       VALUES ($1, $1, $2, 'active')
       RETURNING id`,
      [username, hash],
    );
    const userId = userRes.rows[0]!.id;
    await adminPool.query(
      `INSERT INTO abi_role_member (role_id, user_id) VALUES ($1, $2)`,
      [roleId, userId],
    );
    const loginRes = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username, password: 'StrongPass#2026' }),
    });
    expect(loginRes.status).toBe(200);
    const body = (await loginRes.json()) as { data: { accessToken: string } };
    return { userId, username, accessToken: body.data.accessToken };
  }

  async function seedDataSourceWithScope(policy: 'metadata_only' | 'controlled_aggregate' | 'controlled_detail') {
    const dsRes = await adminPool.query<{ id: string }>(
      `INSERT INTO abi_data_source (
         name, dialect, status, egress_policy, allow_export,
         host, port, database_name, default_schema, username
       ) VALUES ($1, 'postgresql', 'active', $2, true, '127.0.0.1', 5432, 'abi_demo', 'public', 'abi_demo_ro')
       RETURNING id`,
      [`egress-ds-${policy}`, policy],
    );
    const dsId = dsRes.rows[0]!.id;
    const snapshotTables = [
      {
        database: 'abi_demo',
        schema: 'public',
        name: 'customers',
        type: 'table',
        columns: [
          { name: 'id', dataType: 'integer', logicalType: 'integer', nullable: false },
          { name: 'name', dataType: 'text', logicalType: 'string', nullable: false },
          { name: 'email', dataType: 'text', logicalType: 'string', nullable: false },
          { name: 'notes', dataType: 'text', logicalType: 'string', nullable: true },
          { name: 'phone', dataType: 'text', logicalType: 'string', nullable: true },
        ],
      },
      {
        database: 'abi_demo',
        schema: 'public',
        name: 'orders',
        type: 'table',
        columns: [
          { name: 'id', dataType: 'integer', logicalType: 'integer', nullable: false },
          { name: 'customer_id', dataType: 'integer', logicalType: 'integer', nullable: false },
          { name: 'currency', dataType: 'text', logicalType: 'string', nullable: false },
          { name: 'total_amount', dataType: 'numeric', logicalType: 'decimal', nullable: false },
        ],
      },
    ];
    await adminPool.query(
      `INSERT INTO abi_data_source_schema_snapshot (
         data_source_id, database_name, schema_fingerprint, status, truncated, tables, synced_at
       ) VALUES ($1, 'abi_demo', $2, 'ok', false, $3::jsonb, now())`,
      [dsId, 'a'.repeat(64), JSON.stringify(snapshotTables)],
    );

    const cols: Array<[string, string, string, string | null]> = [
      ['customers', 'id', 'inherit', null],
      ['customers', 'name', policy === 'metadata_only' ? 'block_egress' : 'masked', policy === 'metadata_only' ? null : 'partial_mask'],
      ['customers', 'email', policy === 'metadata_only' ? 'block_egress' : 'masked', policy === 'metadata_only' ? null : 'hash'],
      ['customers', 'notes', policy === 'metadata_only' ? 'block_egress' : 'masked', policy === 'metadata_only' ? null : 'redact'],
      ['customers', 'phone', 'block_egress', null],
      ['orders', 'id', 'inherit', null],
      ['orders', 'customer_id', 'inherit', null],
      ['orders', 'currency', 'inherit', null],
      ['orders', 'total_amount', 'inherit', null],
    ];
    for (const [table, col, mode, rule] of cols) {
      await adminPool.query(
        `INSERT INTO abi_data_source_approved_column (
           data_source_id, database_name, schema_name, table_name, column_name, egress_mode, masking_rule
         ) VALUES ($1, 'abi_demo', 'public', $2, $3, $4, $5)`,
        [dsId, table, col, mode, rule],
      );
    }
    return dsId;
  }

  beforeAll(async () => {
    storageDir = mkdtempSync(resolve(tmpdir(), 'abi-m4-t43-'));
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

    const address = app.getHttpServer().address() as { port: number };
    baseUrl = `http://127.0.0.1:${address.port}`;
    passwords = app.get(PasswordService);
    egressGate = app.get(EgressGateService);
  });

  beforeEach(async () => {
    await resetState();
  });

  afterAll(async () => {
    try {
      await resetState();
    } finally {
      await app?.close();
      await adminPool?.end();
      if (storageDir) rmSync(storageDir, { recursive: true, force: true });
    }
  });

  it('applies migration 0022 idempotently without overwriting customized admin budgets, and enforces settings RBAC/bounds/audit', async () => {
    const admin = await createUserAndLogin('admin_m4', ADMIN_ROLE_ID);
    const creator = await createUserAndLogin('creator_m4', CREATOR_ROLE_ID);

    // Check migration 0022 defaults via HTTP GET /system/settings
    const getRes = await fetch(`${baseUrl}/api/v1/system/settings`, {
      headers: { authorization: `Bearer ${admin.accessToken}` },
    });
    expect(getRes.status).toBe(200);
    const settings = SystemSettingsResponseSchema.parse(
      ((await getRes.json()) as { data: unknown }).data,
    );
    const byKey = new Map<string, SystemSettingItem>(settings.items.map((i) => [i.key, i]));
    expect(byKey.get('explorationResult.retentionDays')?.value).toBe(7);
    expect(byKey.get('exploration.maxModelRows')?.value).toBe(50);
    expect(byKey.get('exploration.maxModelBytes')?.value).toBe(16_384);
    expect(byKey.get('exploration.maxModelCellChars')?.value).toBe(256);
    expect(byKey.get('exploration.exportMaxRows')?.value).toBe(5_000);
    expect(byKey.get('exploration.exportMaxBytes')?.value).toBe(10_485_760);
    expect(byKey.get('exploration.exportRateLimitPerUserPerMinute')?.value).toBe(5);
    expect(byKey.get('agent.maxModelCallsPerTask')?.value).toBe(10);
    expect(byKey.get('agent.maxToolCallsPerTask')?.value).toBe(15);

    // Creator lacks system.settings.write -> 403
    const forbiddenRes = await fetch(`${baseUrl}/api/v1/system/settings`, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${creator.accessToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        items: [{ key: 'exploration.maxModelRows', value: 10, version: 1 }],
      }),
    });
    expect(forbiddenRes.status).toBe(403);

    // Server upper bound enforced -> 400
    const overBoundRes = await fetch(`${baseUrl}/api/v1/system/settings`, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${admin.accessToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        items: [{ key: 'exploration.maxModelRows', value: 9999, version: 1 }],
      }),
    });
    expect(overBoundRes.status).toBe(400);

    // Valid update -> 200, version incremented, same-tx audit recorded
    const updateRes = await fetch(`${baseUrl}/api/v1/system/settings`, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${admin.accessToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        items: [
          { key: 'exploration.maxModelRows', value: 2, version: 1 },
          { key: 'agent.maxToolCallsPerTask', value: 20, version: 1 },
        ],
      }),
    });
    expect(updateRes.status).toBe(200);

    // Stale version -> 409 CONFLICT
    const conflictRes = await fetch(`${baseUrl}/api/v1/system/settings`, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${admin.accessToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        items: [{ key: 'exploration.maxModelRows', value: 3, version: 1 }],
      }),
    });
    expect(conflictRes.status).toBe(409);

    // Re-running migration 0022 SQL must be idempotent and MUST NOT overwrite admin customization
    await adminPool.query(MIGRATION_0022_SQL);
    const verifyDb = await adminPool.query<{ key: string; value: number; version: number }>(
      `SELECT key, value, version FROM abi_system_setting
       WHERE key IN ('exploration.maxModelRows', 'agent.maxToolCallsPerTask')
       ORDER BY key ASC`,
    );
    expect(verifyDb.rows).toEqual([
      { key: 'agent.maxToolCallsPerTask', value: 20, version: 2 },
      { key: 'exploration.maxModelRows', value: 2, version: 2 },
    ]);

    const auditRes = await adminPool.query<{ resource_id: string }>(
      `SELECT resource_id FROM abi_operation_audit_log WHERE action = 'system.settings.update' ORDER BY resource_id ASC`,
    );
    expect(auditRes.rows.map((r) => r.resource_id)).toEqual([
      'agent.maxToolCallsPerTask',
      'exploration.maxModelRows',
    ]);
  });

  it('enforces all three egress tiers with live PG catalog/limits and writes zero-value agent.data_egress audits', async () => {
    const admin = await createUserAndLogin('admin_egress', ADMIN_ROLE_ID);

    // Tighten maxModelRows to 2 via HTTP settings API to prove live DB limit enforcement
    const capRes = await fetch(`${baseUrl}/api/v1/system/settings`, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${admin.accessToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        items: [{ key: 'exploration.maxModelRows', value: 2, version: 1 }],
      }),
    });
    expect(capRes.status).toBe(200);

    const dsMetaId = await seedDataSourceWithScope('metadata_only');
    const dsAggId = await seedDataSourceWithScope('controlled_aggregate');
    const dsDetailId = await seedDataSourceWithScope('controlled_detail');
    const taskSalt = generateTaskEgressSalt();

    // 1. metadata_only -> zero cell/aggregate values even when aggregate query is run
    const metaSql = `SELECT currency, SUM(total_amount) AS sales FROM orders GROUP BY currency`;
    const metaEval = await egressGate.gateAndAudit({
      resultId: RESULT_ID,
      dataSourceId: dsMetaId,
      sql: metaSql,
      sqlFingerprint: computeSqlFingerprint(metaSql),
      columns: [
        { name: 'currency', logicalType: 'string' },
        { name: 'sales', logicalType: 'decimal' },
      ],
      rows: [
        ['CNY', '987654.32'],
        ['USD', '123456.78'],
      ],
      truncated: false,
      durationMs: 12,
      taskSalt,
      actorUserId: admin.userId,
      actorUsername: admin.username,
      taskId: TASK_ID,
    });
    const metaPayload = EgressModelPayloadSchema.parse(metaEval.payload);
    expect(metaPayload.egressDecision).toBe('metadata_only');
    expect(metaPayload.rows).toBeUndefined();
    expect(JSON.stringify(metaPayload)).not.toContain('987654.32');
    expect(JSON.stringify(metaPayload)).not.toContain('CNY');

    // 2a. controlled_aggregate valid aggregate with hash-masked grouping column
    const aggOkSql = `SELECT c.email AS cust_key, SUM(o.total_amount) AS sales
                      FROM customers c JOIN orders o ON o.customer_id = c.id
                      GROUP BY c.email`;
    const aggOkEval = await egressGate.gateAndAudit({
      resultId: RESULT_ID,
      dataSourceId: dsAggId,
      sql: aggOkSql,
      sqlFingerprint: computeSqlFingerprint(aggOkSql),
      columns: [
        { name: 'cust_key', logicalType: 'string' },
        { name: 'sales', logicalType: 'decimal' },
      ],
      rows: [['secret-alice@corp.test', '5000.00']],
      truncated: false,
      durationMs: 15,
      taskSalt,
      actorUserId: admin.userId,
      actorUsername: admin.username,
      taskId: TASK_ID,
    });
    expect(aggOkEval.payload.egressDecision).toBe('aggregate_allowed');
    expect(aggOkEval.payload.rows![0]![0]).toMatch(/^anon_[0-9a-f]{8}$/);
    expect(JSON.stringify(aggOkEval.payload)).not.toContain('secret-alice@corp.test');

    // 2b. controlled_aggregate non-aggregate detail -> downgraded_to_user_only
    const aggDetailSql = `SELECT id, total_amount FROM orders`;
    const aggDetailEval = await egressGate.gateAndAudit({
      resultId: RESULT_ID,
      dataSourceId: dsAggId,
      sql: aggDetailSql,
      sqlFingerprint: computeSqlFingerprint(aggDetailSql),
      columns: [
        { name: 'id', logicalType: 'integer' },
        { name: 'total_amount', logicalType: 'decimal' },
      ],
      rows: [[1, '7777.77']],
      truncated: false,
      durationMs: 8,
      taskSalt,
      actorUserId: admin.userId,
      actorUsername: admin.username,
      taskId: TASK_ID,
    });
    expect(aggDetailEval.payload.egressDecision).toBe('downgraded_to_user_only');
    expect(aggDetailEval.payload.rows).toBeUndefined();
    expect(aggDetailEval.payload.hint).toBeTruthy();

    // 2c. controlled_aggregate MIN(phone) extremum probe -> blocked
    const aggProbeSql = `SELECT MIN(phone) AS min_phone FROM customers`;
    const aggProbeEval = await egressGate.gateAndAudit({
      resultId: RESULT_ID,
      dataSourceId: dsAggId,
      sql: aggProbeSql,
      sqlFingerprint: computeSqlFingerprint(aggProbeSql),
      columns: [{ name: 'min_phone', logicalType: 'string' }],
      rows: [['13800138999']],
      truncated: false,
      durationMs: 5,
      taskSalt,
      actorUserId: admin.userId,
      actorUsername: admin.username,
      taskId: TASK_ID,
    });
    expect(aggProbeEval.payload.egressDecision).toBe('blocked');
    expect(aggProbeEval.payload.rows).toBeUndefined();
    expect(aggProbeEval.blockedColumns).toContain('phone');

    // 3. controlled_detail with live maxModelRows=2 cap, masked rules, and block_egress omitted
    const detailSql = `SELECT id, name, email AS mail_key, notes, UPPER(phone) AS contact FROM customers`;
    const detailEval = await egressGate.gateAndAudit({
      resultId: RESULT_ID,
      dataSourceId: dsDetailId,
      sql: detailSql,
      sqlFingerprint: computeSqlFingerprint(detailSql),
      columns: [
        { name: 'id', logicalType: 'integer' },
        { name: 'name', logicalType: 'string' },
        { name: 'mail_key', logicalType: 'string' },
        { name: 'notes', logicalType: 'string' },
        { name: 'contact', logicalType: 'string' },
      ],
      rows: [
        [1, 'Zhang Sanfeng', 'secret-alice@corp.test', 'vip-secret-note', '13800138999'],
        [2, 'Li Siwang', 'secret-alice@corp.test', 'another-note', '13900139888'],
        [3, 'Wang Wu', 'bob@corp.test', 'third-note', '13700137777'],
      ],
      truncated: false,
      durationMs: 20,
      taskSalt,
      actorUserId: admin.userId,
      actorUsername: admin.username,
      taskId: TASK_ID,
    });
    expect(detailEval.payload.egressDecision).toBe('detail_allowed');
    expect(detailEval.payload.modelViewTruncated).toBe(true);
    expect(detailEval.payload.rows).toHaveLength(2); // live PG setting cap
    expect(detailEval.payload.columns.map((c) => c.name)).toEqual([
      'id',
      'name',
      'mail_key',
      'notes',
    ]);
    expect(detailEval.payload.rows![0]![2]).toBe(detailEval.payload.rows![1]![2]); // same salt in task
    expect(detailEval.payload.rows![0]![3]).toBe('[REDACTED]');

    // 4. Native DB error containing business cell values -> sanitized & audited
    const errRes = await egressGate.sanitizeErrorAndAudit({
      dataSourceId: dsDetailId,
      dataSourcePolicy: 'controlled_detail',
      errorCode: 'QUERY_FAILED',
      rawMessage: `duplicate key value violates unique constraint\nDETAIL: Key (email)=(secret-alice@corp.test) already exists.`,
      sqlFingerprint: computeSqlFingerprint(detailSql),
      actorUserId: admin.userId,
      actorUsername: admin.username,
      taskId: TASK_ID,
    });
    expect(errRes.message).not.toContain('secret-alice@corp.test');

    // Verify all agent.data_egress rows via public audit query endpoint contain ZERO business cell values
    const auditHttpRes = await fetch(
      `${baseUrl}/api/v1/audit/operations?action=agent.data_egress&pageSize=50`,
      { headers: { authorization: `Bearer ${admin.accessToken}` } },
    );
    expect(auditHttpRes.status).toBe(200);
    const rawAuditText = await auditHttpRes.text();
    for (const secret of [
      '987654.32',
      '123456.78',
      'secret-alice@corp.test',
      '13800138999',
      '13900139888',
      '13700137777',
      'vip-secret-note',
      'Zhang Sanfeng',
      '7777.77',
    ]) {
      expect(rawAuditText).not.toContain(secret);
    }

    const parsedAudit = OperationAuditListResponseSchema.parse(
      (JSON.parse(rawAuditText) as { data: unknown }).data,
    );
    expect(parsedAudit.total).toBe(6);
    const decisions = parsedAudit.items.map((i) => i.detail?.egressDecision).sort();
    expect(decisions).toEqual([
      'aggregate_allowed',
      'blocked',
      'blocked',
      'detail_allowed',
      'downgraded_to_user_only',
      'metadata_only',
    ]);
  });
});
