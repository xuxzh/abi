import { BadRequestException, NotFoundException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import type { Clock } from '../core/clock/clock.js';
import type { PlatformDatabaseService } from '../core/database/platform-database.service.js';
import type { MutationAuditMeta } from '../core/http/mutation-meta.js';
import type { DataSourceSchemaService } from '../data/data-source-schema.service.js';
import type { AuthContext, AuthorizationService } from '../identity/index.js';
import type { AuditWriteService } from '../system/audit/audit-write.service.js';
import type { DataRetentionService } from './data-retention.service.js';
import { ExplorationPersistenceService } from './exploration-persistence.service.js';

const USER_A: AuthContext = {
  userId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  sessionId: '10000000-0000-4000-8000-000000000001',
  tokenFamilyId: '20000000-0000-4000-8000-000000000001',
  username: 'alice',
  displayName: 'Alice',
  email: null,
  status: 'active',
  locale: 'zh-CN',
  roles: [],
  permissions: ['chat.use', 'data_source.use'],
};

const USER_B: AuthContext = {
  ...USER_A,
  userId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  username: 'bob',
  displayName: 'Bob',
};

const CONV_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const TASK_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const DS_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const RES_ID = '11111111-1111-4111-8111-111111111111';

const META: MutationAuditMeta = {
  httpMethod: 'GET',
  httpPath: `/api/v1/exploration/results/${RES_ID}`,
  ipAddress: '127.0.0.1',
  userAgent: 'vitest',
};

const NOW = new Date('2026-12-31T12:00:00.000Z');

function makeResultRow(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: RES_ID,
    conversation_id: CONV_ID,
    task_id: TASK_ID,
    owner_user_id: USER_A.userId,
    data_source_id: DS_ID,
    data_source_name: 'Demo Source',
    dialect: 'postgresql',
    sql_text: 'SELECT month, net_sales FROM orders',
    sql_fingerprint: 'a'.repeat(64),
    param_names: [],
    referenced_columns: [
      { database: 'abi_demo', schema: 'public', table: 'orders', column: 'month' },
      { database: 'abi_demo', schema: 'public', table: 'orders', column: 'net_sales' },
    ],
    columns: [
      { name: 'month', logicalType: 'string' },
      { name: 'net_sales', logicalType: 'decimal' },
    ],
    rows: [['2026-12', '12345.67']],
    row_count: 1,
    rows_byte_size: 23,
    truncated: false,
    truncation_reason: null,
    duration_ms: 15,
    egress_policy_applied: 'controlled_aggregate',
    egress_decision: 'aggregate_allowed',
    rows_purged_at: null,
    expires_at: new Date('2027-01-07T12:00:00.000Z'),
    created_at: NOW,
    ...overrides,
  };
}

function makeCatalog(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    dataSourceId: DS_ID,
    dialect: 'postgresql' as const,
    database: 'abi_demo',
    status: 'active' as const,
    egressPolicy: 'controlled_aggregate' as const,
    allowExport: true,
    syncedAt: NOW.toISOString(),
    tables: [],
    activeEntries: [
      {
        database: 'abi_demo',
        schema: 'public',
        table: 'orders',
        column: 'month',
        approvedBy: USER_A.userId,
        approvedAt: NOW.toISOString(),
        driftStatus: 'active' as const,
        egressMode: 'inherit' as const,
        maskingRule: null,
      },
      {
        database: 'abi_demo',
        schema: 'public',
        table: 'orders',
        column: 'net_sales',
        approvedBy: USER_A.userId,
        approvedAt: NOW.toISOString(),
        driftStatus: 'active' as const,
        egressMode: 'inherit' as const,
        maskingRule: null,
      },
    ],
    driftedEntries: [],
    ...overrides,
  };
}

