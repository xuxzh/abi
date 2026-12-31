import { describe, expect, it } from 'vitest';
import { scanSqlNoise, stripSqlNoise } from './sql-lexer.js';

describe('sql-lexer', () => {
  it('strips line and block comments while preserving length and line breaks', () => {
    const sql = "SELECT 1 -- drop table x\n/* multi\nline */ FROM orders";
    const cleaned = stripSqlNoise('postgresql', sql);
    expect(cleaned.length).toBe(sql.length);
    expect(cleaned).not.toContain('drop');
    expect(cleaned).not.toContain('multi');
    expect(cleaned).toContain('SELECT 1');
    expect(cleaned).toContain('FROM orders');
    expect(cleaned.split('\n').length).toBe(sql.split('\n').length);
  });

  it('masks single-quoted literals including doubled quotes and PG escape strings', () => {
    const pgSql = "SELECT 'it''s; DROP TABLE users', E'foo\\'; DELETE FROM t' FROM t";
    const cleaned = stripSqlNoise('postgresql', pgSql);
    expect(cleaned).not.toContain('DROP');
    expect(cleaned).not.toContain('DELETE');
    expect(cleaned).not.toContain(';');
    expect(cleaned).toContain('SELECT');
    expect(cleaned).toContain('FROM t');
  });

  it('supports PG nested block comments and dollar-quoted string literals', () => {
    const nested = 'SELECT /* outer /* inner */ still comment DELETE */ 1';
    expect(stripSqlNoise('postgresql', nested)).not.toContain('DELETE');

    const dollar = 'SELECT $$a; DROP TABLE x;$$, $tag$b; TRUNCATE y;$tag$ FROM t';
    const cleaned = stripSqlNoise('postgresql', dollar);
    expect(cleaned).not.toContain('DROP');
    expect(cleaned).not.toContain('TRUNCATE');
    expect(cleaned).not.toContain(';');
  });

  it('handles MySQL # comments, whitespace-required -- comments, and backslash escapes', () => {
    const mysqlSql = "SELECT 1--2 # DELETE FROM x\n, 'a\\'; DROP TABLE y' FROM t";
    const cleaned = stripSqlNoise('mysql', mysqlSql);
    expect(cleaned).toContain('1--2');
    expect(cleaned).not.toContain('DELETE');
    expect(cleaned).not.toContain('DROP');
    expect(cleaned).not.toContain(';');
  });

  it('records MySQL conditional executable comments and unclosed constructs', () => {
    const conditional = scanSqlNoise('mysql', 'SELECT /*!50000 1 */ FROM t');
    expect(conditional.hasExecutableComment).toBe(true);

    const mariaConditional = scanSqlNoise('mysql', 'SELECT /*M!100201 1 */ FROM t');
    expect(mariaConditional.hasExecutableComment).toBe(true);

    expect(scanSqlNoise('postgresql', "SELECT 'unterminated").unclosed).toBe('single_quoted');
    expect(scanSqlNoise('postgresql', 'SELECT /* unterminated').unclosed).toBe('block_comment');
    expect(scanSqlNoise('postgresql', 'SELECT $tag$unterminated').unclosed).toBe('dollar_quoted');
    expect(scanSqlNoise('postgresql', 'SELECT "unterminated').unclosed).toBe('quoted_identifier');
    expect(scanSqlNoise('mysql', 'SELECT `unterminated').unclosed).toBe('quoted_identifier');
  });

  it('masks quoted identifiers by default and preserves them when requested', () => {
    const pgSql = 'SELECT "delete" FROM "orders"';
    expect(stripSqlNoise('postgresql', pgSql)).not.toContain('delete');
    expect(stripSqlNoise('postgresql', pgSql, { preserveQuotedIdentifiers: true })).toContain(
      '"delete"',
    );

    const mysqlSql = 'SELECT `insert` FROM `orders`';
    expect(stripSqlNoise('mysql', mysqlSql)).not.toContain('insert');
    expect(stripSqlNoise('mysql', mysqlSql, { preserveQuotedIdentifiers: true })).toContain(
      '`insert`',
    );
  });
});
