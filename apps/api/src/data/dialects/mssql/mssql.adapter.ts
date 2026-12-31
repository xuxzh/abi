import {
  CONNECTION_LIMITS,
  DEFAULT_DIALECT_PORTS,
  mapDialectNativeType,
  type ControlledQueryCellValue,
  type ControlledQueryColumn,
  type DialectCapabilities,
  type DialectErrorCode,
} from '@abi/shared';
import { Injectable } from '@nestjs/common';
import mssql, { type ConnectionPool, type Request, type config as MssqlConfig } from 'mssql';
import { normalizePoolMax } from '../../pool-manager/external-pool-manager.service.js';
import type {
  DialectAdapter,
  DialectConnectionConfig,
  DialectIntrospectResult,
  DialectQueryInput,
  DialectQueryResult,
  DialectTestResult,
} from '../dialect-adapter.js';
import {
  DialectExecutionError,
  extractVendorCode,
  normalizeQueryCellValue,
  redactDialectErrorMessage,
} from '../dialect-error.js';
import { compileNamedParams } from '../sql-param-compiler.js';
import {
  assertReadOnlySql,
  stripSingleTrailingSemicolon,
} from '../sql-read-only-policy.js';
import { introspectMssqlSchema } from './mssql.introspector.js';

const MSSQL_SUPPORTED_VERSIONS = ['2016', '2019', '2022', '2025'] as const;
const MSSQL_USE_UTC = true;

export interface MssqlManagedPool {
  readonly pool: ConnectionPool;
  readonly config: MssqlConfig;
  readonly database: string;
}

export function buildMssqlConfig(
  config: DialectConnectionConfig,
  poolMaxOverride?: number,
): MssqlConfig {
  const database = config.database.trim();
  if (!database) {
    throw new DialectExecutionError(
      'DATABASE_NOT_FOUND',
      'SQL Server data source requires a non-empty database name',
      'mssql',
      'connect',
    );
  }
  const encrypt = Boolean(config.tlsEnabled);
  return {
    server: config.host,
    port: config.port,
    database,
    user: config.username,
    ...(config.password !== null && config.password !== undefined
      ? { password: config.password }
      : {}),
    options: {
      encrypt,
      trustServerCertificate: encrypt ? Boolean(config.tlsAllowSelfSigned) : false,
      useUTC: MSSQL_USE_UTC,
      // Sets TDS ApplicationIntent=ReadOnly for read-only secondary routing and intent.
      readOnlyIntent: true,
      enableArithAbort: true,
    },
    connectionTimeout: config.connectTimeoutMs,
    requestTimeout: CONNECTION_LIMITS.defaultTimeoutMs,
    pool: {
      max: poolMaxOverride ?? normalizePoolMax(config.poolMax),
      min: 0,
      idleTimeoutMillis: 30_000,
    },
  };
}

function clampMaxRows(value: number): number {
  if (!Number.isFinite(value)) return CONNECTION_LIMITS.defaultMaxRows;
  return Math.min(
    CONNECTION_LIMITS.maxMaxRows,
    Math.max(CONNECTION_LIMITS.minMaxRows, Math.floor(value)),
  );
}

function clampTimeoutMs(value: number): number {
  if (!Number.isFinite(value)) return CONNECTION_LIMITS.defaultTimeoutMs;
  return Math.min(
    CONNECTION_LIMITS.maxTimeoutMs,
    Math.max(CONNECTION_LIMITS.minTimeoutMs, Math.floor(value)),
  );
}

function collectErrorNumbers(cause: unknown): number[] {
  const numbers: number[] = [];
  const pending: unknown[] = [cause];
  const visited = new Set<object>();
  while (pending.length > 0) {
    const candidate = pending.pop();
    if (typeof candidate !== 'object' || candidate === null || visited.has(candidate)) {
      continue;
    }
    visited.add(candidate);
    const num = (candidate as { number?: unknown }).number;
    if (typeof num === 'number' && Number.isFinite(num)) {
      numbers.push(num);
    }
    for (const key of ['originalError', 'precedingErrors', 'errors'] as const) {
      const nested = (candidate as Record<string, unknown>)[key];
      if (Array.isArray(nested)) {
        pending.push(...nested);
      } else if (nested !== undefined) {
        pending.push(nested);
      }
    }
  }
  return numbers;
}

