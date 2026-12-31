import type { DataSourceDialect } from '@abi/shared';
import { DialectExecutionError } from './dialect-error.js';
import { scanSqlNoise } from './sql-lexer.js';

const COMMON_FORBIDDEN_KEYWORDS: readonly string[] = [
  'INSERT',
  'UPDATE',
  'DELETE',
  'MERGE',
  'UPSERT',
  'DROP',
  'ALTER',
  'TRUNCATE',
  'CREATE',
  'RENAME',
  'GRANT',
  'REVOKE',
  'COPY',
  'VACUUM',
  'REINDEX',
  'CALL',
  'DO',
  'EXEC',
  'EXECUTE',
  'PREPARE',
  'DEALLOCATE',
  'LOCK',
  'UNLOCK',
  'SET',
  'RESET',
  'BEGIN',
  'COMMIT',
  'ROLLBACK',
  'SAVEPOINT',
  'LISTEN',
  'NOTIFY',
  'UNLISTEN',
  'DISCARD',
  'CLUSTER',
  'CHECKPOINT',
  'HANDLER',
  'LOAD',
  'INTO',
  'OUTFILE',
  'DUMPFILE',
];

const COMMON_FORBIDDEN_PATTERNS: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  { label: 'START TRANSACTION', pattern: /\bSTART\s+TRANSACTION\b/i },
  { label: 'RELEASE SAVEPOINT', pattern: /\bRELEASE\s+SAVEPOINT\b/i },
  { label: 'FOR UPDATE', pattern: /\bFOR\s+(?:NO\s+KEY\s+)?UPDATE\b/i },
  { label: 'FOR SHARE', pattern: /\bFOR\s+(?:KEY\s+)?SHARE\b/i },
  { label: 'LOCK IN SHARE MODE', pattern: /\bLOCK\s+IN\s+SHARE\s+MODE\b/i },
  { label: 'INTO OUTFILE/DUMPFILE', pattern: /\bINTO\s+(?:OUTFILE|DUMPFILE)\b/i },
];

const DIALECT_FORBIDDEN_KEYWORDS: Readonly<Record<DataSourceDialect, readonly string[]>> = {
  postgresql: [],
  mysql: [],
  mssql: [
    'OPENROWSET',
    'OPENDATASOURCE',
    'OPENQUERY',
    'BULK',
    'TABLOCK',
    'TABLOCKX',
    'HOLDLOCK',
    'UPDLOCK',
    'XLOCK',
    'READCOMMITTEDLOCK',
    'ROWLOCK',
    'PAGLOCK',
    'NOLOCK',
    'XP_CMDSHELL',
    'SP_OACREATE',
    'SP_EXECUTESQL',
    'SP_CONFIGURE',
  ],
  dmdb: [
    'EXPLAIN',
    'ANALYZE',
    'AUDIT',
    'NOAUDIT',
    'MONITOR',
    'BACKUP',
    'RESTORE',
    'RECOVER',
    'DUMP',
    'IMPORT',
    'EXPORT',
  ],
};

const DMDB_FORBIDDEN_PREFIXES: readonly string[] = [
  'DBMS_',
  'UTL_',
  'SF_',
  'SP_',
  'BAK_',
];

