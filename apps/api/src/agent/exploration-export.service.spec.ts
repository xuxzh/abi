import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  NotFoundException,
} from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import type { Clock } from '../core/clock/clock.js';
import type { PlatformDatabaseService } from '../core/database/platform-database.service.js';
import type { MutationAuditMeta } from '../core/http/mutation-meta.js';
import type { DataSourceSchemaService } from '../data/data-source-schema.service.js';
import type { AuthContext, AuthorizationService } from '../identity/index.js';
import type { AuditWriteService } from '../system/audit/audit-write.service.js';
import { ExplorationExportService } from './exploration-export.service.js';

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
  permissions: ['chat.use', 'data_source.use', 'export.use'],
};

const USER_B_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const CONV_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const TASK_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const DS_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const RES_ID = '11111111-1111-4111-8111-111111111111';
const PRES_ID = '22222222-2222-4222-8222-222222222222';

const META: MutationAuditMeta = {
  httpMethod: 'POST',
  httpPath: '/api/v1/exploration/exports',
  ipAddress: '127.0.0.1',
  userAgent: 'vitest',
};

const NOW = new Date('2026-12-31T12:00:30.000Z');

function makeResultRow(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: RES_ID,
    conversation_id: CONV_ID,
    task_id: TASK_ID,
    owner_user_id: USER_A.userId,
    data_source_id: DS_ID,
    data_source_name: 'Demo Source',
    dialect: 'postgresql',
    sql_text: "SELECT month, total_amount FROM orders WHERE status = 'completed'",
    sql_fingerprint: 'a'.repeat(64),
    referenced_columns: [
      { database: 'abi_demo', schema: 'public', table: 'orders', column: 'month' },
      { database: 'abi_demo', schema: 'public', table: 'orders', column: 'total_amount' },
    ],
    columns: [
      { name: 'month', logicalType: 'string' },
      { name: 'total_amount', logicalType: 'decimal' },
    ],
    rows: [
      ['=SUM(A1:A2)', '-123.4500'],
      ['  =CMD()', '12345678901234567890.1234'],
    ],
    row_count: 2,
    rows_byte_size: 80,
    truncated: true,
    truncation_reason: 'row_limit',
    duration_ms: 14,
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
        column: 'total_amount',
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
  hasExportPerm?: boolean;
  hasDataSourceAccess?: boolean;
  resultRow?: ReturnType<typeof makeResultRow> | null;
  catalog?: ReturnType<typeof makeCatalog>;
  catalogNotFound?: boolean;
  rateLimitAllowed?: boolean;
  settings?: Array<{ key: string; value: unknown }>;
  presentationRow?: Record<string, unknown> | null;
  taskRow?: Record<string, unknown> | null;
  assistantMessage?: string | null;
}) {
  const query = vi.fn(async (sql: string) => {
    if (sql.includes('FROM abi_system_setting')) {
      return options.settings ?? [];
    }
    if (sql.includes('INSERT INTO abi_agent_rate_bucket')) {
      return options.rateLimitAllowed === false ? [] : [{ count: 1 }];
    }
    if (sql.includes('FROM abi_exploration_presentation')) {
      return options.presentationRow === null
        ? []
        : options.presentationRow
          ? [options.presentationRow]
          : [];
    }
    if (sql.includes('FROM abi_agent_task')) {
      return options.taskRow === null
        ? []
        : options.taskRow
          ? [options.taskRow]
          : [];
    }
    if (sql.includes('FROM abi_agent_message')) {
      return options.assistantMessage ? [{ content: options.assistantMessage }] : [];
    }
    if (sql.includes('FROM abi_exploration_query_result')) {
      return options.resultRow === null ? [] : [options.resultRow ?? makeResultRow()];
    }
    return [];
  });

  const db = { query } as unknown as PlatformDatabaseService;
  const authz = {
    hasPermissions: vi.fn(async () => options.hasExportPerm ?? true),
    hasResourceAccess: vi.fn(async () => options.hasDataSourceAccess ?? true),
  } as unknown as AuthorizationService;
  const dataSourceSchema = {
    loadApprovedActiveCatalog: vi.fn(async () => {
      if (options.catalogNotFound) {
        throw new NotFoundException({ errorCode: 'NOT_FOUND' });
      }
      return options.catalog ?? makeCatalog();
    }),
  } as unknown as DataSourceSchemaService;
  const audit = {
    recordOperationBestEffort: vi.fn(async () => undefined),
  } as unknown as AuditWriteService;
  const clock: Clock = { now: () => new Date(NOW.getTime()) };

  const service = new ExplorationExportService(db, authz, dataSourceSchema, audit, clock);
  return { service, db, query, authz, dataSourceSchema, audit };
}