function mapMssqlError(cause: unknown, operation: string): DialectExecutionError {
  if (cause instanceof DialectExecutionError) {
    return cause;
  }
  const message = redactDialectErrorMessage(cause);
  const errCode =
    typeof cause === 'object' && cause !== null && 'code' in cause
      ? String((cause as { code?: unknown }).code ?? '')
      : '';
  const errNumbers = collectErrorNumbers(cause);

  let code: DialectErrorCode = 'QUERY_FAILED';
  if (errCode === 'ECANCEL' || /\bcancel(?:ed|led)\b/i.test(message)) {
    code = 'QUERY_CANCELLED';
  } else if (errCode === 'ETIMEDOUT' || /timeout/i.test(message)) {
    code = 'TIMEOUT';
  } else if (errNumbers.includes(4060)) {
    code = 'DATABASE_NOT_FOUND';
  } else if (
    errCode === 'ELOGIN' ||
    errNumbers.includes(18456) ||
    errNumbers.includes(18452) ||
    errNumbers.includes(18453)
  ) {
    code = 'AUTH_FAILED';
  } else if (errNumbers.includes(229) || errNumbers.includes(297) || /permission was denied/i.test(message)) {
    code = 'PERMISSION_DENIED';
  } else if (errNumbers.includes(3906) || /read[- ]?only/i.test(message)) {
    code = 'READ_ONLY_VIOLATION';
  } else if (/ssl|tls|certificate|self[- ]signed/i.test(message)) {
    code = 'TLS_FAILED';
  } else if (
    operation === 'connect' ||
    errCode === 'ESOCKET' ||
    errCode === 'ECONNREFUSED' ||
    errCode === 'ENOTFOUND' ||
    errCode === 'EHOSTUNREACH'
  ) {
    code = 'CONNECTION_FAILED';
  }

  return new DialectExecutionError(code, message, 'mssql', operation, {
    cause,
    vendorCode: extractVendorCode(cause),
  });
}

function createRequestWithTimeout(pool: ConnectionPool, timeoutMs: number): Request {
  // mssql runtime supports pool.request({ requestTimeout }), omitted in @types/mssql@12.3.
  return (
    pool as unknown as {
      request(conf: { requestTimeout: number }): Request;
    }
  ).request({ requestTimeout: timeoutMs });
}

function mssqlColumnType(type: unknown): string {
  const candidates: unknown[] = [];
  if (typeof type === 'function') {
    candidates.push(type);
    try {
      candidates.push(type());
    } catch {
      // Ignore metadata factory errors and fall back.
    }
  } else {
    candidates.push(type);
  }
  for (const candidate of candidates) {
    if (candidate === null || (typeof candidate !== 'object' && typeof candidate !== 'function')) {
      continue;
    }
    const record = candidate as { declaration?: unknown; name?: unknown };
    if (typeof record.declaration === 'string' && record.declaration.trim()) {
      return record.declaration.trim();
    }
    if (typeof candidate !== 'function' && typeof record.name === 'string' && record.name.trim()) {
      return record.name.trim();
    }
  }
  return '';
}

function normalizeMssqlCellValue(
  value: unknown,
  nativeType: string,
): ControlledQueryCellValue {
  if (value === null || value === undefined) {
    return null;
  }
  if (/^(?:decimal|numeric|money|smallmoney|bigint)$/i.test(nativeType)) {
    return String(value);
  }
  if (value instanceof Date) {
    if (/^date$/i.test(nativeType)) {
      return Number.isNaN(value.getTime()) ? String(value) : value.toISOString().slice(0, 10);
    }
    return Number.isNaN(value.getTime()) ? String(value) : value.toISOString();
  }
  if (/^bit$/i.test(nativeType) && (typeof value === 'number' || typeof value === 'boolean')) {
    return Boolean(value);
  }
  return normalizeQueryCellValue(value);
}