const DIALECT_DANGEROUS_FUNCTIONS: Readonly<Record<DataSourceDialect, readonly string[]>> = {
  postgresql: [
    'pg_read_file',
    'pg_read_binary_file',
    'pg_ls_dir',
    'pg_ls_logdir',
    'pg_ls_waldir',
    'pg_ls_tmpdir',
    'pg_stat_file',
    'pg_sleep',
    'pg_sleep_for',
    'pg_sleep_until',
    'pg_terminate_backend',
    'pg_cancel_backend',
    'pg_reload_conf',
    'pg_rotate_logfile',
    'pg_advisory_lock',
    'pg_try_advisory_lock',
    'pg_advisory_xact_lock',
    'pg_try_advisory_xact_lock',
    'pg_export_snapshot',
    'pg_switch_wal',
    'pg_create_restore_point',
    'dblink',
    'dblink_exec',
    'dblink_connect',
    'dblink_connect_u',
    'dblink_open',
    'dblink_fetch',
    'dblink_send_query',
    'lo_import',
    'lo_export',
    'lo_unlink',
    'lo_create',
    'lo_open',
    'lo_put',
    'lo_write',
    'set_config',
    'query_to_xml',
    'table_to_xml',
    'schema_to_xml',
    'database_to_xml',
    'nextval',
    'setval',
  ],
  mysql: [
    'load_file',
    'sleep',
    'benchmark',
    'get_lock',
    'release_lock',
    'release_all_locks',
    'is_free_lock',
    'is_used_lock',
    'sys_exec',
    'sys_eval',
    'master_pos_wait',
    'source_pos_wait',
    'wait_for_executed_gtid_set',
    'wait_until_sql_thread_after_gtids',
  ],
  mssql: [
    'xp_cmdshell',
    'sp_oacreate',
    'sp_executesql',
    'openrowset',
    'opendatasource',
    'openquery',
  ],
  dmdb: [
    'utl_file',
    'dbms_sql',
    'dbms_lock',
    'dbms_scheduler',
  ],
};

function readOnlyError(dialect: DataSourceDialect, message: string): DialectExecutionError {
  return new DialectExecutionError('READ_ONLY_VIOLATION', message, dialect, 'staticSafety');
}

function unquoteForFunctionScan(cleanedWithQuotes: string): string {
  return cleanedWithQuotes.replace(/"([A-Za-z_][A-Za-z0-9_]*)"|`([A-Za-z_][A-Za-z0-9_]*)`|\[([A-Za-z_][A-Za-z0-9_]*)\]/g, (_, a, b, c) => a ?? b ?? c);
}

/**
 * Strips a single optional trailing semicolon (and trailing whitespace/comments).
 * Throws if more than one statement or trailing extra semicolon is detected.
 */
export function stripSingleTrailingSemicolon(
  dialect: DataSourceDialect,
  sql: string,
): string {
  const scan = scanSqlNoise(dialect, sql);
  const cleaned = scan.cleaned;
  const semiPositions: number[] = [];
  for (let i = 0; i < cleaned.length; i += 1) {
    if (cleaned[i] === ';') {
      semiPositions.push(i);
    }
  }
  if (semiPositions.length === 0) {
    return sql.trimEnd();
  }
  if (semiPositions.length > 1) {
    throw readOnlyError(dialect, 'SQL must contain a single statement without stacked semicolons');
  }
  const semiPos = semiPositions[0]!;
  if (cleaned.slice(semiPos + 1).trim().length > 0) {
    throw readOnlyError(dialect, 'SQL must contain a single statement without trailing statements');
  }
  return (sql.slice(0, semiPos) + sql.slice(semiPos + 1)).trimEnd();
}

const MSSQL_IDENT_SEGMENT = '(?:\\[(?:[^\\]]|\\]\\])+\\]|"(?:[^"]|"")+"|[A-Za-z_#@][A-Za-z0-9_$#@]*)';
const MSSQL_FOUR_PART_REF_PATTERN = new RegExp(
  `(?<![A-Za-z0-9_$#@.])` +
    `${MSSQL_IDENT_SEGMENT}\\s*\\.\\s*` +
    `(?:${MSSQL_IDENT_SEGMENT})?\\s*\\.\\s*` +
    `(?:${MSSQL_IDENT_SEGMENT})?\\s*\\.\\s*` +
    `${MSSQL_IDENT_SEGMENT}`,
);

/**
 * Detects SQL Server 4-part linked-server references (`server.db.schema.object`,
 * including bracketed/double-quoted segments and omitted db/schema slots like `server..schema.object`).
 * Comments and string literals are masked before scanning.
 */
export function hasMssqlLinkedServerReference(sql: string): boolean {
  const { cleaned } = scanSqlNoise('mssql', sql, { preserveQuotedIdentifiers: true });
  return MSSQL_FOUR_PART_REF_PATTERN.test(cleaned);
}

