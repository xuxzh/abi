import type { ApprovedScopeEntry } from '@abi/shared';
import { describe, expect, it } from 'vitest';
import { analyzeSqlForEgress } from './sql-aggregate-egress.js';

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
  entry('customers', 'region', 'inherit'),
  entry('customers', 'email', 'masked', 'hash'),
  entry('customers', 'phone', 'block_egress'),
  entry('customers', 'ssn', 'block_egress'),
  entry('orders', 'id', 'inherit'),
  entry('orders', 'customer_id', 'inherit'),
  entry('orders', 'status', 'inherit'),
  entry('orders', 'currency', 'inherit'),
  entry('orders', 'total_amount', 'inherit'),
  entry('orders', 'created_at', 'inherit'),
];

describe('analyzeSqlForEgress', () => {
  it('allows valid top-level aggregate queries without GROUP BY', () => {
    const res = analyzeSqlForEgress({
      dialect: 'postgresql',
      database: 'abi_demo',
      sql: `SELECT COUNT(*) AS order_count, COALESCE(SUM(total_amount), 0) AS total_sales FROM orders WHERE status = 'completed'`,
      dataSourcePolicy: 'controlled_aggregate',
      activeEntries: ENTRIES,
    });
    expect(res.ok).toBe(true);
    expect(res.isTopLevelAggregate).toBe(true);
    expect(res.blockedAggregateReasons).toEqual([]);
  });

  it('allows valid GROUP BY queries and tracks masked output bindings with aliases', () => {
    const res = analyzeSqlForEgress({
      dialect: 'postgresql',
      database: 'abi_demo',
      sql: `SELECT c.region, c.email AS customer_key, SUM(o.total_amount) AS sales
            FROM orders o
            JOIN customers c ON c.id = o.customer_id
            WHERE o.status = 'completed'
            GROUP BY c.region, c.email`,
      dataSourcePolicy: 'controlled_aggregate',
      activeEntries: ENTRIES,
    });
    expect(res.ok).toBe(true);
    expect(res.isTopLevelAggregate).toBe(true);
    expect(res.outputBindings[0]?.effectiveMode).toBe('inherit');
    expect(res.outputBindings[1]?.effectiveMode).toBe('masked');
    expect(res.outputBindings[1]?.maskingRule).toBe('hash');
    expect(res.outputBindings[1]?.outputName).toBe('customer_key');
    expect(res.outputBindings[2]?.effectiveMode).toBe('inherit');
  });

  it('downgrades non-aggregate detail queries, DISTINCT, window functions, and scalar subqueries', () => {
    const cases = [
      `SELECT id, total_amount FROM orders`,
      `SELECT DISTINCT currency FROM orders`,
      `SELECT id, SUM(total_amount) OVER () AS running FROM orders`,
      `SELECT id, (SELECT COUNT(*) FROM orders) AS cnt FROM orders`,
      `SELECT currency, COUNT(*) FROM orders`,
      `SELECT currency, COUNT(*) FROM orders GROUP BY currency UNION ALL SELECT id, total_amount FROM orders`,
    ];
    for (const sql of cases) {
      const res = analyzeSqlForEgress({
        dialect: 'postgresql',
        database: 'abi_demo',
        sql,
        dataSourcePolicy: 'controlled_aggregate',
        activeEntries: ENTRIES,
      });
      expect(res.isTopLevelAggregate, sql).toBe(false);
    }
  });

  it('blocks block_egress columns in SELECT projection, GROUP BY (incl. ordinal/alias), and MIN/MAX', () => {
    const cases: Array<{ sql: string; expectedCol: string }> = [
      { sql: `SELECT phone, COUNT(*) FROM customers GROUP BY phone`, expectedCol: 'phone' },
      { sql: `SELECT COUNT(*) FROM customers GROUP BY phone`, expectedCol: 'phone' },
      { sql: `SELECT COUNT(*) AS cnt, phone AS p FROM customers GROUP BY 2`, expectedCol: 'phone' },
      { sql: `SELECT COUNT(*) AS cnt, phone AS p FROM customers GROUP BY p`, expectedCol: 'phone' },
      { sql: `SELECT MIN(phone) FROM customers`, expectedCol: 'phone' },
      { sql: `SELECT MAX(ssn) FROM customers`, expectedCol: 'ssn' },
      { sql: `SELECT COUNT(phone) FROM customers`, expectedCol: 'phone' },
      { sql: `SELECT COUNT(*) FROM customers HAVING MIN(phone) > '130'`, expectedCol: 'phone' },
      { sql: `SELECT COUNT(*) FROM customers ORDER BY MAX(ssn)`, expectedCol: 'ssn' },
      {
        sql: `WITH c AS (SELECT phone AS p FROM customers) SELECT p, COUNT(*) FROM c GROUP BY p`,
        expectedCol: 'phone',
      },
      {
        sql: `WITH c AS (SELECT MIN(phone) AS m FROM customers) SELECT m FROM c`,
        expectedCol: 'phone',
      },
      {
        sql: `SELECT sub.p, COUNT(*) FROM (SELECT phone AS p FROM customers) sub GROUP BY sub.p`,
        expectedCol: 'phone',
      },
      {
        sql: `SELECT sub.cnt FROM (SELECT COUNT(*) AS cnt FROM customers GROUP BY phone) sub`,
        expectedCol: 'phone',
      },
      {
        sql: `SELECT CAST(COUNT(id) AS numeric)::numeric FROM customers GROUP BY phone`,
        expectedCol: 'phone',
      },
    ];
    for (const { sql, expectedCol } of cases) {
      const res = analyzeSqlForEgress({
        dialect: 'postgresql',
        database: 'abi_demo',
        sql,
        dataSourcePolicy: 'controlled_aggregate',
        activeEntries: ENTRIES,
      });
      expect(res.blockedAggregateColumns, sql).toContain(expectedCol);
      expect(res.blockedAggregateReasons.length, sql).toBeGreaterThan(0);
    }
  });

  it('tracks aliased and wrapped block_egress and masked output columns in controlled_detail', () => {
    const res = analyzeSqlForEgress({
      dialect: 'postgresql',
      database: 'abi_demo',
      sql: `SELECT c.id, c.name AS customer_name, UPPER(c.phone) AS contact, c.email AS mail_key FROM customers c`,
      dataSourcePolicy: 'controlled_detail',
      activeEntries: ENTRIES,
    });
    expect(res.ok).toBe(true);
    expect(res.outputBindings).toHaveLength(4);
    expect(res.outputBindings[0]).toMatchObject({ effectiveMode: 'inherit' });
    expect(res.outputBindings[1]).toMatchObject({
      outputName: 'customer_name',
      effectiveMode: 'masked',
      maskingRule: 'partial_mask',
    });
    expect(res.outputBindings[2]).toMatchObject({
      outputName: 'contact',
      effectiveMode: 'block_egress',
    });
    expect(res.outputBindings[3]).toMatchObject({
      outputName: 'mail_key',
      effectiveMode: 'masked',
      maskingRule: 'hash',
    });
  });

  it('allows UNION ALL where every top-level branch is aggregated and unblocked', () => {
    const res = analyzeSqlForEgress({
      dialect: 'postgresql',
      database: 'abi_demo',
      sql: `SELECT 'CNY' AS currency, COUNT(*) AS cnt FROM orders WHERE currency = 'CNY'
            UNION ALL
            SELECT 'USD' AS currency, COUNT(*) AS cnt FROM orders WHERE currency = 'USD'`,
      dataSourcePolicy: 'controlled_aggregate',
      activeEntries: ENTRIES,
    });
    expect(res.ok).toBe(true);
    expect(res.isTopLevelAggregate).toBe(true);
    expect(res.blockedAggregateColumns).toEqual([]);
  });

  it('clamps all columns to block_egress when dataSourcePolicy is metadata_only', () => {
    const res = analyzeSqlForEgress({
      dialect: 'postgresql',
      database: 'abi_demo',
      sql: `SELECT currency, SUM(total_amount) AS sales FROM orders GROUP BY currency`,
      dataSourcePolicy: 'metadata_only',
      activeEntries: ENTRIES,
    });
    expect(res.ok).toBe(true);
    expect(res.outputBindings.every((b) => b.effectiveMode === 'block_egress')).toBe(true);
  });

  it('propagates block_egress across UNION ALL branches in controlled_detail', () => {
    const res = analyzeSqlForEgress({
      dialect: 'postgresql',
      database: 'abi_demo',
      sql: `SELECT region AS label FROM customers UNION ALL SELECT phone AS label FROM customers`,
      dataSourcePolicy: 'controlled_detail',
      activeEntries: ENTRIES,
    });
    expect(res.ok).toBe(true);
    expect(res.outputBindings[0]?.effectiveMode).toBe('block_egress');
  });

  it('propagates block_egress, masked, and unaggregated status from scalar/nested/ARRAY subqueries', () => {
    // 1. controlled_aggregate must block block_egress columns in scalar, COALESCE, CASE, ARRAY, and nested subqueries
    const aggBlockedCases = [
      `SELECT (SELECT phone FROM customers LIMIT 1) AS p, COUNT(*) AS cnt FROM orders`,
      `SELECT COALESCE((SELECT phone FROM customers LIMIT 1), 'n/a') AS p, COUNT(*) AS cnt FROM orders`,
      `SELECT CASE WHEN COUNT(*) > 0 THEN (SELECT phone FROM customers LIMIT 1) ELSE 'n/a' END AS p FROM orders`,
      `SELECT ARRAY(SELECT phone FROM customers) AS phones, COUNT(*) AS cnt FROM orders`,
      `SELECT (SELECT (SELECT ssn FROM customers LIMIT 1) FROM orders LIMIT 1) AS s, COUNT(*) AS cnt FROM orders`,
    ];
    for (const sql of aggBlockedCases) {
      const res = analyzeSqlForEgress({
        dialect: 'postgresql',
        database: 'abi_demo',
        sql,
        dataSourcePolicy: 'controlled_aggregate',
        activeEntries: ENTRIES,
      });
      expect(res.ok, sql).toBe(true);
      expect(res.isTopLevelAggregate, sql).toBe(false);
      expect(res.blockedAggregateColumns.length, sql).toBeGreaterThan(0);
    }

    // 2. Scalar subquery returning non-blocked column outside aggregate must still fail closed as non-aggregate
    const scalarUnagg = analyzeSqlForEgress({
      dialect: 'postgresql',
      database: 'abi_demo',
      sql: `SELECT (SELECT currency FROM orders LIMIT 1) AS cur, COUNT(*) AS cnt FROM orders`,
      dataSourcePolicy: 'controlled_aggregate',
      activeEntries: ENTRIES,
    });
    expect(scalarUnagg.isTopLevelAggregate).toBe(false);

    // 3. controlled_detail must propagate block_egress and masked bindings from scalar/ARRAY/nested subqueries
    const detailRes = analyzeSqlForEgress({
      dialect: 'postgresql',
      database: 'abi_demo',
      sql: `SELECT
              (SELECT phone FROM customers LIMIT 1) AS p,
              COALESCE((SELECT email FROM customers LIMIT 1), 'none') AS e,
              CASE WHEN true THEN (SELECT name FROM customers LIMIT 1) END AS n,
              ARRAY(SELECT phone FROM customers) AS phones,
              (SELECT (SELECT ssn FROM customers LIMIT 1) FROM orders LIMIT 1) AS nested_s
            FROM orders`,
      dataSourcePolicy: 'controlled_detail',
      activeEntries: ENTRIES,
    });
    expect(detailRes.ok).toBe(true);
    expect(detailRes.outputBindings[0]).toMatchObject({ outputName: 'p', effectiveMode: 'block_egress' });
    expect(detailRes.outputBindings[1]).toMatchObject({
      outputName: 'e',
      effectiveMode: 'masked',
      maskingRule: 'hash',
    });
    expect(detailRes.outputBindings[2]).toMatchObject({
      outputName: 'n',
      effectiveMode: 'masked',
      maskingRule: 'partial_mask',
    });
    expect(detailRes.outputBindings[3]).toMatchObject({
      outputName: 'phones',
      effectiveMode: 'block_egress',
    });
    expect(detailRes.outputBindings[4]).toMatchObject({
      outputName: 'nested_s',
      effectiveMode: 'block_egress',
    });
  });

  it('fails closed on unanalyzable SQL', () => {
    const res = analyzeSqlForEgress({
      dialect: 'postgresql',
      database: 'abi_demo',
      sql: `SELECT 'unclosed string FROM orders`,
      dataSourcePolicy: 'controlled_aggregate',
      activeEntries: ENTRIES,
    });
    expect(res.ok).toBe(false);
    expect(res.isTopLevelAggregate).toBe(false);
  });
});