/**
 * Wraps SQL in `SET ROWCOUNT (maxRows + 1)` with `TRY/CATCH` reset to `0`.
 * Trailing semicolon after `sql` is safe inside `BEGIN TRY ... END TRY` and
 * ensures statements starting with `WITH` remain valid after `SET ROWCOUNT`.
 */
export function wrapMssqlRowCap(sql: string, maxRowsPlusOne: number): string {
  return [
    'BEGIN TRY',
    `  SET ROWCOUNT ${maxRowsPlusOne};`,
    `  ${sql};`,
    '  SET ROWCOUNT 0;',
    'END TRY',
    'BEGIN CATCH',
    '  SET ROWCOUNT 0;',
    '  THROW;',
    'END CATCH',
  ].join('\n');
}

function asManagedPool(pool: unknown): MssqlManagedPool {
  if (
    typeof pool !== 'object' ||
    pool === null ||
    !('pool' in pool) ||
    !('database' in pool)
  ) {
    throw new DialectExecutionError(
      'CONNECTION_FAILED',
      'Invalid SQL Server managed pool handle',
      'mssql',
      'pool',
    );
  }
  return pool as MssqlManagedPool;
}

@Injectable()
export class MssqlAdapter implements DialectAdapter {
  readonly dialect = 'mssql' as const;

  getCapabilities(): DialectCapabilities {
    return {
      dialect: 'mssql',
      available: true,
      driverPackage: 'mssql',
      supportedVersions: [...MSSQL_SUPPORTED_VERSIONS],
      defaultPort: DEFAULT_DIALECT_PORTS.mssql,
      defaultSchema: 'dbo',
      supports: {
        connect: true,
        schemaIntrospection: true,
        controlledQuery: true,
        namedParameters: true,
        transactionReadOnly: false,
        serverSideCancel: true,
        exactDecimals: true,
      },
    };
  }

  async createPool(config: DialectConnectionConfig): Promise<MssqlManagedPool> {
    const mssqlConfig = buildMssqlConfig(config);
    const pool = new mssql.ConnectionPool(mssqlConfig);
    // Prevent late Tedious socket errors after request cleanup from becoming unhandled rejections.
    pool.on('error', () => undefined);
    try {
      await pool.connect();
      return {
        pool,
        config: mssqlConfig,
        database: config.database.trim(),
      };
    } catch (cause) {
      await pool.close().catch(() => undefined);
      throw mapMssqlError(cause, 'connect');
    }
  }

  async closePool(pool: unknown): Promise<void> {
    const managed = asManagedPool(pool);
    await managed.pool.close().catch(() => undefined);
  }

