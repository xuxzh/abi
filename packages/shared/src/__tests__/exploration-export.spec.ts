import { describe, expect, it } from 'vitest';
import { ApiErrorCodeSchema } from '../http.js';
import {
  ExplorationExportRequestSchema,
  buildContentDispositionAttachment,
  buildExplorationMarkdownReport,
  sanitizeExportFilename,
  serializeExplorationCsv,
} from '../exploration-export.js';

const RESULT_ID = '11111111-1111-4111-8111-111111111111';
const PRESENTATION_ID = '22222222-2222-4222-8222-222222222222';
const TASK_ID = '33333333-3333-4333-8333-333333333333';

describe('exploration-export shared contracts', () => {
  it('exposes EXPORT_LIMIT_EXCEEDED error code', () => {
    expect(ApiErrorCodeSchema.safeParse('EXPORT_LIMIT_EXCEEDED').success).toBe(true);
  });

  it('accepts valid csv and markdown export requests and rejects ambiguous/invalid payloads', () => {
    expect(
      ExplorationExportRequestSchema.safeParse({ format: 'csv', resultId: RESULT_ID }).success,
    ).toBe(true);
    expect(
      ExplorationExportRequestSchema.safeParse({
        format: 'markdown',
        presentationId: PRESENTATION_ID,
      }).success,
    ).toBe(true);
    expect(
      ExplorationExportRequestSchema.safeParse({ format: 'markdown', taskId: TASK_ID }).success,
    ).toBe(true);

    // Reject missing target, both targets, extra fields, and unsupported format (xlsx is M6)
    expect(ExplorationExportRequestSchema.safeParse({ format: 'csv' }).success).toBe(false);
    expect(ExplorationExportRequestSchema.safeParse({ format: 'markdown' }).success).toBe(false);
    expect(
      ExplorationExportRequestSchema.safeParse({
        format: 'markdown',
        presentationId: PRESENTATION_ID,
        taskId: TASK_ID,
      }).success,
    ).toBe(false);
    expect(
      ExplorationExportRequestSchema.safeParse({
        format: 'csv',
        resultId: RESULT_ID,
        extra: true,
      }).success,
    ).toBe(false);
    expect(
      ExplorationExportRequestSchema.safeParse({ format: 'xlsx', resultId: RESULT_ID }).success,
    ).toBe(false);
  });
});

describe('serializeExplorationCsv formula injection guard and RFC 4180', () => {
  it('neutralizes formula trigger prefixes including leading whitespace bypasses while preserving exact negatives and high-precision decimals', () => {
    const columns = [
      { name: 'label', logicalType: 'string' as const },
      { name: 'value', logicalType: 'string' as const },
      { name: 'amount', logicalType: 'decimal' as const },
    ];

    const rows = [
      ['direct_eq', '=SUM(A1:A2)', '12345678901234567890.123456'],
      ['space_eq', '  =SUM(A1:A2)', '-123.4500'],
      ['nbspace_eq', '\u00a0=1+1', '-0.01'],
      ['bom_at', '\ufeff@SUM(1+1)', '0.00'],
      ['newline_eq', '\n=1+1', '-99999999999999999999.987654'],
      ['plus_formula', '+1+1', '42'],
      ['plus_number', '+123.45', null],
      ['minus_formula', "-cmd|'/C calc'!A0", '1'],
      ['minus_expr', '-1+1', '2'],
      ['space_minus', '  -123.45', '3'],
      ['at_prefix', '@SUM(1+1)', '4'],
      ['tab_eq', '\t=1+1', '5'],
      ['cr_eq', '\r=1+1', '6'],
      ['tab_text', '\thello', '7'],
      ['cr_text', '\rworld', '8'],
      ['rfc_chars', 'a, "b"\nc', '9'],
      ['legit_neg', '-123.45', '-45.6700'],
      ['bool_check', 'flag', true],
    ];

    const result = serializeExplorationCsv({ columns, rows });

    expect(result.rowCount).toBe(rows.length);
    expect(result.byteSize).toBe(new TextEncoder().encode(result.content).byteLength);
    // Neutralized cells: rows 0..14 (15 cells)
    expect(result.formulaGuardAppliedCount).toBe(15);

    const lines = result.content.split('\r\n');
    expect(lines[0]).toBe('label,value,amount');
    expect(lines[1]).toBe("direct_eq,'=SUM(A1:A2),12345678901234567890.123456");
    expect(lines[2]).toBe("space_eq,'  =SUM(A1:A2),-123.4500");
    expect(lines[3]).toBe("nbspace_eq,'\u00a0=1+1,-0.01");
    expect(lines[4]).toBe("bom_at,'\ufeff@SUM(1+1),0.00");
    expect(lines[5]).toBe('newline_eq,"\'\n=1+1",-99999999999999999999.987654'.replace('\'\n', "'\n"));
    expect(lines[6]).toBe("plus_formula,'+1+1,42");
    expect(lines[7]).toBe("plus_number,'+123.45,");
    expect(lines[8]).toBe("minus_formula,'-cmd|'/C calc'!A0,1");
    expect(lines[9]).toBe("minus_expr,'-1+1,2");
    expect(lines[10]).toBe("space_minus,'  -123.45,3");
    expect(lines[11]).toBe("at_prefix,'@SUM(1+1),4");
    expect(lines[12]).toBe("tab_eq,'\t=1+1,5");
    expect(lines[13]).toBe('cr_eq,"\'\r=1+1",6');
    expect(lines[14]).toBe("tab_text,'\thello,7");
    expect(lines[15]).toBe('cr_text,"\'\rworld",8');
    // RFC 4180 multiline quoted cell is split across two raw lines when splitting on \r\n (here it's \n)
    expect(result.content).toContain('"a, ""b""\nc",9');
    expect(result.content).toContain('legit_neg,-123.45,-45.6700');
    expect(result.content).toContain('bool_check,flag,true');
  });

  it('guards column headers against formula injection and counts them', () => {
    const result = serializeExplorationCsv({
      columns: [
        { name: '=HDR()', logicalType: 'string' },
        { name: 'normal', logicalType: 'integer' },
      ],
      rows: [['ok', '10']],
    });
    expect(result.formulaGuardAppliedCount).toBe(1);
    expect(result.content).toBe("'=HDR(),normal\r\nok,10");
  });
});

