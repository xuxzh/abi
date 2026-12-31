import {
  DEFAULT_EGRESS_LIMITS,
  EgressModelPayloadSchema,
  type ApprovedScopeEntry,
  type ControlledQueryColumn,
  type ControlledQueryCellValue,
} from '@abi/shared';
import { describe, expect, it } from 'vitest';
import {
  buildEgressAuditDetail,
  evaluateEgressGate,
  maskCellValue,
  sanitizeDbErrorForModel,
  sanitizeTextForModel,
} from './egress-gate.js';

function entry(
  table: string,
  column: string,
  egressMode: 'inherit' | 'masked' | 'block_egress' = 'inherit',
  maskingRule: 'partial_mask' | 'hash' | 'redact' | null = null,
): ApprovedScopeEntry {
  return {
    database: 'abi_demo',
    schema: 'public',
    table,
    column,
    approvedAt: '2026-12-31T00:00:00.000Z',
    driftStatus: 'active',
    egressMode,
    maskingRule,
  };
}

const ENTRIES: ApprovedScopeEntry[] = [
  entry('customers', 'id', 'inherit'),
  entry('customers', 'name', 'masked', 'partial_mask'),
  entry('customers', 'email', 'masked', 'hash'),
  entry('customers', 'notes', 'masked', 'redact'),
  entry('customers', 'phone', 'block_egress'),
  entry('orders', 'id', 'inherit'),
  entry('orders', 'currency', 'inherit'),
  entry('orders', 'status', 'inherit'),
  entry('orders', 'total_amount', 'inherit'),
];

const RESULT_ID = '11111111-1111-4111-8111-111111111111';
const DS_ID = '22222222-2222-4222-8222-222222222222';
const TASK_ID = '33333333-3333-4333-8333-333333333333';
const MODEL_ID = '44444444-4444-4444-8444-444444444444';
const PROVIDER_ID = '55555555-5555-4555-8555-555555555555';

const BASE_META = {
  resultId: RESULT_ID,
  dataSourceId: DS_ID,
  dialect: 'postgresql' as const,
  database: 'abi_demo',
  durationMs: 42,
  truncated: false,
  taskSalt: 'task-salt-fixed-hex-01',
};

describe('maskCellValue', () => {
  it('applies partial_mask, deterministic per-task hash, and redact while preserving null', () => {
    expect(maskCellValue(null, 'partial_mask', 'salt-1')).toBeNull();
    expect(maskCellValue('ab', 'partial_mask', 'salt-1')).toBe('***');
    expect(maskCellValue('abcd', 'partial_mask', 'salt-1')).toBe('***');
    expect(maskCellValue('123456', 'partial_mask', 'salt-1')).toBe('1***6');
    expect(maskCellValue('13800138000', 'partial_mask', 'salt-1')).toBe('13***00');
    expect(maskCellValue('alice@example.com', 'partial_mask', 'salt-1')).toBe('al***om');

    const h1 = maskCellValue('alice@example.com', 'hash', 'salt-a');
    const h2 = maskCellValue('alice@example.com', 'hash', 'salt-a');
    const h3 = maskCellValue('bob@example.com', 'hash', 'salt-a');
    const h4 = maskCellValue('alice@example.com', 'hash', 'salt-b');
    expect(h1).toMatch(/^anon_[0-9a-f]{8}$/);
    expect(h1).toBe(h2);
    expect(h1).not.toBe(h3);
    expect(h1).not.toBe(h4);
    expect(maskCellValue(null, 'hash', 'salt-a')).toBeNull();

    expect(maskCellValue('sensitive note', 'redact', 'salt-a')).toBe('[REDACTED]');
    expect(maskCellValue(null, 'redact', 'salt-a')).toBeNull();
  });
});

