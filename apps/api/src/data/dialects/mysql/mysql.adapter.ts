import {
  CONNECTION_LIMITS,
  DEFAULT_DIALECT_PORTS,
  mapDialectNativeType,
  type ControlledQueryColumn,
  type DialectCapabilities,
  type DialectErrorCode,
} from '@abi/shared';
import {
  createConnection,
  createPool,
  type ConnectionOptions,
  type FieldPacket,
  type Pool,
  type PoolConnection,
  type RowDataPacket,
} from 'mysql2/promise';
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
import { normalizePoolMax } from '../../pool-manager/external-pool-manager.service.js';
import { introspectMysqlSchema, mysqlNativeType } from './mysql.introspector.js';

const MYSQL_CANCEL_CONTROL_TIMEOUT_MS = 2_000;
const MYSQL_CANCEL_SETTLE_WAIT_MS = 2_000;

export interface MysqlManagedPool {
  readonly pool: Pool;
  readonly connectionOptions: ConnectionOptions;
}

function buildMysqlConnectionOptions(
  config: DialectConnectionConfig,
): ConnectionOptions {
  return {
    host: config.host,
    port: config.port,
    database: config.database,
    user: config.username,
    ...(config.password !== null && config.password !== undefined
      ? { password: config.password }
      : {}),
    charset: 'utf8mb4',
    multipleStatements: false,
    // Disable LOCAL INFILE both at protocol capability negotiation and stream creation.
    flags: ['-LOCAL_FILES'],
    infileStreamFactory: () => {
      throw new Error('LOCAL INFILE is disabled');
    },
    // Preserve exact DECIMAL and BIGINT values as decimal strings.
    decimalNumbers: false,
    supportBigNumbers: true,
    bigNumberStrings: true,
    timezone: 'Z',
    dateStrings: true,
    connectTimeout: config.connectTimeoutMs,
    ...(config.tlsEnabled
      ? {
          ssl: {
            rejectUnauthorized: !config.tlsAllowSelfSigned,
          },
        }
      : {}),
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

function mapMysqlError(cause: unknown, operation: string): DialectExecutionError {
  if (cause instanceof DialectExecutionError) {
    return cause;
  }
  const message = redactDialectErrorMessage(cause);
  const errCode =
    typeof cause === 'object' && cause !== null && 'code' in cause
      ? String((cause as { code: unknown }).code ?? '')
      : '';
  const errno =
    typeof cause === 'object' && cause !== null && 'errno' in cause
      ? Number((cause as { errno: unknown }).errno)
      : Number.NaN;

  let code: DialectErrorCode = 'QUERY_FAILED';
  if (
    errCode === 'ETIMEDOUT' ||
    errCode === 'PROTOCOL_SEQUENCE_TIMEOUT' ||
    errCode === 'ER_QUERY_TIMEOUT' ||
    errno === 3024
  ) {
    code = 'TIMEOUT';
  } else if (
    errCode === 'ER_CANT_EXECUTE_IN_READ_ONLY_TRANSACTION' ||
    errCode === 'ER_OPTION_PREVENTS_STATEMENT' ||
    errno === 1792 ||
    errno === 1290
  ) {
    code = 'READ_ONLY_VIOLATION';
  } else if (errCode === 'ER_ACCESS_DENIED_ERROR' || errno === 1045) {
    code = 'AUTH_FAILED';
  } else if (errCode === 'ER_DBACCESS_DENIED_ERROR' || errno === 1044) {
    code = 'PERMISSION_DENIED';
  } else if (errCode === 'ER_BAD_DB_ERROR' || errno === 1049) {
    code = 'DATABASE_NOT_FOUND';
  } else if (
    errCode === 'ER_SECURE_TRANSPORT_REQUIRED' ||
    /ssl|tls|certificate/i.test(message)
  ) {
    code = 'TLS_FAILED';
  } else if (
    operation === 'connect' ||
    errCode === 'ECONNREFUSED' ||
    errCode === 'ENOTFOUND' ||
    errCode === 'EAI_AGAIN' ||
    errCode === 'ECONNRESET'
  ) {
    code = 'CONNECTION_FAILED';
  }

  return new DialectExecutionError(code, message, 'mysql', operation, {
    cause,
    vendorCode: extractVendorCode(cause),
  });
}

async function waitForSettlement(promise: Promise<void>, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      promise,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

async function sendMysqlKillQuery(
  baseOptions: ConnectionOptions,
  threadId: number,
): Promise<boolean> {
  if (!Number.isSafeInteger(threadId) || threadId <= 0) {
    return false;
  }
  let control: Awaited<ReturnType<typeof createConnection>> | undefined;
  try {
    control = await createConnection({
      ...baseOptions,
      connectTimeout: MYSQL_CANCEL_CONTROL_TIMEOUT_MS,
    });
    control.on('error', () => undefined);
    await control.query(`KILL QUERY ${threadId}`);
    return true;
  } catch {
    return false;
  } finally {
    if (control) {
      await control.end().catch(() => {
        control?.destroy();
      });
    }
  }
}

function asManagedPool(pool: unknown): MysqlManagedPool {
  if (
    typeof pool !== 'object' ||
    pool === null ||
    !('pool' in pool) ||
    !('connectionOptions' in pool)
  ) {
    throw new DialectExecutionError(
      'CONNECTION_FAILED',
      'Invalid MySQL pool handle',
      'mysql',
      'pool',
    );
  }
  return pool as MysqlManagedPool;
}

function createAbortError(): DialectExecutionError {
  return new DialectExecutionError(
    'QUERY_CANCELLED',
    'Query was cancelled',
    'mysql',
    'executeQuery',
  );
}

export class MysqlAdapter implements DialectAdapter {
  readonly dialect = 'mysql' as const;

  getCapabilities(): DialectCapabilities {
    return {
      dialect: 'mysql',
      available: true,
      driverPackage: 'mysql2/promise',
      supportedVersions: ['8.0', '8.4'],
      defaultPort: DEFAULT_DIALECT_PORTS.mysql,
      defaultSchema: null,
      supports: {
        connect: true,
        schemaIntrospection: true,
        controlledQuery: true,
        namedParameters: true,
        transactionReadOnly: true,
        serverSideCancel: true,
        exactDecimals: true,
      },
    };
  }

  async createPool(config: DialectConnectionConfig): Promise<MysqlManagedPool> {
    const connectionOptions = buildMysqlConnectionOptions(config);
    const pool = createPool({
      ...connectionOptions,
      waitForConnections: true,
      connectionLimit: normalizePoolMax(config.poolMax),
      queueLimit: 0,
    });
    return { pool, connectionOptions };
  }

  async closePool(pool: unknown): Promise<void> {
    const managed = asManagedPool(pool);
    await managed.pool.end().catch(() => undefined);
  }

  async testConnection(
    config: DialectConnectionConfig,
    signal?: AbortSignal,
  ): Promise<DialectTestResult> {
    const startedAt = Date.now();
    if (signal?.aborted) {
      return {
        ok: false,
        durationMs: Date.now() - startedAt,
        serverVersion: null,
        errorCode: 'QUERY_CANCELLED',
        errorMessage: 'Connection test was cancelled',
      };
    }

    let connection: Awaited<ReturnType<typeof createConnection>> | undefined;
    const onAbort = () => {
      connection?.destroy();
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    try {
      connection = await createConnection(buildMysqlConnectionOptions(config));
      connection.on('error', () => undefined);
      await connection.query('SELECT 1');
      const [rows] = await connection.query<RowDataPacket[]>(
        'SELECT VERSION() AS version',
      );
      const version =
        (rows[0] as { version?: string } | undefined)?.version ?? null;
      return {
        ok: true,
        durationMs: Date.now() - startedAt,
        serverVersion: version,
        errorCode: null,
        errorMessage: null,
      };
    } catch (cause) {
      const mapped = signal?.aborted
        ? createAbortError()
        : mapMysqlError(cause, 'connect');
      return {
        ok: false,
        durationMs: Date.now() - startedAt,
        serverVersion: null,
        errorCode: mapped.code,
        errorMessage: mapped.message,
      };
    } finally {
      signal?.removeEventListener('abort', onAbort);
      if (connection) {
        await connection.end().catch(() => {
          connection?.destroy();
        });
      }
    }
  }

  async introspectSchema(
    pool: unknown,
    config: DialectConnectionConfig,
    signal?: AbortSignal,
  ): Promise<DialectIntrospectResult> {
    if (signal?.aborted) {
      throw createAbortError();
    }
    const managed = asManagedPool(pool);
    let connection: PoolConnection;
    try {
      connection = await managed.pool.getConnection();
    } catch (cause) {
      throw mapMysqlError(cause, 'connect');
    }

    const onConnError = () => undefined;
    connection.on('error', onConnError);
    let destroyConn = false;

    try {
      await connection.query('START TRANSACTION READ ONLY');
      const result = await introspectMysqlSchema(connection, config.database);
      await connection.query('ROLLBACK');
      return result;
    } catch (cause) {
      destroyConn = true;
      await connection.query('ROLLBACK').catch(() => undefined);
      throw mapMysqlError(cause, 'introspectSchema');
    } finally {
      connection.off('error', onConnError);
      if (destroyConn) {
        connection.destroy();
      } else {
        connection.release();
      }
    }
  }

  async executeQuery(
    pool: unknown,
    input: DialectQueryInput,
  ): Promise<DialectQueryResult> {
    if (input.signal?.aborted) {
      throw createAbortError();
    }

    assertReadOnlySql('mysql', input.sql);
    const innerSql = stripSingleTrailingSemicolon('mysql', input.sql);
    const compiled = compileNamedParams('mysql', innerSql, input.params);
    const maxRows = clampMaxRows(input.maxRows);
    const timeoutMs = clampTimeoutMs(input.timeoutMs);

    const wrappedSql = `SELECT /*+ MAX_EXECUTION_TIME(${timeoutMs}) */ * FROM (${compiled.sql}) AS \`__abi_limited\` LIMIT ?`;
    const wrappedParams = [...compiled.values, maxRows + 1];

    const managed = asManagedPool(pool);
    const startedAt = Date.now();
    let connection: PoolConnection;
    try {
      connection = await managed.pool.getConnection();
    } catch (cause) {
      throw mapMysqlError(cause, 'connect');
    }

    const onConnError = () => undefined;
    connection.on('error', onConnError);
    let destroyConn = false;
    let cancelled = false;
    let inTransaction = false;
    let activeQuerySettled: Promise<void> | undefined;
    let cancelSettlementPromise: Promise<void> | undefined;

    const threadId = connection.threadId;

    const onAbort = () => {
      if (cancelled) return;
      cancelled = true;
      destroyConn = true;
      if (typeof threadId === 'number' && Number.isSafeInteger(threadId) && threadId > 0) {
        const killCall = sendMysqlKillQuery(managed.connectionOptions, threadId).then(
          () => undefined,
        );
        const settlement = activeQuerySettled
          ? Promise.all([killCall, activeQuerySettled]).then(() => undefined)
          : killCall;
        cancelSettlementPromise = waitForSettlement(
          settlement,
          MYSQL_CANCEL_SETTLE_WAIT_MS,
        );
      }
    };

    input.signal?.addEventListener('abort', onAbort, { once: true });

    try {
      if (input.signal?.aborted) {
        onAbort();
        throw createAbortError();
      }

      await connection.query('START TRANSACTION READ ONLY');
      inTransaction = true;

      if (cancelled || input.signal?.aborted) {
        onAbort();
        throw createAbortError();
      }

      const queryPromise = connection.query<RowDataPacket[]>({
        sql: wrappedSql,
        values: wrappedParams,
        rowsAsArray: true,
        timeout: timeoutMs + 500,
      });
      activeQuerySettled = queryPromise.then(
        () => undefined,
        () => undefined,
      );
      const [rawRowsResult, rawFieldsResult] = await queryPromise;

      if (cancelled || input.signal?.aborted) {
        onAbort();
        throw createAbortError();
      }

      const rawRows = Array.isArray(rawRowsResult)
        ? (rawRowsResult as unknown as unknown[][])
        : [];
      const fields = Array.isArray(rawFieldsResult)
        ? (rawFieldsResult as FieldPacket[])
        : [];

      const truncated = rawRows.length > maxRows;
      const boundedRows = truncated ? rawRows.slice(0, maxRows) : rawRows;

      const columns: ControlledQueryColumn[] = fields.map((field) => {
        const nativeType = mysqlNativeType(field);
        return {
          name: field.name,
          nativeType: nativeType || undefined,
          logicalType: mapDialectNativeType('mysql', nativeType, nativeType),
        };
      });

      const rows = boundedRows.map((row) =>
        Array.isArray(row)
          ? row.map((cell) => normalizeQueryCellValue(cell))
          : [],
      );

      await connection.query('ROLLBACK');
      inTransaction = false;

      return {
        columns,
        rows,
        truncated,
        durationMs: Date.now() - startedAt,
      };
    } catch (cause) {
      if (cancelled || input.signal?.aborted) {
        destroyConn = true;
        if (cancelSettlementPromise) {
          await cancelSettlementPromise;
        }
        throw createAbortError();
      }
      if (inTransaction) {
        await connection.query('ROLLBACK').catch(() => {
          destroyConn = true;
        });
      }
      throw mapMysqlError(cause, 'query');
    } finally {
      input.signal?.removeEventListener('abort', onAbort);
      if (cancelled && cancelSettlementPromise) {
        await cancelSettlementPromise;
      }
      connection.off('error', onConnError);
      if (destroyConn) {
        connection.destroy();
      } else {
        connection.release();
      }
    }
  }
}