describe('buildExplorationMarkdownReport', () => {
  it('includes title, period, sources, metrics, summary, tables, chart info, truncation, caveats, and redacted SQL', () => {
    const report = buildExplorationMarkdownReport({
      title: 'Monthly Valid Sales',
      periodLabel: '2026-07 ~ 2026-12',
      generatedAt: '2026-12-31T12:00:00.000Z',
      summaryText: 'CNY valid sales grew steadily in Q4.',
      dataSourceNames: ['Demo Source'],
      appliedMetricCodes: ['valid_sales'],
      disclosureNotes: 'Cancelled orders excluded.',
      caveats: ['Correlation does not imply causation.'],
      sections: [
        {
          kind: 'kpi_cards',
          title: 'Key Metrics',
          items: [{ label: 'Total CNY', value: '12345678901234567890.1234', unit: 'CNY', comparisonNote: '+10%' }],
        },
        {
          kind: 'table',
          title: 'Sales by Month',
          columns: [
            { name: 'month', label: 'Month', logicalType: 'string' },
            { name: 'sales', label: 'Sales', logicalType: 'decimal' },
          ],
          rows: [
            ['2026-11', '1000.0050'],
            ['2026-12 | adj', '-50.2500'],
          ],
          truncated: true,
        },
        {
          kind: 'chart',
          title: 'Sales Trend',
          chartType: 'line',
          xColumn: 'month',
          seriesLabels: ['Sales (CNY)'],
        },
      ],
      queries: [
        {
          dataSourceName: 'Demo Source',
          sqlText: "SELECT month, SUM(total_amount) AS sales FROM orders WHERE status = 'completed' GROUP BY month",
          sqlFingerprint: 'a'.repeat(64),
          rowCount: 2,
          durationMs: 12,
          truncated: true,
          egressPolicy: 'controlled_aggregate',
          egressDecision: 'aggregate_allowed',
        },
      ],
    });

    expect(report.rowCount).toBe(2);
    expect(report.byteSize).toBe(new TextEncoder().encode(report.content).byteLength);
    expect(report.content).toContain('# Monthly Valid Sales');
    expect(report.content).toContain('2026-07 ~ 2026-12');
    expect(report.content).toContain('Demo Source');
    expect(report.content).toContain('valid_sales');
    expect(report.content).toContain('CNY valid sales grew steadily in Q4.');
    expect(report.content).toContain('12345678901234567890.1234');
    expect(report.content).toContain('2026-12 \\| adj');
    expect(report.content).toContain('-50.2500');
    expect(report.content).toContain('line');
    expect(report.content).toContain('truncated');
    expect(report.content).toContain('Correlation does not imply causation.');
    expect(report.content).toContain('```sql');
    expect(report.content).toContain('SELECT month, SUM(total_amount)');
  });
});

describe('filename sanitization and Content-Disposition', () => {
  it('strips dangerous characters and builds RFC 5987 attachment header', () => {
    expect(sanitizeExportFilename('../销售\r\n"报表"?v1', 'csv')).toBe('销售-报表-v1.csv');
    expect(sanitizeExportFilename('   ', 'md')).toBe('exploration-export.md');

    const header = buildContentDispositionAttachment('月度销售/报告', 'csv');
    expect(header).toMatch(/^attachment; filename="[A-Za-z0-9._-]+\.csv"; filename\*=UTF-8''/);
    expect(header).not.toMatch(/[\r\n]/);
  });
});
