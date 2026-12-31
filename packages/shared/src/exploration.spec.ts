import { describe, expect, it } from 'vitest';
import {
  AnalysisBlockSchema,
  AnalysisPresentationSchema,
  DataSourceScopeSchema,
  EXPLORATION_CHART_TYPES,
  EXPLORATION_RESULT_MAX_BYTES,
  EXPLORATION_RESULT_MAX_ROWS,
  ExplorationConfirmedContextSchema,
  ExplorationQueryResultReadResponseSchema,
  boundExplorationRows,
  validateAnalysisBlocks,
  type ControlledQueryColumn,
} from './index.js';

const DS_ID = '11111111-1111-4111-8111-111111111111';
const CONV_ID = '22222222-2222-4222-8222-222222222222';
const TASK_ID = '33333333-3333-4333-8333-333333333333';
const RES_ID = '44444444-4444-4444-8444-444444444444';
const PRES_ID = '55555555-5555-4555-8555-555555555555';

describe('M4 exploration shared contracts (S11)', () => {
  it('validates DataSourceScope discriminated union strictly', () => {
    expect(DataSourceScopeSchema.parse({ mode: 'none' })).toEqual({ mode: 'none' });
    expect(DataSourceScopeSchema.parse({ mode: 'authorized_all' })).toEqual({
      mode: 'authorized_all',
    });
    expect(DataSourceScopeSchema.parse({ mode: 'single', dataSourceId: DS_ID })).toEqual({
      mode: 'single',
      dataSourceId: DS_ID,
    });
    expect(DataSourceScopeSchema.safeParse({ mode: 'single' }).success).toBe(false);
    expect(
      DataSourceScopeSchema.safeParse({ mode: 'none', dataSourceId: DS_ID }).success,
    ).toBe(false);
  });

  it('bounds exploration rows to 2,000 rows without partial rows and records truncation reason', () => {
    const rows = Array.from({ length: 2_050 }, (_, i) => [i, `row-${i}`]);
    const bounded = boundExplorationRows(rows, false);

    expect(bounded.rowCount).toBe(EXPLORATION_RESULT_MAX_ROWS);
    expect(bounded.rows).toHaveLength(2_000);
    expect(bounded.rows[1_999]).toEqual([1_999, 'row-1999']);
    expect(bounded.truncated).toBe(true);
    expect(bounded.truncationReason).toBe('row_limit');
    expect(bounded.rowsByteSize).toBe(
      new TextEncoder().encode(JSON.stringify(bounded.rows)).byteLength,
    );
    expect(bounded.rowsByteSize).toBeLessThanOrEqual(EXPLORATION_RESULT_MAX_BYTES);
  });

  it('bounds exploration rows to 2 MiB UTF-8 serialized JSON bytes (including multibyte chars)', () => {
    // Each row ~100 KiB of multibyte Chinese text (3 bytes per char in UTF-8)
    const bigText = '中'.repeat(34_000); // ~102,000 bytes UTF-8
    const rows = Array.from({ length: 30 }, (_, i) => [i, bigText]);
    const bounded = boundExplorationRows(rows, false);

    expect(bounded.truncated).toBe(true);
    expect(bounded.truncationReason).toBe('byte_limit');
    expect(bounded.rowCount).toBeGreaterThan(0);
    expect(bounded.rowCount).toBeLessThan(30);
    expect(bounded.rows).toHaveLength(bounded.rowCount);
    expect(bounded.rowsByteSize).toBe(
      new TextEncoder().encode(JSON.stringify(bounded.rows)).byteLength,
    );
    expect(bounded.rowsByteSize).toBeLessThanOrEqual(EXPLORATION_RESULT_MAX_BYTES);
  });

  it('handles a single row exceeding 2 MiB without emitting partial row data', () => {
    const hugeRow = ['x'.repeat(EXPLORATION_RESULT_MAX_BYTES + 10)];
    const bounded = boundExplorationRows([hugeRow], false);

    expect(bounded.rows).toEqual([]);
    expect(bounded.rowCount).toBe(0);
    expect(bounded.rowsByteSize).toBe(2); // "[]"
    expect(bounded.truncated).toBe(true);
    expect(bounded.truncationReason).toBe('byte_limit');
  });

  it('preserves source_limit truncation when rows fit within 2,000 rows and 2 MiB', () => {
    const bounded = boundExplorationRows([[1, 'CNY', '100.50']], true);
    expect(bounded.rows).toEqual([[1, 'CNY', '100.50']]);
    expect(bounded.rowCount).toBe(1);
    expect(bounded.truncated).toBe(true);
    expect(bounded.truncationReason).toBe('source_limit');

    const exact = boundExplorationRows([[1, 'CNY', '100.50']], false);
    expect(exact.truncated).toBe(false);
    expect(exact.truncationReason).toBeNull();
  });

  it('enforces the five-type chart whitelist and rejects raw ECharts options or extra fields', () => {
    expect(EXPLORATION_CHART_TYPES).toEqual(['line', 'bar', 'area', 'pie', 'scatter']);

    for (const chartType of EXPLORATION_CHART_TYPES) {
      const parsed = AnalysisBlockSchema.safeParse({
        type: 'chart',
        id: 'chart-1',
        title: `${chartType} chart`,
        resultId: RES_ID,
        chartType,
        xColumn: 'month',
        series: [{ column: 'gmv', label: 'GMV' }],
      });
      expect(parsed.success).toBe(true);
    }

    // Reject non-whitelisted chart type
    expect(
      AnalysisBlockSchema.safeParse({
        type: 'chart',
        id: 'chart-bad',
        resultId: RES_ID,
        chartType: 'gauge',
        xColumn: 'month',
        series: [{ column: 'gmv' }],
      }).success,
    ).toBe(false);

    // Reject raw ECharts option or custom formatter script
    expect(
      AnalysisBlockSchema.safeParse({
        type: 'chart',
        id: 'chart-xss',
        resultId: RES_ID,
        chartType: 'bar',
        xColumn: 'month',
        series: [{ column: 'gmv' }],
        echartsOption: { tooltip: { formatter: '() => alert(1)' } },
      }).success,
    ).toBe(false);
  });

  it('validates AnalysisPresentation blocks against executed resultIds and explicit columns', () => {
    const resultsById = new Map<string, readonly ControlledQueryColumn[]>([
      [
        RES_ID,
        [
          { name: 'month', logicalType: 'string' },
          { name: 'currency', logicalType: 'string' },
          { name: 'net_sales', logicalType: 'decimal' },
        ],
      ],
    ]);

    const blocks = [
      {
        type: 'kpi_cards' as const,
        id: 'kpi-1',
        items: [{ id: 'k1', label: 'Net Sales', resultId: RES_ID, column: 'net_sales' }],
      },
      {
        type: 'table' as const,
        id: 'tbl-1',
        resultId: RES_ID,
        columns: [
          { column: 'month', label: 'Month' },
          { column: 'currency', label: 'Currency' },
          { column: 'net_sales', label: 'Net Sales', format: 'decimal' as const },
        ],
        defaultSort: { column: 'month', direction: 'asc' as const },
      },
      {
        type: 'chart' as const,
        id: 'cht-1',
        resultId: RES_ID,
        chartType: 'line' as const,
        xColumn: 'month',
        series: [{ column: 'net_sales', label: 'Net Sales' }],
        groupByColumn: 'currency',
      },
    ];

    const valid = validateAnalysisBlocks(blocks, resultsById);
    expect(valid).toEqual({ ok: true, validatedResultIds: [RES_ID] });

    // Unknown resultId rejected
    const missingRes = validateAnalysisBlocks(
      [
        {
          type: 'table',
          id: 'tbl-missing',
          resultId: '99999999-9999-4999-8999-999999999999',
          columns: [{ column: 'month' }],
        },
      ],
      resultsById,
    );
    expect(missingRes.ok).toBe(false);

    // Unknown column rejected
    const missingCol = validateAnalysisBlocks(
      [
        {
          type: 'chart',
          id: 'cht-bad-col',
          resultId: RES_ID,
          chartType: 'bar',
          xColumn: 'month',
          series: [{ column: 'hallucinated_metric' }],
        },
      ],
      resultsById,
    );
    expect(missingCol.ok).toBe(false);

    // Full S11 presentation envelope validates strictly
    expect(
      AnalysisPresentationSchema.safeParse({
        id: PRES_ID,
        conversationId: CONV_ID,
        taskId: TASK_ID,
        title: 'Monthly Valid Sales',
        periodLabel: '2026-07 to 2026-12',
        caveats: ['Correlation does not imply causation.'],
        disclosures: {
          dataSourceIds: [DS_ID],
          appliedMetricCodes: ['valid_sales'],
          notes: 'Split by currency (CNY/USD).',
        },
        blocks,
        validatedResultIds: [RES_ID],
        createdAt: '2026-12-31T12:00:00.000Z',
      }).success,
    ).toBe(true);
  });

  it('rejects business row arrays inside ExplorationConfirmedContext and validates redacted reads', () => {
    expect(
      ExplorationConfirmedContextSchema.safeParse({
        appliedMetricCodes: ['valid_sales'],
        preferredCurrency: 'CNY',
        notes: ['Exclude cancelled orders'],
      }).success,
    ).toBe(true);

    expect(
      ExplorationConfirmedContextSchema.safeParse({
        rows: [['secret-value']],
      }).success,
    ).toBe(false);

    const redacted = ExplorationQueryResultReadResponseSchema.parse({
      availability: 'redacted',
      reason: 'scope_drifted',
      messageKey: 'exploration.resultUnavailable.scopeDrifted',
      result: {
        id: RES_ID,
        conversationId: CONV_ID,
        taskId: TASK_ID,
        dataSourceId: DS_ID,
        dataSourceName: 'Demo',
        dialect: 'postgresql',
        sqlText: null,
        sqlFingerprint: 'a'.repeat(64),
        rowCount: 12,
        truncated: false,
        truncationReason: null,
        durationMs: 25,
        egressPolicyApplied: 'controlled_aggregate',
        egressDecision: 'aggregate_allowed',
        rowsPurgedAt: null,
        expiresAt: '2027-01-07T12:00:00.000Z',
        createdAt: '2026-12-31T12:00:00.000Z',
      },
    });
    expect(redacted.availability).toBe('redacted');
    expect('rows' in redacted).toBe(false);
  });
});
