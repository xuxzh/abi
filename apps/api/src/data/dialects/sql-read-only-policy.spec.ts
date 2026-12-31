import { describe, expect, it } from 'vitest';
import { DialectExecutionError } from './dialect-error.js';
import { assertReadOnlySql } from './sql-read-only-policy.js';

function expectReadOnlyRejected(
  dialect: 'postgresql' | 'mysql' | 'mssql' | 'dmdb',
  sql: string,
): void {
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

  it('allows legitimate MSSQL 3-part references and blocks EXEC, OPENROWSET, lock hints, and 4-part linked servers', () => {
    expect(() =>
      assertReadOnlySql(
        'mssql',
        "SELECT o.id, o.amount, 'srv.db.dbo.orders' AS literal_text FROM [biz_db].[dbo].[orders] o WHERE o.status = :status",
      ),
    ).not.toThrow();
    expect(() =>
      assertReadOnlySql('mssql', 'SELECT 1.25 AS price, a.b.c FROM biz_db.dbo.orders'),
    ).not.toThrow();
    expect(() =>
      assertReadOnlySql('mssql', 'SELECT TOP 10 id FROM dbo.[orders] /* a.b.c.d */'),
    ).not.toThrow();

    for (const sql of [
      "EXEC sp_executesql N'SELECT 1'",
      "EXECUTE xp_cmdshell 'whoami'",
      "SELECT * FROM OPENROWSET('SQLNCLI', 'Server=x;', 'SELECT 1')",
      "SELECT * FROM OPENDATASOURCE('SQLNCLI', 'Data Source=x').db.dbo.t",
      "SELECT * FROM OPENQUERY(linked_srv, 'SELECT 1')",
      "SELECT * FROM orders WITH (TABLOCK)",
      "SELECT * FROM orders WITH (TABLOCKX)",
      "SELECT * FROM orders WITH (HOLDLOCK)",
      "SELECT * FROM orders WITH (UPDLOCK)",
      "SELECT * FROM orders WITH (XLOCK)",
      "SELECT * FROM orders WITH (READCOMMITTEDLOCK)",
      'SELECT * FROM orders WITH (ROWLOCK)',
      'SELECT * FROM orders WITH (PAGLOCK)',
      'SELECT * FROM orders WITH (NOLOCK)',
      'SELECT * FROM [orders] WITH (/*bypass*/UPDLOCK)',
      'SELECT id FROM linked_srv.other_db.dbo.orders',
      'SELECT id FROM [linked_srv].[other_db].[dbo].[orders]',
      'SELECT id FROM "linked_srv"."other_db"."dbo"."orders"',
      'SELECT id FROM linked_srv..dbo.orders',
      'SELECT id FROM linked_srv.other_db..orders',
      "SELECT id FROM orders; DROP TABLE orders",
      'SELECT id INTO #tmp FROM orders',
      'SELECT * FROM /* unclosed',
      "BULK INSERT orders FROM '/tmp/x'",
      "SELECT xp_cmdshell('id')",
      "SELECT sp_oacreate('WScript.Shell', 1)",
    ]) {
      expectReadOnlyRejected('mssql', sql);
    }
  });

  it('allows legitimate DM8 SELECT queries and blocks DBMS_*, UTL_*, SF_*, SP_*, BAK_*, and write/admin statements', () => {
    expect(() =>
      assertReadOnlySql(
        'dmdb',
        "SELECT o.ID, 'DBMS_SQL.OPEN_CURSOR' AS note FROM \"BIZ\".\"ORDERS\" o WHERE o.STATUS = :status",
      ),
    ).not.toThrow();
    expect(() =>
      assertReadOnlySql(
        'dmdb',
        'WITH cte AS (SELECT ID FROM ORDERS) SELECT ID FROM cte',
      ),
    ).not.toThrow();

    for (const sql of [
      'SELECT DBMS_SQL.OPEN_CURSOR() FROM DUAL',
      'SELECT DBMS_LOB.GETLENGTH(c) FROM docs',
      'SELECT DBMS_METADATA.GET_DDL(\'TABLE\', \'T\') FROM DUAL',
      'SELECT "dbms_sql".open_cursor() FROM DUAL',
      'SELECT UTL_FILE.FOPEN(\'/tmp\', \'a\', \'w\') FROM DUAL',
      'SELECT UTL_HTTP.REQUEST(\'http://169.254.169.254\') FROM DUAL',
      'SELECT "utl_file".fopen(\'/tmp\', \'a\', \'w\') FROM DUAL',
      'SELECT SF_GET_CASE_SENSITIVE_FLAG() FROM DUAL',
      'SELECT SP_CREATE_USER(\'x\') FROM DUAL',
      'SELECT BAK_BACKUP_FULL() FROM DUAL',
      'EXPLAIN SELECT 1 FROM DUAL',
      'BACKUP DATABASE FULL TO \'x\'',
      'RESTORE DATABASE FROM \'x\'',
      'AUDIT TABLE ORDERS',
      'SELECT 1 FROM DUAL; DELETE FROM ORDERS',
      'SELECT ID INTO NEW_ORDERS FROM ORDERS',
    ]) {
      expectReadOnlyRejected('dmdb', sql);
    }
  });
});
