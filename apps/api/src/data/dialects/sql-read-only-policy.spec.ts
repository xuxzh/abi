import { describe, expect, it } from 'vitest';
import { DialectExecutionError } from './dialect-error.js';
import { assertReadOnlySql } from './sql-read-only-policy.js';

function expectReadOnlyRejected(dialect: 'postgresql' | 'mysql', sql: string): void {
  let caught: unknown;
  try {
    assertReadOnlySql(dialect, sql);
  } catch (error) {
    caught = error;
  }
  expect(caught, `expected ${dialect} to reject: ${sql}`).toBeInstanceOf(DialectExecutionError);
  expect((caught as DialectExecutionError).code).toBe('READ_ONLY_VIOLATION');
}

describe('sql-read-only-policy', () => {
  it('allows legitimate single-statement SELECT and WITH queries', () => {
    expect(() =>
      assertReadOnlySql('postgresql', 'SELECT id, amount FROM orders;'),
    ).not.toThrow();
    expect(() =>
      assertReadOnlySql(
        'postgresql',
        "/* leading comment */\nWITH cte AS (SELECT id, REPLACE(note, 'DELETE', '') AS clean FROM orders WHERE status = 'UPDATE;DROP') SELECT id, clean, comment, start, release FROM cte",
      ),
    ).not.toThrow();
    expect(() =>
      assertReadOnlySql(
        'mysql',
        "SELECT `id`, `comment`, `start`, `release`, REPLACE(`name`, 'a', 'b') FROM `orders` WHERE `note` = 'INSERT;INTO OUTFILE' # trailing",
      ),
    ).not.toThrow();
    expect(() =>
      assertReadOnlySql('postgresql', 'SELECT "delete" FROM "orders"'),
    ).not.toThrow();
    expect(() =>
      assertReadOnlySql('mysql', 'SELECT 1--2 AS calc FROM orders'),
    ).not.toThrow();
  });

  it('rejects empty, comment-only, and unclosed SQL', () => {
    expectReadOnlyRejected('postgresql', '');
    expectReadOnlyRejected('postgresql', '  -- only comment\n/* block */  ');
    expectReadOnlyRejected('postgresql', "SELECT 'unclosed");
    expectReadOnlyRejected('postgresql', 'SELECT /* unclosed');
    expectReadOnlyRejected('postgresql', 'SELECT $tag$unclosed');
    expectReadOnlyRejected('mysql', 'SELECT `unclosed');
  });

  it('rejects non-SELECT/WITH heads and stacked semicolons', () => {
    for (const sql of [
      'INSERT INTO orders VALUES (1)',
      'UPDATE orders SET status = 1',
      'DELETE FROM orders',
      'MERGE INTO orders USING s ON true WHEN MATCHED THEN DELETE',
      'CREATE TABLE evil (id int)',
      'ALTER TABLE orders ADD COLUMN x int',
      'DROP TABLE orders',
      'TRUNCATE TABLE orders',
      'GRANT ALL ON orders TO public',
      'REVOKE ALL ON orders FROM public',
      'SET work_mem = 1',
      'RESET ALL',
      'BEGIN',
      'COMMIT',
      'ROLLBACK',
      'CALL my_proc()',
      'DO $$ BEGIN END $$',
      'EXPLAIN SELECT 1',
      'SHOW TABLES',
      'USE other_db',
      'COPY orders TO PROGRAM \'id\'',
      'SELECT 1; SELECT 2',
      'SELECT 1; DROP TABLE orders',
      'SELECT 1;;',
    ]) {
      expectReadOnlyRejected('postgresql', sql);
    }

    expectReadOnlyRejected('mysql', 'SELECT 1; DELETE FROM orders');
    expectReadOnlyRejected('mysql', 'REPLACE INTO orders VALUES (1)');
    expectReadOnlyRejected('mysql', 'HANDLER orders OPEN');
    expectReadOnlyRejected('mysql', "LOAD DATA INFILE '/etc/passwd' INTO TABLE t");
    expectReadOnlyRejected('mysql', 'SELECT /*!50000 1 */ FROM orders');
  });

  it('rejects write CTEs, SELECT INTO, locking clauses, and comment-split bypasses', () => {
    expectReadOnlyRejected(
      'postgresql',
      'WITH d AS (DELETE FROM orders RETURNING id) SELECT id FROM d',
    );
    expectReadOnlyRejected('postgresql', 'SELECT id INTO temp_orders FROM orders');
    expectReadOnlyRejected('postgresql', 'SELECT id FROM orders FOR UPDATE');
    expectReadOnlyRejected('postgresql', 'SELECT id FROM orders FOR NO KEY UPDATE');
    expectReadOnlyRejected('postgresql', 'SELECT id FROM orders FOR SHARE');
    expectReadOnlyRejected('postgresql', 'SELECT id FROM orders FOR/*bypass*/UPDATE');
    expectReadOnlyRejected('postgresql', 'SELECT id FROM orders FOR/*x*/KEY/*y*/SHARE');

    expectReadOnlyRejected('mysql', "SELECT id INTO OUTFILE '/tmp/x' FROM orders");
    expectReadOnlyRejected('mysql', "SELECT id INTO DUMPFILE '/tmp/x' FROM orders");
    expectReadOnlyRejected('mysql', "SELECT id INTO/*x*/OUTFILE '/tmp/x' FROM orders");
    expectReadOnlyRejected('mysql', 'SELECT id FROM orders FOR UPDATE');
    expectReadOnlyRejected('mysql', 'SELECT id FROM orders LOCK IN SHARE MODE');
    expectReadOnlyRejected('mysql', 'SELECT id INTO @var FROM orders');
  });

  it('rejects dangerous PG and MySQL system functions including quoted and comment-split forms', () => {
    for (const sql of [
      "SELECT pg_read_file('/etc/passwd')",
      "SELECT pg_catalog.pg_read_file('/etc/passwd')",
      "SELECT \"pg_read_file\"('/etc/passwd')",
      "SELECT pg_read_file/*comment*/('/etc/passwd')",
      'SELECT pg_sleep(10)',
      'SELECT pg_sleep_for(\'5 seconds\')',
      "SELECT dblink('host=evil', 'SELECT 1')",
      "SELECT lo_import('/etc/passwd')",
      "SELECT set_config('statement_timeout', '0', false)",
      'SELECT pg_terminate_backend(123)',
      "SELECT nextval('orders_id_seq')",
    ]) {
      expectReadOnlyRejected('postgresql', sql);
    }

    for (const sql of [
      "SELECT LOAD_FILE('/etc/passwd')",
      "SELECT `load_file`('/etc/passwd')",
      "SELECT load_file/*comment*/('/etc/passwd')",
      'SELECT SLEEP(10)',
      'SELECT BENCHMARK(10000000, SHA1(1))',
      "SELECT GET_LOCK('abc', 10)",
      "SELECT SYS_EXEC('id')",
    ]) {
      expectReadOnlyRejected('mysql', sql);
    }
  });
});