function createHarness(options: {
  queryImpl?: (sql: string, params?: unknown[]) => Promise<unknown[]>;
  hasResourceAccess?: boolean;
  catalog?: ReturnType<typeof makeCatalog> | Error;
  retentionDays?: number;
}) {
  const db = {
    query: vi.fn(options.queryImpl ?? (async () => [])),
    runInTransaction: vi.fn(async <T>(fn: (m: { query: typeof db.query }) => Promise<T>) =>
      fn({ query: db.query }),
    ),
  } as unknown as PlatformDatabaseService;

  const authz = {
    hasResourceAccess: vi.fn(async () => options.hasResourceAccess ?? true),
  } as unknown as AuthorizationService;

  const dataSourceSchema = {
    loadApprovedActiveCatalog: vi.fn(async () => {
      if (options.catalog instanceof Error) throw options.catalog;
      return options.catalog ?? makeCatalog();
    }),
  } as unknown as DataSourceSchemaService;

  const retention = {
    getRetentionPolicy: vi.fn(async () => ({
      conversationRetentionDays: 180,
      taskEventRetentionDays: 30,
      modelUsageRetentionDays: 365,
      explorationResultRetentionDays: options.retentionDays ?? 7,
    })),
  } as unknown as DataRetentionService;

  const audit = {
    recordOperationBestEffort: vi.fn(async () => undefined),
    recordOperation: vi.fn(async () => undefined),
  } as unknown as AuditWriteService;

  const clock: Clock = { now: () => new Date(NOW.getTime()) };

  const service = new ExplorationPersistenceService(
    db,
    authz,
    dataSourceSchema,
    retention,
    audit,
    clock,
  );
  return { service, db, authz, dataSourceSchema, retention, audit };
}