describe('evaluateEgressGate', () => {
  it('returns metadata envelope with zero cell or aggregate values under metadata_only', () => {
    const columns: ControlledQueryColumn[] = [
      { name: 'currency', logicalType: 'string' },
      { name: 'total_sales', logicalType: 'decimal' },
    ];
    const rows: ControlledQueryCellValue[][] = [
      ['CNY', '12345.67'],
      ['USD', '9999.00'],
    ];

    const evalRes = evaluateEgressGate({
      ...BASE_META,
      dataSourcePolicy: 'metadata_only',
      sql: `SELECT currency, SUM(total_amount) AS total_sales FROM orders GROUP BY currency`,
      activeEntries: ENTRIES,
      columns,
      rows,
    });

    const parsed = EgressModelPayloadSchema.parse(evalRes.payload);
    expect(parsed.egressPolicy).toBe('metadata_only');
    expect(parsed.egressDecision).toBe('metadata_only');
    expect(parsed.rows).toBeUndefined();
    expect(parsed.rowCount).toBe(2);
    expect(evalRes.rowsSentToModel).toBe(0);
    expect(JSON.stringify(parsed)).not.toContain('12345.67');
    expect(JSON.stringify(parsed)).not.toContain('9999.00');
    expect(JSON.stringify(parsed)).not.toContain('CNY');
    expect(evalRes.blockedColumns).toEqual(['currency', 'total_sales']);
  });

  it('allows valid aggregate queries with masking under controlled_aggregate', () => {
    const columns: ControlledQueryColumn[] = [
      { name: 'customer_key', logicalType: 'string' },
      { name: 'sales', logicalType: 'decimal' },
    ];
    const rows: ControlledQueryCellValue[][] = [
      ['alice@example.com', '12500.50'],
      ['bob@example.com', '3200.00'],
    ];

    const evalRes = evaluateEgressGate({
      ...BASE_META,
      dataSourcePolicy: 'controlled_aggregate',
      sql: `SELECT c.email AS customer_key, SUM(o.total_amount) AS sales
            FROM customers c JOIN orders o ON o.id = c.id
            GROUP BY c.email`,
      activeEntries: ENTRIES,
      columns,
      rows,
    });

    expect(evalRes.payload.egressDecision).toBe('aggregate_allowed');
    expect(evalRes.payload.rows).toHaveLength(2);
    expect(evalRes.payload.rows![0]![0]).toMatch(/^anon_[0-9a-f]{8}$/);
    expect(evalRes.payload.rows![0]![1]).toBe('12500.50');
    expect(evalRes.maskedColumns).toEqual(['customer_key']);
    expect(evalRes.blockedColumns).toEqual([]);
    expect(JSON.stringify(evalRes.payload)).not.toContain('alice@example.com');
  });

  it('downgrades non-aggregate detail queries to metadata-only with rewrite hint under controlled_aggregate', () => {
    const columns: ControlledQueryColumn[] = [
      { name: 'id', logicalType: 'integer' },
      { name: 'total_amount', logicalType: 'decimal' },
    ];
    const rows: ControlledQueryCellValue[][] = [[101, '8888.88']];

    const evalRes = evaluateEgressGate({
      ...BASE_META,
      dataSourcePolicy: 'controlled_aggregate',
      sql: `SELECT id, total_amount FROM orders`,
      activeEntries: ENTRIES,
      columns,
      rows,
    });

    expect(evalRes.payload.egressDecision).toBe('downgraded_to_user_only');
    expect(evalRes.payload.rows).toBeUndefined();
    expect(evalRes.payload.hint).toMatch(/GROUP BY|aggregat/i);
    expect(evalRes.rowsSentToModel).toBe(0);
    expect(JSON.stringify(evalRes.payload)).not.toContain('8888.88');
  });

  it('blocks block_egress columns in MIN/MAX/GROUP BY/SELECT under controlled_aggregate', () => {
    const evalRes = evaluateEgressGate({
      ...BASE_META,
      dataSourcePolicy: 'controlled_aggregate',
      sql: `SELECT MIN(phone) AS min_phone FROM customers`,
      activeEntries: ENTRIES,
      columns: [{ name: 'min_phone', logicalType: 'string' }],
      rows: [['13800138000']],
    });

    expect(evalRes.payload.egressDecision).toBe('blocked');
    expect(evalRes.payload.rows).toBeUndefined();
    expect(evalRes.blockedColumns).toContain('phone');
    expect(evalRes.rowsSentToModel).toBe(0);
    expect(JSON.stringify(evalRes.payload)).not.toContain('13800138000');
  });

  it('removes aliased/wrapped block_egress columns and applies all 3 masking rules under controlled_detail', () => {
    const columns: ControlledQueryColumn[] = [
      { name: 'id', logicalType: 'integer' },
      { name: 'name', logicalType: 'string' },
      { name: 'mail_key', logicalType: 'string' },
      { name: 'notes', logicalType: 'string' },
      { name: 'contact', logicalType: 'string' },
    ];
    const rows: ControlledQueryCellValue[][] = [
      [1, 'Zhang Sanfeng', 'zhang@corp.com', 'vip secret', '13800138000'],
      [2, 'Zhang Sanfeng', 'zhang@corp.com', null, '13900139000'],
    ];

    const evalRes = evaluateEgressGate({
      ...BASE_META,
      dataSourcePolicy: 'controlled_detail',
      sql: `SELECT id, name, email AS mail_key, notes, UPPER(phone) AS contact FROM customers`,
      activeEntries: ENTRIES,
      columns,
      rows,
    });

    expect(evalRes.payload.egressDecision).toBe('detail_allowed');
    expect(evalRes.payload.columns.map((c) => c.name)).toEqual(['id', 'name', 'mail_key', 'notes']);
    expect(evalRes.blockedColumns).toEqual(['contact']);
    expect(evalRes.maskedColumns).toEqual(['name', 'mail_key', 'notes']);

    const [r1, r2] = evalRes.payload.rows!;
    expect(r1![0]).toBe(1);
    expect(r1![1]).toBe('Zh***ng');
    expect(r1![2]).toMatch(/^anon_[0-9a-f]{8}$/);
    expect(r1![2]).toBe(r2![2]); // consistent within single task
    expect(r1![3]).toBe('[REDACTED]');
    expect(r2![3]).toBeNull();

    const serialized = JSON.stringify(evalRes.payload);
    expect(serialized).not.toContain('13800138000');
    expect(serialized).not.toContain('13900139000');
    expect(serialized).not.toContain('zhang@corp.com');
    expect(serialized).not.toContain('vip secret');
    expect(serialized).not.toContain('Zhang Sanfeng');
  });

  it('truncates rows, cell length, and UTF-8 JSON bytes within configured caps', () => {
    const columns: ControlledQueryColumn[] = [
      { name: 'id', logicalType: 'integer' },
      { name: 'status', logicalType: 'string' },
    ];
    const longText = '中'.repeat(400);
    const manyRows: ControlledQueryCellValue[][] = Array.from({ length: 80 }, (_, idx) => [
      idx + 1,
      longText,
    ]);

    // Default 50 rows / 256 chars / 16 KiB
    const evalDefault = evaluateEgressGate({
      ...BASE_META,
      dataSourcePolicy: 'controlled_detail',
      sql: `SELECT id, status FROM orders`,
      activeEntries: ENTRIES,
      columns,
      rows: manyRows,
      limits: DEFAULT_EGRESS_LIMITS,
    });
    expect(evalDefault.payload.modelViewTruncated).toBe(true);
    expect(evalDefault.payload.rows!.length).toBeLessThanOrEqual(50);
    expect(evalDefault.bytesSentToModel).toBeLessThanOrEqual(DEFAULT_EGRESS_LIMITS.maxModelBytes);
    const firstCell = String(evalDefault.payload.rows![0]![1]);
    expect(firstCell.length).toBeLessThanOrEqual(DEFAULT_EGRESS_LIMITS.maxModelCellChars);
    expect(evalDefault.payload.rowCount).toBe(80); // preserves real total rowCount
  });

  it('blocks scalar/nested/ARRAY subquery leaks in controlled_aggregate and omits/masks them in controlled_detail', () => {
    const aggBlocked = evaluateEgressGate({
      ...BASE_META,
      dataSourcePolicy: 'controlled_aggregate',
      sql: `SELECT (SELECT phone FROM customers LIMIT 1) AS p, COUNT(*) AS cnt FROM orders`,
      activeEntries: ENTRIES,
      columns: [
        { name: 'p', logicalType: 'string' },
        { name: 'cnt', logicalType: 'integer' },
      ],
      rows: [['13800138000', 5]],
    });
    expect(aggBlocked.egressDecision).toBe('blocked');
    expect(aggBlocked.payload.rows).toBeUndefined();
    expect(aggBlocked.blockedColumns).toContain('phone');
    expect(JSON.stringify(aggBlocked.payload)).not.toContain('13800138000');

    const detailRes = evaluateEgressGate({
      ...BASE_META,
      dataSourcePolicy: 'controlled_detail',
      sql: `SELECT
              id,
              (SELECT phone FROM customers LIMIT 1) AS p,
              COALESCE((SELECT email FROM customers LIMIT 1), 'x') AS e,
              ARRAY(SELECT phone FROM customers) AS phones
            FROM orders`,
      activeEntries: ENTRIES,
      columns: [
        { name: 'id', logicalType: 'integer' },
        { name: 'p', logicalType: 'string' },
        { name: 'e', logicalType: 'string' },
        { name: 'phones', logicalType: 'string' },
      ],
      rows: [[1, '13800138000', 'alice@example.com', '{13800138000}']],
    });
    expect(detailRes.egressDecision).toBe('detail_allowed');
    expect(detailRes.payload.columns.map((c) => c.name)).toEqual(['id', 'e']);
    expect(detailRes.blockedColumns).toEqual(['p', 'phones']);
    expect(detailRes.maskedColumns).toEqual(['e']);
    expect(detailRes.payload.rows![0]![1]).toMatch(/^anon_[0-9a-f]{8}$/);
    const serialized = JSON.stringify(detailRes.payload);
    expect(serialized).not.toContain('13800138000');
    expect(serialized).not.toContain('alice@example.com');
  });

  it('trims verbose hint and blockedColumns metadata when envelope alone exceeds maxModelBytes', () => {
    const blockedCount = 120;
    const entries: ApprovedScopeEntry[] = Array.from({ length: blockedCount }, (_, i) =>
      entry('customers', `very_long_blocked_column_name_${i}`, 'block_egress'),
    );
    const columns: ControlledQueryColumn[] = Array.from({ length: blockedCount }, (_, i) => ({
      name: `very_long_blocked_column_name_${i}`,
      logicalType: 'string',
    }));
    const rows: ControlledQueryCellValue[][] = [
      Array.from({ length: blockedCount }, () => 'secret'),
    ];
    const colList = columns.map((c) => c.name).join(', ');

    const res = evaluateEgressGate({
      ...BASE_META,
      dataSourcePolicy: 'controlled_detail',
      sql: `SELECT ${colList} FROM customers`,
      activeEntries: entries,
      columns,
      rows,
      limits: {
        maxModelRows: 50,
        maxModelBytes: 1024,
        maxModelCellChars: 256,
      },
    });
    expect(res.rowsSentToModel).toBe(0);
    expect(res.modelViewTruncated).toBe(true);
    expect(res.bytesSentToModel).toBeLessThanOrEqual(1024);
    expect(res.bytesSentToModel).toBe(Buffer.byteLength(JSON.stringify(res.payload), 'utf8'));
    expect(res.payload.hint).toBeUndefined();
  });

  it('builds zero-value audit detail payload', () => {
    const evalRes = evaluateEgressGate({
      ...BASE_META,
      dataSourcePolicy: 'controlled_detail',
      sql: `SELECT id, phone FROM customers`,
      activeEntries: ENTRIES,
      columns: [
        { name: 'id', logicalType: 'integer' },
        { name: 'phone', logicalType: 'string' },
      ],
      rows: [[1, '13800138000']],
    });

    const detail = buildEgressAuditDetail(evalRes, {
      dataSourceId: DS_ID,
      taskId: TASK_ID,
      modelId: MODEL_ID,
      providerId: PROVIDER_ID,
      sqlFingerprint: 'a'.repeat(64),
    });

    expect(detail).toMatchObject({
      dataSourceId: DS_ID,
      taskId: TASK_ID,
      modelId: MODEL_ID,
      providerId: PROVIDER_ID,
      resultId: RESULT_ID,
      egressPolicy: 'controlled_detail',
      egressDecision: 'detail_allowed',
      rowsTotal: 1,
      rowsSentToModel: 1,
      blockedColumns: ['phone'],
      sqlFingerprint: 'a'.repeat(64),
    });
    expect(JSON.stringify(detail)).not.toContain('13800138000');
  });
});

