import { describe, expect, it } from 'vitest';
import { DialectExecutionError } from './dialect-error.js';
import { compileNamedParams, extractNamedParams } from './sql-param-compiler.js';

describe('sql-param-compiler', () => {
  it('extracts named params while ignoring literals, comments, identifiers, casts, and :=', () => {
    const sql = `
      SELECT id::int, ':notParam', $$:alsoNotParam$$, "col:name" -- :lineComment
      /* :blockComment */
      FROM orders
      WHERE status = :status AND total >= :min_total AND status <> :status
    `;
    expect(extractNamedParams('postgresql', sql)).toEqual(['status', 'min_total']);

    const mysqlSql = "SELECT id, ':nope', `col:name` # :hash\n, @userVar FROM orders WHERE id = :id";
    expect(extractNamedParams('mysql', mysqlSql)).toEqual(['id']);
  });

  it('compiles PG named params to positional $N reusing indices for repeated names', () => {
    const compiled = compileNamedParams(
      'postgresql',
      'SELECT id FROM orders WHERE status = :status AND amount >= :min AND fallback = :status AND id::int > 0',
      { status: 'paid', min: '100.50' },
    );
    expect(compiled.sql).toBe(
      'SELECT id FROM orders WHERE status = $1 AND amount >= $2 AND fallback = $1 AND id::int > 0',
    );
    expect(compiled.values).toEqual(['paid', '100.50']);
    expect(compiled.paramNames).toEqual(['status', 'min']);
  });

  it('compiles MySQL named params to ? repeating values in appearance order', () => {
    const compiled = compileNamedParams(
      'mysql',
      'SELECT id FROM orders WHERE status = :status AND amount >= :min AND fallback = :status',
      { status: 'paid', min: 42 },
    );
    expect(compiled.sql).toBe(
      'SELECT id FROM orders WHERE status = ? AND amount >= ? AND fallback = ?',
    );
    expect(compiled.values).toEqual(['paid', 42, 'paid']);
    expect(compiled.paramNames).toEqual(['status', 'min']);
  });

  it('supports scalar null, boolean, number, string, and array param values', () => {
    const pg = compileNamedParams(
      'postgresql',
      'SELECT id FROM orders WHERE note IS DISTINCT FROM :note AND active = :active AND id = ANY(:ids)',
      { note: null, active: true, ids: [1, 2, 3] },
    );
    expect(pg.sql).toBe(
      'SELECT id FROM orders WHERE note IS DISTINCT FROM $1 AND active = $2 AND id = ANY($3)',
    );
    expect(pg.values).toEqual([null, true, [1, 2, 3]]);
  });

  it('rejects undeclared parameters and invalid parameter names or values', () => {
    expect(() =>
      compileNamedParams('postgresql', 'SELECT id FROM orders WHERE status = :status', {}),
    ).toThrow(DialectExecutionError);

    expect(() =>
      compileNamedParams('mysql', 'SELECT id FROM orders WHERE status = :status'),
    ).toThrow(DialectExecutionError);

    expect(() =>
      compileNamedParams('postgresql', 'SELECT 1', { 'bad-name': 1 }),
    ).toThrow(DialectExecutionError);

    expect(() =>
      compileNamedParams('postgresql', 'SELECT :x', { x: Number.POSITIVE_INFINITY }),
    ).toThrow(DialectExecutionError);

    expect(() =>
      compileNamedParams('postgresql', 'SELECT :x', {
        x: { nested: 'obj' } as unknown as string,
      }),
    ).toThrow(DialectExecutionError);
  });

  it('compiles MSSQL named params to @p1..@pN reusing indices for repeated names', () => {
    const compiled = compileNamedParams(
      'mssql',
      "SELECT [col:name], ':literal' FROM [dbo].[orders] WHERE status = :status AND amount >= :min AND fallback = :status",
      { status: 'paid', min: '12345.6789' },
    );
    expect(compiled.sql).toBe(
      "SELECT [col:name], ':literal' FROM [dbo].[orders] WHERE status = @p1 AND amount >= @p2 AND fallback = @p1",
    );
    expect(compiled.values).toEqual(['paid', '12345.6789']);
    expect(compiled.paramNames).toEqual(['status', 'min']);
  });

  it('compiles DM8 named params to :1..:N in appearance order duplicating repeated values', () => {
    const compiled = compileNamedParams(
      'dmdb',
      'SELECT "col:name", \':literal\' FROM ORDERS WHERE status = :status AND amount >= :min AND fallback = :status',
      { status: 'paid', min: 99 },
    );
    expect(compiled.sql).toBe(
      'SELECT "col:name", \':literal\' FROM ORDERS WHERE status = :1 AND amount >= :2 AND fallback = :3',
    );
    expect(compiled.values).toEqual(['paid', 99, 'paid']);
    expect(compiled.paramNames).toEqual(['status', 'min']);
  });

  it('rejects array parameters for MSSQL and DM8 cleanly', () => {
    expect(() =>
      compileNamedParams('mssql', 'SELECT id FROM orders WHERE id = :ids', { ids: [1, 2] }),
    ).toThrow(/Array query parameters are not supported for dialect mssql/);
    expect(() =>
      compileNamedParams('dmdb', 'SELECT id FROM orders WHERE id = :ids', { ids: [1, 2] }),
    ).toThrow(/Array query parameters are not supported for dialect dmdb/);
  });

  it('ignores malformed unclosed trailing tokens cleanly and preserves quoted colons', () => {
    const compiled = compileNamedParams(
      'postgresql',
      "SELECT 'a:b' AS txt, id FROM orders WHERE created_at >= :since",
      { since: '2026-01-01' },
    );
    expect(compiled.sql).toBe(
      "SELECT 'a:b' AS txt, id FROM orders WHERE created_at >= $1",
    );
    expect(compiled.values).toEqual(['2026-01-01']);
  });
});