  async testConnection(
    config: DialectConnectionConfig,
    signal?: AbortSignal,
  ): Promise<DialectTestResult> {
    const startedAt = Date.now();
    if (signal?.aborted) {
      return {
        ok: false,
        durationMs: 0,
        serverVersion: null,
        errorCode: 'QUERY_CANCELLED',
        errorMessage: 'Connection test cancelled',
      };
    }

    let pool: ConnectionPool | undefined;
    let activeRequest: Request | undefined;
    const onAbort = () => {
      if (activeRequest) {
        activeRequest.cancel();
      }
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    try {
      const mssqlConfig = buildMssqlConfig(config, 1);
      pool = new mssql.ConnectionPool(mssqlConfig);
      pool.on('error', () => undefined);
      await pool.connect();

      activeRequest = createRequestWithTimeout(pool, config.connectTimeoutMs);
      const res = await activeRequest.query<{ product_version: string; version: string }>(
        `SELECT @@VERSION AS version, CONVERT(varchar(128), SERVERPROPERTY('ProductVersion')) AS product_version`,
      );
      const row = res.recordset?.[0];
      const serverVersion = row?.product_version?.trim() || row?.version?.trim() || null;

      return {
        ok: true,
        durationMs: Math.max(0, Date.now() - startedAt),
        serverVersion,
        errorCode: null,
        errorMessage: null,
      };
    } catch (cause) {
      const mapped = signal?.aborted
        ? new DialectExecutionError('QUERY_CANCELLED', 'Connection test cancelled', 'mssql', 'testConnection', { cause })
        : mapMssqlError(cause, 'connect');
      return {
        ok: false,
        durationMs: Math.max(0, Date.now() - startedAt),
        serverVersion: null,
        errorCode: mapped.code,
        errorMessage: mapped.message,
      };
    } finally {
      signal?.removeEventListener('abort', onAbort);
      if (pool) {
        await pool.close().catch(() => undefined);
      }
    }
  }

  async introspectSchema(
    pool: unknown,
    config: DialectConnectionConfig,
    signal?: AbortSignal,
  ): Promise<DialectIntrospectResult> {
    if (signal?.aborted) {
      throw new DialectExecutionError('QUERY_CANCELLED', 'Introspection cancelled', 'mssql', 'introspectSchema');
    }
    const managed = asManagedPool(pool);
    try {
      return await introspectMssqlSchema(managed.pool, config.database.trim() || managed.database);
    } catch (cause) {
      throw mapMssqlError(cause, 'introspectSchema');
    }
  }

  async executeQuery(pool: unknown, input: DialectQueryInput): Promise<DialectQueryResult> {
    if (input.signal?.aborted) {
      throw new DialectExecutionError('QUERY_CANCELLED', 'Query cancelled before execution', 'mssql', 'executeQuery');
    }

    assertReadOnlySql('mssql', input.sql);
    const singleSql = stripSingleTrailingSemicolon('mssql', input.sql);
    const compiled = compileNamedParams('mssql', singleSql, input.params);

    const maxRows = clampMaxRows(input.maxRows);
    const timeoutMs = clampTimeoutMs(input.timeoutMs);
    const managed = asManagedPool(pool);
    const startedAt = Date.now();

    const request = createRequestWithTimeout(managed.pool, timeoutMs);
    let cancelled = false;
    const onAbort = () => {
      if (cancelled) return;
      cancelled = true;
      request.cancel();
    };
    input.signal?.addEventListener('abort', onAbort, { once: true });

    try {
      for (let index = 0; index < compiled.values.length; index += 1) {
        request.input(`p${index + 1}`, compiled.values[index]);
      }

      const wrappedSql = wrapMssqlRowCap(compiled.sql, maxRows + 1);
      const result = await request.query<Record<string, unknown>>(wrappedSql);
      const rawRows = (result.recordset ?? []) as Array<Record<string, unknown>>;
      const truncated = rawRows.length > maxRows;
      const slicedRows = truncated ? rawRows.slice(0, maxRows) : rawRows;

      const meta = result.recordset?.columns;
      const columnNames = meta
        ? Object.keys(meta)
        : slicedRows.length > 0
          ? Object.keys(slicedRows[0]!)
          : [];

      const columns: ControlledQueryColumn[] = columnNames.map((name) => {
        const colMeta = meta?.[name] as { type?: unknown; nullable?: boolean } | undefined;
        const nativeType = mssqlColumnType(colMeta?.type);
        return {
          name,
          logicalType: mapDialectNativeType('mssql', nativeType, nativeType),
          ...(nativeType ? { nativeType } : {}),
          ...(typeof colMeta?.nullable === 'boolean' ? { nullable: colMeta.nullable } : {}),
        };
      });

      const rows: ControlledQueryCellValue[][] = slicedRows.map((row) =>
        columns.map((col) => normalizeMssqlCellValue(row[col.name], col.nativeType ?? '')),
      );

      return {
        columns,
        rows,
        truncated,
        durationMs: Math.max(0, Date.now() - startedAt),
      };
    } catch (cause) {
      if (cancelled || input.signal?.aborted) {
        throw new DialectExecutionError(
          'QUERY_CANCELLED',
          'Query was cancelled',
          'mssql',
          'executeQuery',
          { cause },
        );
      }
      throw mapMssqlError(cause, 'executeQuery');
    } finally {
      input.signal?.removeEventListener('abort', onAbort);
    }
  }
}