/**
 * Dialect-aware static lexical safety gate for Controlled Queries.
 * Rejects empty/unclosed/executable-comment SQL, multi-statement stacking,
 * non-SELECT/WITH statements, DML/DDL/tx/lock clauses, and dangerous functions.
 */
export function assertReadOnlySql(dialect: DataSourceDialect, sql: string): void {
  const scan = scanSqlNoise(dialect, sql);
  if (scan.hasExecutableComment) {
    throw readOnlyError(dialect, 'Executable conditional comments are not allowed');
  }
  if (scan.unclosed !== null) {
    throw readOnlyError(dialect, `SQL contains an unclosed ${scan.unclosed.replace('_', ' ')}`);
  }

  const trimmed = scan.cleaned.trim();
  if (trimmed.length === 0) {
    throw readOnlyError(dialect, 'SQL query is empty');
  }

  // Enforce single statement: at most one trailing semicolon is permitted.
  stripSingleTrailingSemicolon(dialect, sql);

  const headMatch = trimmed.match(/^([A-Za-z_]+)/);
  const headKeyword = headMatch?.[1]?.toUpperCase() ?? '';
  if (headKeyword !== 'SELECT' && headKeyword !== 'WITH') {
    throw readOnlyError(dialect, 'SQL must start with SELECT or WITH');
  }

  for (const kw of COMMON_FORBIDDEN_KEYWORDS) {
    const pattern = new RegExp(`\\b${kw}\\b`, 'i');
    if (pattern.test(trimmed)) {
      throw readOnlyError(dialect, `SQL contains forbidden keyword: ${kw}`);
    }
  }

  for (const kw of DIALECT_FORBIDDEN_KEYWORDS[dialect]) {
    const pattern = new RegExp(`\\b${kw}\\b`, 'i');
    if (pattern.test(trimmed)) {
      throw readOnlyError(dialect, `SQL contains forbidden keyword: ${kw}`);
    }
  }

  for (const rule of COMMON_FORBIDDEN_PATTERNS) {
    if (rule.pattern.test(trimmed)) {
      throw readOnlyError(dialect, `SQL contains forbidden clause: ${rule.label}`);
    }
  }

  if (dialect === 'mssql' && hasMssqlLinkedServerReference(sql)) {
    throw readOnlyError(
      dialect,
      'Four-part linked server references are not allowed in SQL Server queries',
    );
  }

  // Scan dangerous functions with quoted identifiers unquoted so
  // `"pg_read_file"(...)`, `` `load_file`(...) ``, and `"dbms_sql".open_cursor()`
  // cannot bypass the check.
  const scanWithQuotes = scanSqlNoise(dialect, sql, { preserveQuotedIdentifiers: true });
  const unquoted = unquoteForFunctionScan(scanWithQuotes.cleaned);

  if (dialect === 'dmdb') {
    for (const prefix of DMDB_FORBIDDEN_PREFIXES) {
      const prefixPattern = new RegExp(`\\b${prefix}[A-Za-z0-9_]*`, 'i');
      const unquotedMatch = trimmed.match(prefixPattern);
      if (unquotedMatch) {
        throw readOnlyError(
          dialect,
          `SQL contains forbidden DM8 system symbol: ${unquotedMatch[0].toUpperCase()}`,
        );
      }
      const quotedCallPattern = new RegExp(`\\b${prefix}[A-Za-z0-9_]*\\s*[.(]`, 'i');
      const quotedMatch = unquoted.match(quotedCallPattern);
      if (quotedMatch) {
        throw readOnlyError(
          dialect,
          `SQL calls forbidden DM8 system symbol: ${quotedMatch[0].replace(/\s*[.(]$/, '').toUpperCase()}`,
        );
      }
    }
  }

  for (const fn of DIALECT_DANGEROUS_FUNCTIONS[dialect]) {
    const fnPattern = new RegExp(`\\b${fn}\\s*\\(`, 'i');
    if (fnPattern.test(unquoted)) {
      throw readOnlyError(dialect, `SQL calls forbidden function: ${fn}`);
    }
  }
}
