import type { ApprovedScopeEntry } from '@abi/shared';
import { describe, expect, it } from 'vitest';
import { validateSqlApprovedScope, validateSqlApprovedScopeWithRefs } from './sql-scope-gate.js';

const NOW = '2026-12-31T00:00:00.000Z';

function entry(
  schema: string,
  table: string,
  column: string,
  driftStatus: ApprovedScopeEntry['driftStatus'] = 'active',
  database = 'biz_db',
): ApprovedScopeEntry {
  return {
    database,
    schema,
    table,
    column,
    approvedAt: NOW,
    approvedBy: null,
    driftStatus,
    egressMode: 'inherit',
    maskingRule: null,
  };
}

const BASE_ACTIVE: ApprovedScopeEntry[] = [
  entry('public', 'orders', 'id'),
  entry('public', 'orders', 'customer_id'),
  entry('public', 'orders', 'status'),
  entry('public', 'orders', 'amount'),
  entry('public', 'orders', 'created_at'),
  entry('public', 'customers', 'id'),
  entry('public', 'customers', 'name'),
  entry('public', 'customers', 'region'),
  entry('analytics', 'daily_sales', 'day'),
  entry('analytics', 'daily_sales', 'revenue'),
];

const BASE_DRIFTED: ApprovedScopeEntry[] = [
  entry('public', 'orders', 'legacy_code', 'missing_column'),
  entry('public', 'old_orders', 'id', 'missing_table'),
];

function check(
  sql: string,
  options?: {
    dialect?: 'postgresql' | 'mysql' | 'mssql' | 'dmdb';
    database?: string;
    activeEntries?: ApprovedScopeEntry[];
    driftedEntries?: ApprovedScopeEntry[];
    allKnownColumnsByTable?: ReadonlyMap<string, ReadonlySet<string>>;
  },
) {
  return validateSqlApprovedScope({
    dialect: options?.dialect ?? 'postgresql',
    database: options?.database ?? 'biz_db',
    sql,
    activeEntries: options?.activeEntries ?? BASE_ACTIVE,
    driftedEntries: options?.driftedEntries ?? BASE_DRIFTED,
    allKnownColumnsByTable: options?.allKnownColumnsByTable,
  });
}