describe('DB error and text de-valuation', () => {
  it('strips business cell values from PostgreSQL, MySQL, and MSSQL error messages', () => {
    const pgErr = sanitizeDbErrorForModel(
      'QUERY_FAILED',
      `duplicate key value violates unique constraint "customers_email_key"\nDETAIL: Key (email)=(alice@secret-corp.com) already exists.`,
    );
    expect(pgErr.message).not.toContain('alice@secret-corp.com');
    expect(pgErr.message).not.toContain('Key (email)=');

    const pgSyntax = sanitizeDbErrorForModel(
      'QUERY_FAILED',
      `invalid input syntax for type numeric: "SUPER-SECRET-999"`,
    );
    expect(pgSyntax.message).not.toContain('SUPER-SECRET-999');

    const mysqlErr = sanitizeDbErrorForModel(
      'QUERY_FAILED',
      `Duplicate entry '13800138000' for key 'customers.phone'`,
    );
    expect(mysqlErr.message).not.toContain('13800138000');

    const mssqlErr = sanitizeDbErrorForModel(
      'QUERY_FAILED',
      `Violation of UNIQUE KEY constraint. The duplicate key value is (alice@secret-corp.com, 13800138000).`,
    );
    expect(mssqlErr.message).not.toContain('alice@secret-corp.com');
    expect(mssqlErr.message).not.toContain('13800138000');

    const sanitizedText = sanitizeTextForModel(
      'Connection failed postgres://user:pass123@host/db Bearer sk-1234567890 contact alice@corp.com',
    );
    expect(sanitizedText).not.toContain('pass123');
    expect(sanitizedText).not.toContain('sk-1234567890');
    expect(sanitizedText).not.toContain('alice@corp.com');

    const metaErr = sanitizeDbErrorForModel(
      'QUERY_FAILED',
      `invalid syntax near "TOP_SECRET_CUSTOMER_VALUE"`,
      { metadataOnly: true },
    );
    expect(metaErr.message).not.toContain('TOP_SECRET_CUSTOMER_VALUE');
    expect(metaErr.message).toContain('metadata_only');
  });
});
