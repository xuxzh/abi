import type { AnalysisChartBlock, ExplorationQueryResultMeta } from '@abi/shared';
import { describe, expect, it } from 'vitest';
import { buildSafeEChartsOption } from './echarts-whitelist-adapter';
import { compareCellValues, formatExplorationCell, parseDecimalForChart } from './exploration-format';

const RESULT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OTHER_RESULT_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const BASE_RESULT: ExplorationQueryResultMeta = {
  id: RESULT_ID,
  conversationId: '11111111-1111-4111-8111-111111111111',
  taskId: '22222222-2222-4222-8222-222222222222',
  dataSourceId: '33333333-3333-4333-8333-333333333333',
  dataSourceName: 'Demo Source',
  dialect: 'postgresql',
  sqlText: 'SELECT month, currency, revenue FROM monthly_sales',
  sqlFingerprint: 'a'.repeat(64),
  paramNames: [],
  referencedColumns: [],
  columns: [
    { name: 'month', logicalType: 'string' },
    { name: 'currency', logicalType: 'string' },
    { name: 'revenue', logicalType: 'decimal' },
    { name: 'order_count', logicalType: 'integer' },
    { name: 'x_val', logicalType: 'float' },
  ],
  rowCount: 4,
  rowsByteSize: 120,
  truncated: false,
  truncationReason: null,
  durationMs: 12,
  egressPolicyApplied: 'metadata_only',
  egressDecision: 'metadata_only',
  rowsPurgedAt: null,
  expiresAt: '2027-01-07T00:00:00.000Z',
  createdAt: '2026-12-31T00:00:00.000Z',
};

const BASE_ROWS = [
  ['2026-10', 'CNY', '12345678901234567890.1234', '10', 1.5],
  ['2026-10', 'USD', '987654.32', '5', 2.5],
  ['2026-11', 'CNY', '2000.00', '12', 3.0],
  ['2026-11', 'USD', '-450.75', '3', 4.0],
];

describe('exploration-format (exact decimal preservation)', () => {
  it('preserves high-precision financial decimal strings without float rounding', () => {
    expect(
      formatExplorationCell('12345678901234567890.1234', 'decimal', 'decimal'),
    ).toBe('12,345,678,901,234,567,890.1234');
    expect(
      formatExplorationCell('-999999999999999999.0050', 'decimal', 'currency'),
    ).toBe('-999,999,999,999,999,999.0050');
    expect(formatExplorationCell('9007199254740993', 'integer', 'integer')).toBe(
      '9,007,199,254,740,993',
    );
    expect(formatExplorationCell('0.1250', 'decimal', 'percent')).toBe('12.50%');
    expect(formatExplorationCell('12.34', 'decimal', 'auto')).toBe('12.34');
    expect(formatExplorationCell(null, 'decimal', 'decimal')).toBe('');
  });

  it('parses decimal strings safely for charting while preserving exact text', () => {
    const parsed = parseDecimalForChart('12345678901234567890.1234');
    expect(parsed?.exactText).toBe('12345678901234567890.1234');
    expect(parsed?.numericValue).toBeCloseTo(1.2345678901234567e19, -5);
    expect(parseDecimalForChart('not-a-number')).toBeNull();
    expect(parseDecimalForChart(null)).toBeNull();
  });

  it('compares exact decimal and bigint strings without IEEE-754 precision loss', () => {
    expect(
      compareCellValues('9007199254740992', '9007199254740993', 'integer'),
    ).toBeLessThan(0);
    expect(
      compareCellValues(
        '1000000000000000000.0001',
        '1000000000000000000.0002',
        'decimal',
      ),
    ).toBeLessThan(0);
    expect(compareCellValues('-10.5', '2.0', 'decimal')).toBeLessThan(0);
    expect(compareCellValues('10.50', '10.5', 'decimal')).toBe(0);
  });
});