describe('validateSqlApprovedScope (fail-closed column-level gate)', () => {
  it('allows explicit approved columns in single-table SELECT with clauses', () => {
    const res = check(
      `SELECT id, status, SUM(amount) AS total_amount
       FROM public.orders
       WHERE status = :status AND created_at >= :startDate::timestamp
       GROUP BY id, status
       HAVING SUM(amount) > 0
       ORDER BY total_amount DESC, id ASC
       LIMIT 100`,
    );
    expect(res).toEqual({ ok: true });
  });

  it('supports quoted identifiers across dialects (PG, MySQL backticks, MSSQL brackets, DM8)', () => {
    expect(
      check('SELECT "o"."id", "o"."amount" FROM "public"."orders" AS "o"', {
        dialect: 'postgresql',
      }),
    ).toEqual({ ok: true });

    expect(
      check('SELECT `o`.`id`, `o`.`amount` FROM `sales`.`orders` `o`', {
        dialect: 'mysql',
        database: 'sales',
        activeEntries: [
          entry('sales', 'orders', 'id', 'active', 'sales'),
          entry('sales', 'orders', 'amount', 'active', 'sales'),
        ],
        driftedEntries: [],
      }),
    ).toEqual({ ok: true });

    expect(
      check('SELECT [o].[id], [o].[amount] FROM [dbo].[orders] AS [o]', {
        dialect: 'mssql',
        database: 'sales',
        activeEntries: [
          entry('dbo', 'orders', 'id', 'active', 'sales'),
          entry('dbo', 'orders', 'amount', 'active', 'sales'),
        ],
        driftedEntries: [],
      }),
    ).toEqual({ ok: true });

    expect(
      check('SELECT "O"."ID", "O"."AMOUNT" FROM "SALES"."ORDERS" "O"', {
        dialect: 'dmdb',
        database: 'sales',
        activeEntries: [
          entry('SALES', 'ORDERS', 'ID', 'active', 'sales'),
          entry('SALES', 'ORDERS', 'AMOUNT', 'active', 'sales'),
        ],
        driftedEntries: [],
      }),
    ).toEqual({ ok: true });
  });

  it('rejects SELECT * and alias.* / schema.table.* while allowing COUNT(*)', () => {
    expect(check('SELECT * FROM orders')).toMatchObject({
      ok: false,
      code: 'WILDCARD_FORBIDDEN',
      messageKey: 'controlledQuery.wildcardForbidden',
    });
    expect(check('SELECT o.* FROM orders o')).toMatchObject({
      ok: false,
      code: 'WILDCARD_FORBIDDEN',
    });
    expect(check('SELECT public.orders.* FROM public.orders')).toMatchObject({
      ok: false,
      code: 'WILDCARD_FORBIDDEN',
    });
    expect(check('SELECT COUNT(*), COUNT(DISTINCT customer_id) FROM orders')).toEqual({
      ok: true,
    });
    expect(
      check('SELECT o.status, COUNT(*) AS cnt FROM orders o GROUP BY o.status'),
    ).toEqual({ ok: true });
    expect(check('SELECT json_agg(*) FROM orders')).toMatchObject({
      ok: false,
      code: 'WILDCARD_FORBIDDEN',
    });
    expect(check('SELECT 1 FROM (SELECT * FROM orders) t')).toMatchObject({
      ok: false,
      code: 'WILDCARD_FORBIDDEN',
    });
  });

  it('allows multi-table JOINs when all columns are properly qualified and approved', () => {
    const res = check(
      `SELECT o.id, c.name, o.amount
       FROM orders o
       INNER JOIN customers c ON o.customer_id = c.id
       WHERE c.region = :region AND o.status <> 'cancelled'
       ORDER BY o.created_at DESC`,
    );
    expect(res).toEqual({ ok: true });
  });

  it('rejects unqualified ambiguous columns in multi-table JOINs', () => {
    expect(
      check('SELECT id, c.name FROM orders o JOIN customers c ON o.customer_id = c.id'),
    ).toMatchObject({
      ok: false,
      code: 'AMBIGUOUS_COLUMN',
      messageKey: 'controlledQuery.ambiguousColumn',
    });

    expect(
      check(
        'SELECT o.amount, c.name FROM orders o JOIN customers c ON o.customer_id = c.id WHERE id = 1',
      ),
    ).toMatchObject({
      ok: false,
      code: 'AMBIGUOUS_COLUMN',
    });

    // Ambiguous because unapproved snapshot metadata says customers also has `status`.
    const known = new Map<string, ReadonlySet<string>>([
      ['biz_db.public.orders', new Set(['id', 'customer_id', 'status', 'amount', 'created_at', 'secret'])],
      ['biz_db.public.customers', new Set(['id', 'name', 'region', 'status', 'email'])],
    ]);
    expect(
      check(
        'SELECT o.amount, c.name FROM orders o JOIN customers c ON o.customer_id = c.id WHERE status = :s',
        { allKnownColumnsByTable: known },
      ),
    ).toMatchObject({
      ok: false,
      code: 'AMBIGUOUS_COLUMN',
    });
  });

  it('rejects unapproved columns in SELECT, WHERE, JOIN, GROUP BY, HAVING, and ORDER BY', () => {
    expect(check('SELECT secret_note FROM orders')).toMatchObject({
      ok: false,
      code: 'SCOPE_VIOLATION',
      messageKey: 'controlledQuery.scopeViolation',
    });
    expect(check('SELECT id FROM orders WHERE secret_note = :v')).toMatchObject({
      ok: false,
      code: 'SCOPE_VIOLATION',
    });
    expect(
      check('SELECT o.id FROM orders o JOIN customers c ON o.customer_id = c.id AND c.phone = :p'),
    ).toMatchObject({
      ok: false,
      code: 'SCOPE_VIOLATION',
    });
    expect(
      check('SELECT o.id FROM orders o JOIN customers c USING (secret_key)'),
    ).toMatchObject({
      ok: false,
      code: 'SCOPE_VIOLATION',
    });
    expect(check('SELECT COUNT(*) FROM orders GROUP BY secret_note')).toMatchObject({
      ok: false,
      code: 'SCOPE_VIOLATION',
    });
    expect(
      check('SELECT status, COUNT(*) FROM orders GROUP BY status HAVING MAX(secret_num) > 10'),
    ).toMatchObject({
      ok: false,
      code: 'SCOPE_VIOLATION',
    });
    expect(check('SELECT id FROM orders ORDER BY secret_note DESC')).toMatchObject({
      ok: false,
      code: 'SCOPE_VIOLATION',
    });
    expect(
      check('SELECT id FROM orders WHERE customer_id IN (SELECT id FROM customers WHERE email = :e)'),
    ).toMatchObject({
      ok: false,
      code: 'SCOPE_VIOLATION',
    });
  });

  it('rejects drifted/missing approved columns and tables explicitly', () => {
    expect(check('SELECT id, legacy_code FROM orders')).toMatchObject({
      ok: false,
      code: 'DRIFTED_COLUMN',
      messageKey: 'controlledQuery.driftedColumn',
    });
    expect(check('SELECT id FROM orders WHERE legacy_code = :c')).toMatchObject({
      ok: false,
      code: 'DRIFTED_COLUMN',
    });
    expect(check('SELECT id FROM old_orders')).toMatchObject({
      ok: false,
      code: 'DRIFTED_COLUMN',
    });
  });

  it('rejects unapproved tables and cross-database references', () => {
    expect(check('SELECT id FROM audit_logs')).toMatchObject({
      ok: false,
      code: 'SCOPE_VIOLATION',
    });
    expect(check('SELECT id FROM other_db.public.orders')).toMatchObject({
      ok: false,
      code: 'SCOPE_VIOLATION',
    });
  });

  it('allows CTEs and derived tables while still validating inner and outer columns', () => {
    expect(
      check(`
        WITH paid_orders AS (
          SELECT customer_id, SUM(amount) AS total_amount
          FROM orders
          WHERE status = 'paid'
          GROUP BY customer_id
        )
        SELECT c.name, p.total_amount
        FROM paid_orders p
        JOIN customers c ON p.customer_id = c.id
        ORDER BY p.total_amount DESC
      `),
    ).toEqual({ ok: true });

    expect(
      check(`
        WITH cte (cid, total) AS (
          SELECT customer_id, amount FROM orders
        )
        SELECT cid, total FROM cte
      `),
    ).toEqual({ ok: true });

    expect(
      check(`
        WITH bad_cte AS (
          SELECT customer_id, secret_col FROM orders
        )
        SELECT customer_id FROM bad_cte
      `),
    ).toMatchObject({ ok: false, code: 'SCOPE_VIOLATION' });

    expect(
      check(`
        WITH good_cte AS (
          SELECT customer_id, amount FROM orders
        )
        SELECT secret_col FROM good_cte
      `),
    ).toMatchObject({ ok: false, code: 'SCOPE_VIOLATION' });

    expect(
      check(`
        SELECT d.total_amount
        FROM (
          SELECT status, SUM(amount) AS total_amount
          FROM orders
          GROUP BY status
        ) d
        WHERE d.status = 'paid'
      `),
    ).toEqual({ ok: true });
  });

  it('validates set operations, expressions, casts, CASE, EXTRACT, window functions, and FILTER', () => {
    expect(
      check(`
        SELECT id, CAST(amount AS numeric(18, 2)) AS amt,
               EXTRACT(YEAR FROM created_at) AS yr,
               CASE WHEN status = 'paid' THEN amount ELSE 0 END AS paid_amt,
               ROW_NUMBER() OVER (PARTITION BY customer_id ORDER BY created_at DESC) AS rn,
               COUNT(*) FILTER (WHERE status = 'paid') OVER () AS paid_cnt
        FROM orders
      `),
    ).toEqual({ ok: true });

    expect(
      check(`
        SELECT id FROM orders WHERE status = 'paid'
        UNION ALL
        SELECT secret_col FROM orders WHERE status = 'pending'
      `),
    ).toMatchObject({ ok: false, code: 'SCOPE_VIOLATION' });

    expect(check('SELECT 1 AS ping, CURRENT_TIMESTAMP AS now')).toEqual({ ok: true });
    expect(check('SELECT id FROM orders ORDER BY 1 DESC')).toEqual({ ok: true });
    expect(check('SELECT status, amount FROM orders GROUP BY 1, 2')).toEqual({ ok: true });
  });

  it('supports ambiguous bare table name detection across multiple schemas', () => {
    const multiSchema = [
      ...BASE_ACTIVE,
      entry('archive', 'orders', 'id'),
      entry('archive', 'orders', 'amount'),
    ];
    expect(check('SELECT id FROM orders', { activeEntries: multiSchema })).toMatchObject({
      ok: false,
      code: 'AMBIGUOUS_COLUMN',
    });
    expect(check('SELECT id FROM archive.orders', { activeEntries: multiSchema })).toEqual({
      ok: true,
    });
  });

  it('fails closed on NATURAL JOIN, unclosed syntax, empty queries, and table functions', () => {
    expect(check('SELECT o.id FROM orders o NATURAL JOIN customers c')).toMatchObject({
      ok: false,
      code: 'UNANALYZABLE_SQL',
      messageKey: 'controlledQuery.unanalyzableSql',
    });
    expect(check('SELECT id FROM orders WHERE (status = :s')).toMatchObject({
      ok: false,
      code: 'UNANALYZABLE_SQL',
    });
    expect(check('SELECT x FROM unnest(ARRAY[1,2]) AS x')).toMatchObject({
      ok: false,
      code: 'UNANALYZABLE_SQL',
    });
    expect(check('   ')).toMatchObject({
      ok: false,
      code: 'UNANALYZABLE_SQL',
    });
  });

  it('handles self-joins, empty scope, comments/strings, WHERE alias rejection, and correlated subqueries', () => {
    // Self-join unqualified column is ambiguous.
    expect(
      check('SELECT id FROM orders o1 JOIN orders o2 ON o1.id = o2.id'),
    ).toMatchObject({ ok: false, code: 'AMBIGUOUS_COLUMN' });

    // Empty approved scope rejects any table access.
    expect(check('SELECT id FROM orders', { activeEntries: [], driftedEntries: [] })).toMatchObject({
      ok: false,
      code: 'SCOPE_VIOLATION',
    });

    // Wildcard inside comments or string literals is ignored safely.
    expect(
      check(`
        -- SELECT * FROM orders
        SELECT id, 'SELECT *' AS label, amount * 2 AS doubled
        FROM orders
      `),
    ).toEqual({ ok: true });

    // Output alias cannot be referenced in WHERE clause.
    expect(check('SELECT amount AS total FROM orders WHERE total > 0')).toMatchObject({
      ok: false,
      code: 'SCOPE_VIOLATION',
    });

    // Correlated subquery accessing approved outer column allowed; unapproved outer column rejected.
    expect(
      check(
        'SELECT c.id FROM customers c WHERE EXISTS (SELECT 1 FROM orders o WHERE o.customer_id = c.id)',
      ),
    ).toEqual({ ok: true });
    expect(
      check(
        'SELECT c.id FROM customers c WHERE EXISTS (SELECT 1 FROM orders o WHERE o.customer_id = c.secret_id)',
      ),
    ).toMatchObject({ ok: false, code: 'SCOPE_VIOLATION' });

    // Qualified column on wrong/missing table alias rejected.
    expect(check('SELECT x.id FROM orders o')).toMatchObject({
      ok: false,
      code: 'SCOPE_VIOLATION',
    });
  });

  it('extracts deduplicated base-table referencedColumns across JOINs, CTEs, and WHERE filters', () => {
    const res = validateSqlApprovedScopeWithRefs({
      dialect: 'postgresql',
      database: 'abi_demo',
      sql: `
        WITH filtered AS (
          SELECT o.customer_id AS cid, o.amount AS amt
          FROM orders o
          WHERE o.status = 'completed'
        )
        SELECT c.name, SUM(f.amt) AS total
        FROM filtered f
        INNER JOIN customers c ON c.id = f.cid
        GROUP BY c.name
      `,
      activeEntries: [
        entry('public', 'orders', 'customer_id', 'active', 'abi_demo'),
        entry('public', 'orders', 'amount', 'active', 'abi_demo'),
        entry('public', 'orders', 'status', 'active', 'abi_demo'),
        entry('public', 'customers', 'id', 'active', 'abi_demo'),
        entry('public', 'customers', 'name', 'active', 'abi_demo'),
      ],
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.referencedColumns).toEqual([
        { database: 'abi_demo', schema: 'public', table: 'customers', column: 'id' },
        { database: 'abi_demo', schema: 'public', table: 'customers', column: 'name' },
        { database: 'abi_demo', schema: 'public', table: 'orders', column: 'amount' },
        { database: 'abi_demo', schema: 'public', table: 'orders', column: 'customer_id' },
        { database: 'abi_demo', schema: 'public', table: 'orders', column: 'status' },
      ]);
    }
  });
});