describe('ExplorationPersistenceService', () => {
  it('bounds rows to 2,000 and persists with 7-day default expiry', async () => {
    let capturedParams: unknown[] = [];
    const { service } = createHarness({
      queryImpl: async (_sql, params = []) => {
        capturedParams = params;
        return [{ id: RES_ID, created_at: NOW }];
      },
    });

    const rows = Array.from({ length: 2_010 }, (_, i) => [i, '10.00']);
    const saved = await service.saveQueryResult({
      conversationId: CONV_ID,
      taskId: TASK_ID,
      ownerUserId: USER_A.userId,
      dataSourceId: DS_ID,
      dataSourceName: 'Demo Source',
      dialect: 'postgresql',
      sqlText: 'SELECT id, amount FROM orders',
      paramNames: [],
      referencedColumns: [
        { database: 'abi_demo', schema: 'public', table: 'orders', column: 'id' },
      ],
      columns: [
        { name: 'id', logicalType: 'integer' },
        { name: 'amount', logicalType: 'decimal' },
      ],
      rows,
      sourceTruncated: false,
      durationMs: 42,
      egressPolicyApplied: 'controlled_aggregate',
      egressDecision: 'aggregate_allowed',
    });

    expect(saved.rowCount).toBe(2_000);
    expect(saved.truncated).toBe(true);
    expect(saved.truncationReason).toBe('row_limit');
    expect(saved.expiresAt).toBe('2027-01-07T12:00:00.000Z');
    expect(JSON.parse(capturedParams[12] as string)).toHaveLength(2_000);
    expect(capturedParams[13]).toBe(2_000);
    expect(capturedParams[15]).toBe(true);
    expect(capturedParams[16]).toBe('row_limit');
  });

  it('returns available rows when owner, permissions, source active, scope, and expiry all pass', async () => {
    const { service, authz } = createHarness({
      queryImpl: async () => [makeResultRow()],
    });

    const res = await service.readQueryResult(USER_A, RES_ID, META);
    expect(res.availability).toBe('available');
    if (res.availability === 'available') {
      expect(res.rows).toEqual([['2026-12', '12345.67']]);
      expect(res.result.sqlText).toBe('SELECT month, net_sales FROM orders');
    }
    expect(authz.hasResourceAccess).toHaveBeenCalledWith({
      userId: USER_A.userId,
      requiredPermission: ['chat.use', 'data_source.use'],
      resourceKind: 'data_source',
      resourceId: DS_ID,
      action: 'use',
    });
  });

  it('hides cross-user results with 404 and audits denied access', async () => {
    const { service, audit } = createHarness({
      queryImpl: async () => [makeResultRow()],
    });

    await expect(service.readQueryResult(USER_B, RES_ID, META)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(audit.recordOperationBestEffort).toHaveBeenCalledWith(
      expect.objectContaining({
        actorUserId: USER_B.userId,
        action: 'exploration.result_read',
        outcome: 'denied',
      }),
    );
  });

  it('returns redacted placeholder when expired, permission revoked, source inactive, drifted, or unapproved', async () => {
    // 1. Expired / purged
    const expired = createHarness({
      queryImpl: async () => [
        makeResultRow({ rows: null, rows_purged_at: new Date('2027-01-08T00:00:00.000Z') }),
      ],
    });
    const expiredRes = await expired.service.readQueryResult(USER_A, RES_ID, META);
    expect(expiredRes.availability).toBe('redacted');
    if (expiredRes.availability === 'redacted') {
      expect(expiredRes.reason).toBe('expired');
      expect(expiredRes.result.sqlText).toBeNull();
    }

    // 2. Permission revoked
    const denied = createHarness({
      queryImpl: async () => [makeResultRow()],
      hasResourceAccess: false,
    });
    const deniedRes = await denied.service.readQueryResult(USER_A, RES_ID, META);
    expect(deniedRes.availability).toBe('redacted');
    if (deniedRes.availability === 'redacted') {
      expect(deniedRes.reason).toBe('permission_denied');
      expect(deniedRes.result.sqlText).toBeNull();
    }
    expect(denied.audit.recordOperationBestEffort).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'exploration.result_read',
        outcome: 'denied',
      }),
    );

    // 3. Data source inactive
    const inactive = createHarness({
      queryImpl: async () => [makeResultRow()],
      catalog: makeCatalog({ status: 'disabled' }),
    });
    const inactiveRes = await inactive.service.readQueryResult(USER_A, RES_ID, META);
    expect(inactiveRes.availability).toBe('redacted');
    if (inactiveRes.availability === 'redacted') {
      expect(inactiveRes.reason).toBe('data_source_inactive');
    }

    // 4. Referenced column drifted
    const drifted = createHarness({
      queryImpl: async () => [makeResultRow()],
      catalog: makeCatalog({
        activeEntries: [makeCatalog().activeEntries[0]!],
        driftedEntries: [
          {
            database: 'abi_demo',
            schema: 'public',
            table: 'orders',
            column: 'net_sales',
            approvedBy: USER_A.userId,
            approvedAt: NOW.toISOString(),
            driftStatus: 'missing_column' as const,
            egressMode: 'inherit' as const,
            maskingRule: null,
          },
        ],
      }),
    });
    const driftedRes = await drifted.service.readQueryResult(USER_A, RES_ID, META);
    expect(driftedRes.availability).toBe('redacted');
    if (driftedRes.availability === 'redacted') {
      expect(driftedRes.reason).toBe('scope_drifted');
    }

    // 5. Referenced column removed from Approved Scope
    const unapproved = createHarness({
      queryImpl: async () => [makeResultRow()],
      catalog: makeCatalog({
        activeEntries: [makeCatalog().activeEntries[0]!],
        driftedEntries: [],
      }),
    });
    const unapprovedRes = await unapproved.service.readQueryResult(USER_A, RES_ID, META);
    expect(unapprovedRes.availability).toBe('redacted');
    if (unapprovedRes.availability === 'redacted') {
      expect(unapprovedRes.reason).toBe('unapproved_column');
    }
  });

  it('validates presentation blocks against task-owned query results before persisting', async () => {
    const { service } = createHarness({
      queryImpl: async (sql) => {
        if (sql.includes('FROM abi_exploration_query_result')) {
          return [
            {
              id: RES_ID,
              columns: [
                { name: 'month', logicalType: 'string' },
                { name: 'net_sales', logicalType: 'decimal' },
              ],
            },
          ];
        }
        return [
          {
            id: '22222222-2222-4222-8222-222222222222',
            created_at: NOW,
          },
        ];
      },
    });

    await expect(
      service.savePresentation({
        conversationId: CONV_ID,
        taskId: TASK_ID,
        ownerUserId: USER_A.userId,
        input: {
          title: 'Bad Column',
          caveats: [],
          disclosures: { dataSourceIds: [DS_ID] },
          blocks: [
            {
              type: 'table',
              id: 't1',
              resultId: RES_ID,
              columns: [{ column: 'non_existent' }],
            },
          ],
        },
      }),
    ).rejects.toBeInstanceOf(BadRequestException);

    // Mismatched disclosure dataSourceIds (actual result belongs to DS_ID, disclosure claims OTHER_DS)
    const OTHER_DS = '99999999-9999-4999-8999-999999999999';
    const mismatchHarness = createHarness({
      queryImpl: async (sql) => {
        if (sql.includes('FROM abi_exploration_query_result')) {
          return [
            {
              id: RES_ID,
              data_source_id: DS_ID,
              columns: [
                { name: 'month', logicalType: 'string' },
                { name: 'net_sales', logicalType: 'decimal' },
              ],
            },
          ];
        }
        return [];
      },
    });
    await expect(
      mismatchHarness.service.savePresentation({
        conversationId: CONV_ID,
        taskId: TASK_ID,
        ownerUserId: USER_A.userId,
        input: {
          title: 'Misattributed Source',
          caveats: [],
          disclosures: { dataSourceIds: [OTHER_DS] },
          blocks: [
            {
              type: 'table',
              id: 't1',
              resultId: RES_ID,
              columns: [{ column: 'month' }],
            },
          ],
        },
      }),
    ).rejects.toBeInstanceOf(BadRequestException);

    // Single-source scope mismatch
    await expect(
      mismatchHarness.service.savePresentation({
        conversationId: CONV_ID,
        taskId: TASK_ID,
        ownerUserId: USER_A.userId,
        scope: { mode: 'single', dataSourceId: OTHER_DS },
        input: {
          title: 'Out of Scope Source',
          caveats: [],
          disclosures: { dataSourceIds: [DS_ID, OTHER_DS] },
          blocks: [
            {
              type: 'table',
              id: 't1',
              resultId: RES_ID,
              columns: [{ column: 'month' }],
            },
          ],
        },
      }),
    ).rejects.toBeInstanceOf(BadRequestException);

    const savedHarness = createHarness({
      queryImpl: async (sql) => {
        if (sql.includes('FROM abi_exploration_query_result')) {
          return [
            {
              id: RES_ID,
              data_source_id: DS_ID,
              columns: [
                { name: 'month', logicalType: 'string' },
                { name: 'net_sales', logicalType: 'decimal' },
              ],
            },
          ];
        }
        return [
          {
            id: '22222222-2222-4222-8222-222222222222',
            created_at: NOW,
          },
        ];
      },
    });
    const saved = await savedHarness.service.savePresentation({
      conversationId: CONV_ID,
      taskId: TASK_ID,
      ownerUserId: USER_A.userId,
      scope: { mode: 'single', dataSourceId: DS_ID },
      input: {
        title: 'Monthly Sales',
        periodLabel: '2026-12',
        caveats: ['Check currency split.'],
        disclosures: { dataSourceIds: [DS_ID], appliedMetricCodes: ['valid_sales'] },
        blocks: [
          {
            type: 'chart',
            id: 'c1',
            resultId: RES_ID,
            chartType: 'line',
            xColumn: 'month',
            series: [{ column: 'net_sales' }],
          },
        ],
      },
    });
    expect(saved.validatedResultIds).toEqual([RES_ID]);
    expect(saved.title).toBe('Monthly Sales');
  });

  it('dismisses open clarifications and denies cross-user dismissal with 404 + audit', async () => {
    const CLAR_ID = '33333333-3333-4333-8333-333333333333';
    const baseClarRow = {
      id: CLAR_ID,
      conversation_id: CONV_ID,
      task_id: TASK_ID,
      owner_user_id: USER_A.userId,
      question: 'Which status?',
      ambiguity_tags: ['status'],
      options: [],
      allow_free_text: true,
      context_summary: null,
      status: 'open',
      answered_by_task_id: null,
      response_payload: null,
      answered_at: null,
      created_at: NOW,
      updated_at: NOW,
    };

    const cross = createHarness({
      queryImpl: async (sql) => {
        if (sql.includes('FROM abi_exploration_clarification')) return [baseClarRow];
        return [];
      },
    });
    await expect(
      cross.service.dismissClarification(USER_B, CONV_ID, CLAR_ID, META),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(cross.audit.recordOperationBestEffort).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'exploration.clarification_dismiss',
        outcome: 'denied',
      }),
    );

    const ok = createHarness({
      queryImpl: async (sql) => {
        if (sql.includes('SELECT') && sql.includes('FROM abi_exploration_clarification')) {
          return [baseClarRow];
        }
        if (sql.includes('UPDATE abi_exploration_clarification')) {
          return [{ ...baseClarRow, status: 'dismissed' }];
        }
        return [];
      },
    });
    const dismissed = await ok.service.dismissClarification(USER_A, CONV_ID, CLAR_ID, META);
    expect(dismissed.status).toBe('dismissed');
  });
});