describe('ExplorationExportService', () => {
  it('denies export when user lacks export.use BEFORE looking up result existence', async () => {
    const h = createHarness({ hasExportPerm: false });
    await expect(
      h.service.exportExploration(USER_A, { format: 'csv', resultId: RES_ID }, META),
    ).rejects.toThrow(ForbiddenException);
    expect(h.query).not.toHaveBeenCalled();
  });

  it('exports guarded CSV with exact decimals, formula guard count, truncation metadata, and zero cell content in audit', async () => {
    const h = createHarness({});
    const out = await h.service.exportExploration(
      USER_A,
      { format: 'csv', resultId: RES_ID },
      META,
    );

    expect(out.format).toBe('csv');
    expect(out.contentType).toBe('text/csv; charset=utf-8');
    expect(out.rowCount).toBe(2);
    expect(out.truncated).toBe(true);
    expect(out.formulaGuardAppliedCount).toBe(2);

    const text = out.body.toString('utf8');
    expect(text).toContain("'=SUM(A1:A2),-123.4500");
    expect(text).toContain("'  =CMD(),12345678901234567890.1234");

    expect(h.audit.recordOperationBestEffort).toHaveBeenCalledTimes(1);
    const auditArg = vi.mocked(h.audit.recordOperationBestEffort).mock.calls[0]![0];
    expect(auditArg.action).toBe('exploration.export');
    expect(auditArg.outcome).toBe('allowed');
    expect(auditArg.detail).toMatchObject({
      format: 'csv',
      dataSourceId: DS_ID,
      taskId: TASK_ID,
      resultId: RES_ID,
      rowCount: 2,
      truncated: true,
      formulaGuardAppliedCount: 2,
    });
    const serializedAudit = JSON.stringify(auditArg.detail);
    expect(serializedAudit).not.toContain('SUM(A1:A2)');
    expect(serializedAudit).not.toContain('12345678901234567890');
    expect(serializedAudit).not.toContain('SELECT month');
  });

  it('rejects cross-user, expired, data_source revoked, allowExport=false, inactive, and drifted scope', async () => {
    const cases: Array<{ name: string; harness: ReturnType<typeof createHarness>; expected: unknown }> = [
      {
        name: 'cross-user result',
        harness: createHarness({ resultRow: makeResultRow({ owner_user_id: USER_B_ID }) }),
        expected: NotFoundException,
      },
      {
        name: 'expired result',
        harness: createHarness({
          resultRow: makeResultRow({ expires_at: new Date('2026-12-30T00:00:00.000Z') }),
        }),
        expected: ConflictException,
      },
      {
        name: 'data source use grant revoked',
        harness: createHarness({ hasDataSourceAccess: false }),
        expected: ForbiddenException,
      },
      {
        name: 'data source inactive',
        harness: createHarness({ catalog: makeCatalog({ status: 'disabled' }) }),
        expected: ForbiddenException,
      },
      {
        name: 'allowExport disabled',
        harness: createHarness({ catalog: makeCatalog({ allowExport: false }) }),
        expected: ForbiddenException,
      },
      {
        name: 'column drifted',
        harness: createHarness({
          catalog: makeCatalog({
            activeEntries: [makeCatalog().activeEntries[0]!],
            driftedEntries: [
              { ...makeCatalog().activeEntries[1]!, driftStatus: 'missing_column' as const },
            ],
          }),
        }),
        expected: ForbiddenException,
      },
      {
        name: 'column unapproved',
        harness: createHarness({
          catalog: makeCatalog({ activeEntries: [makeCatalog().activeEntries[0]!] }),
        }),
        expected: ForbiddenException,
      },
    ];

    for (const c of cases) {
      await expect(
        c.harness.service.exportExploration(USER_A, { format: 'csv', resultId: RES_ID }, META),
        c.name,
      ).rejects.toThrow(c.expected as new (...args: never[]) => Error);
    }
  });

  it('enforces row limit (EXPORT_LIMIT_EXCEEDED) and byte limit and records denied audit', async () => {
    const bigRows = Array.from({ length: 120 }, (_, i) => [`row_${i}`, '1.00']);
    const rowLimitHarness = createHarness({
      resultRow: makeResultRow({ rows: bigRows, row_count: bigRows.length }),
      settings: [{ key: 'exploration.exportMaxRows', value: 100 }],
    });

    let rowErr: unknown;
    try {
      await rowLimitHarness.service.exportExploration(
        USER_A,
        { format: 'csv', resultId: RES_ID },
        META,
      );
    } catch (err) {
      rowErr = err;
    }
    expect(rowErr).toBeInstanceOf(BadRequestException);
    expect((rowErr as BadRequestException).getResponse()).toMatchObject({
      errorCode: 'EXPORT_LIMIT_EXCEEDED',
    });
    expect(rowLimitHarness.audit.recordOperationBestEffort).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'exploration.export',
        outcome: 'denied',
        detail: expect.objectContaining({ reason: 'row_limit_exceeded' }),
      }),
    );

    // Byte limit (minimum setting is 65_536)
    const wideRows = Array.from({ length: 40 }, () => ['x'.repeat(1000), 'y'.repeat(1000)]);
    const byteLimitHarness = createHarness({
      resultRow: makeResultRow({ rows: wideRows, row_count: wideRows.length }),
      settings: [{ key: 'exploration.exportMaxBytes', value: 65_536 }],
    });

    let byteErr: unknown;
    try {
      await byteLimitHarness.service.exportExploration(
        USER_A,
        { format: 'csv', resultId: RES_ID },
        META,
      );
    } catch (err) {
      byteErr = err;
    }
    expect(byteErr).toBeInstanceOf(BadRequestException);
    expect((byteErr as BadRequestException).getResponse()).toMatchObject({
      errorCode: 'EXPORT_LIMIT_EXCEEDED',
    });
  });

  it('returns 429 RATE_LIMITED with Retry-After seconds when persistent bucket denies', async () => {
    const h = createHarness({ rateLimitAllowed: false });
    let err: unknown;
    try {
      await h.service.exportExploration(USER_A, { format: 'csv', resultId: RES_ID }, META);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(HttpException);
    expect((err as HttpException).getStatus()).toBe(HttpStatus.TOO_MANY_REQUESTS);
    expect((err as HttpException).getResponse()).toMatchObject({
      errorCode: 'RATE_LIMITED',
      retryAfterSeconds: 30,
    });
    expect(h.audit.recordOperationBestEffort).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'exploration.export',
        outcome: 'denied',
        detail: expect.objectContaining({ reason: 'rate_limited' }),
      }),
    );
  });

  it('exports Markdown by presentationId with conclusion, period, disclosures, table, and SQL', async () => {
    const h = createHarness({
      presentationRow: {
        id: PRES_ID,
        conversation_id: CONV_ID,
        task_id: TASK_ID,
        owner_user_id: USER_A.userId,
        title: 'Monthly Valid Sales',
        period_label: '2026-07 ~ 2026-12',
        caveats: ['Check cancellations separately.'],
        disclosures: {
          dataSourceIds: [DS_ID],
          appliedMetricCodes: ['valid_sales'],
          notes: 'CNY and USD split.',
        },
        blocks: [
          {
            type: 'table',
            id: 't1',
            title: 'Monthly Breakdown',
            resultId: RES_ID,
            columns: [
              { column: 'month', label: 'Month' },
              { column: 'total_amount', label: 'Amount' },
            ],
          },
        ],
        validated_result_ids: [RES_ID],
        created_at: NOW,
      },
      assistantMessage: 'Sales rose 12% in Q4.',
    });

    const out = await h.service.exportExploration(
      USER_A,
      { format: 'markdown', presentationId: PRES_ID },
      META,
    );

    expect(out.format).toBe('markdown');
    expect(out.contentType).toBe('text/markdown; charset=utf-8');
    const text = out.body.toString('utf8');
    expect(text).toContain('# Monthly Valid Sales');
    expect(text).toContain('2026-07 ~ 2026-12');
    expect(text).toContain('Sales rose 12% in Q4.');
    expect(text).toContain('valid_sales');
    expect(text).toContain('Demo Source');
    expect(text).toContain('12345678901234567890.1234');
    expect(text).toContain('```sql');
  });

  it('checks maxRows BEFORE consuming a 5/min rate-limit bucket slot for CSV and Markdown', async () => {
    const manyRows = Array.from({ length: 120 }, (_, i) => [`2026-${i}`, '1.00']);
    const csvH = createHarness({
      resultRow: makeResultRow({ rows: manyRows, row_count: manyRows.length }),
      settings: [{ key: 'exploration.exportMaxRows', value: 100 }],
    });
    await expect(
      csvH.service.exportExploration(USER_A, { format: 'csv', resultId: RES_ID }, META),
    ).rejects.toThrow(BadRequestException);
    expect(
      csvH.query.mock.calls.some((call) => String(call[0]).includes('INSERT INTO abi_agent_rate_bucket')),
    ).toBe(false);

    const mdH = createHarness({
      resultRow: makeResultRow({ rows: manyRows, row_count: manyRows.length }),
      settings: [{ key: 'exploration.exportMaxRows', value: 100 }],
      presentationRow: {
        id: PRES_ID,
        conversation_id: CONV_ID,
        task_id: TASK_ID,
        owner_user_id: USER_A.userId,
        title: 'Too Large',
        period_label: null,
        caveats: [],
        disclosures: { dataSourceIds: [DS_ID] },
        blocks: [
          {
            type: 'table',
            id: 't1',
            resultId: RES_ID,
            columns: [{ column: 'month' }],
          },
        ],
        validated_result_ids: [RES_ID],
        created_at: NOW,
      },
    });
    await expect(
      mdH.service.exportExploration(USER_A, { format: 'markdown', presentationId: PRES_ID }, META),
    ).rejects.toThrow(BadRequestException);
    expect(
      mdH.query.mock.calls.some((call) => String(call[0]).includes('INSERT INTO abi_agent_rate_bucket')),
    ).toBe(false);
  });
});