describe('buildSafeEChartsOption (whitelist security adapter)', () => {
  it('builds safe options for line, bar, area, pie, and scatter chart types', () => {
    const chartTypes = ['line', 'bar', 'area', 'pie', 'scatter'] as const;

    for (const chartType of chartTypes) {
      const block: AnalysisChartBlock = {
        type: 'chart',
        id: `chart-${chartType}`,
        title: `Sales (${chartType})`,
        resultId: RESULT_ID,
        chartType,
        xColumn: chartType === 'scatter' ? 'x_val' : 'month',
        series: [{ column: 'revenue', label: 'Revenue' }],
      };

      const res = buildSafeEChartsOption(block, BASE_RESULT, BASE_ROWS);
      expect(res.ok).toBe(true);
      if (!res.ok) continue;

      const opt = res.option as Record<string, unknown>;
      const tooltip = opt.tooltip as Record<string, unknown>;
      expect(tooltip.renderMode).toBe('richText');
      expect(tooltip.confine).toBe(true);

      const series = opt.series as Array<Record<string, unknown>>;
      expect(series.length).toBeGreaterThanOrEqual(1);

      if (chartType === 'area') {
        expect(series[0]?.type).toBe('line');
        expect(series[0]?.areaStyle).toBeDefined();
      } else {
        expect(series[0]?.type).toBe(chartType);
      }

      // Raw HTML/JS execution fields must never exist on series
      expect(series[0]?.renderItem).toBeUndefined();
    }
  });

  it('pivots distinct groupByColumn values into separate series and preserves exact decimal tooltips', () => {
    const block: AnalysisChartBlock = {
      type: 'chart',
      id: 'grouped-bar',
      resultId: RESULT_ID,
      chartType: 'bar',
      xColumn: 'month',
      groupByColumn: 'currency',
      series: [{ column: 'revenue', label: 'Revenue' }],
    };

    const res = buildSafeEChartsOption(block, BASE_RESULT, BASE_ROWS);
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    const opt = res.option as Record<string, unknown>;
    const series = opt.series as Array<{ name: string; data: unknown[] }>;
    expect(series.map((s) => s.name)).toEqual(['CNY', 'USD']);
    expect((opt.xAxis as { data: string[] }).data).toEqual(['2026-10', '2026-11']);

    // Verify tooltip formatter outputs exact unrounded financial string (never HTML)
    const formatter = (opt.tooltip as { formatter: (params: unknown) => string }).formatter;
    const text = formatter([
      {
        axisValueLabel: '2026-10',
        seriesName: 'CNY',
        dataIndex: 0,
        value: 1.2345678901234567e19,
        data: { value: 1.2345678901234567e19, exactText: '12345678901234567890.1234' },
      },
    ]);
    expect(text).toContain('12,345,678,901,234,567,890.1234');
    expect(text).not.toContain('<');
  });

  it('formats pie tooltip with exact decimal string and rejects raw HTML injection in labels', () => {
    const maliciousRows = [['<img src=x onerror=alert(1)>', 'CNY', '12345678901234567890.99', '1', 1]];
    const block: AnalysisChartBlock = {
      type: 'chart',
      id: 'pie-safe',
      resultId: RESULT_ID,
      chartType: 'pie',
      xColumn: 'month',
      series: [{ column: 'revenue', label: 'Revenue' }],
    };
    const res = buildSafeEChartsOption(block, BASE_RESULT, maliciousRows);
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    const opt = res.option as Record<string, unknown>;
    expect((opt.tooltip as { renderMode: string }).renderMode).toBe('richText');
    const formatter = (opt.tooltip as { formatter: (params: unknown) => string }).formatter;
    const text = formatter({
      name: '<img src=x onerror=alert(1)>',
      percent: 100,
      data: { name: '<img src=x onerror=alert(1)>', value: 1, exactText: '12345678901234567890.99' },
    });
    expect(text).toContain('12,345,678,901,234,567,890.99');
  });

  it('rejects non-whitelisted chart types, raw ECharts options, custom formatters, and unknown columns', () => {
    const unsupported = buildSafeEChartsOption(
      {
        type: 'chart',
        id: 'bad-type',
        resultId: RESULT_ID,
        chartType: 'funnel',
        xColumn: 'month',
        series: [{ column: 'revenue' }],
      } as unknown as AnalysisChartBlock,
      BASE_RESULT,
      BASE_ROWS,
    );
    expect(unsupported.ok).toBe(false);

    const rawOptionInjected = buildSafeEChartsOption(
      {
        type: 'chart',
        id: 'raw-opt',
        resultId: RESULT_ID,
        chartType: 'bar',
        xColumn: 'month',
        series: [{ column: 'revenue' }],
        echartsOption: { tooltip: { formatter: 'function(){alert(1)}' } },
      } as unknown as AnalysisChartBlock,
      BASE_RESULT,
      BASE_ROWS,
    );
    expect(rawOptionInjected.ok).toBe(false);

    const mismatchedResult = buildSafeEChartsOption(
      {
        type: 'chart',
        id: 'wrong-res',
        resultId: OTHER_RESULT_ID,
        chartType: 'bar',
        xColumn: 'month',
        series: [{ column: 'revenue' }],
      },
      BASE_RESULT,
      BASE_ROWS,
    );
    expect(mismatchedResult.ok).toBe(false);

    const unknownColumn = buildSafeEChartsOption(
      {
        type: 'chart',
        id: 'bad-col',
        resultId: RESULT_ID,
        chartType: 'bar',
        xColumn: 'toString',
        series: [{ column: 'revenue' }],
      },
      BASE_RESULT,
      BASE_ROWS,
    );
    expect(unknownColumn.ok).toBe(false);

    const htmlSeriesFormatter = buildSafeEChartsOption(
      {
        type: 'chart',
        id: 'bad-series',
        resultId: RESULT_ID,
        chartType: 'bar',
        xColumn: 'month',
        series: [{ column: 'revenue', formatter: '() => 1' }],
      } as unknown as AnalysisChartBlock,
      BASE_RESULT,
      BASE_ROWS,
    );
    expect(htmlSeriesFormatter.ok).toBe(false);
  });
});
