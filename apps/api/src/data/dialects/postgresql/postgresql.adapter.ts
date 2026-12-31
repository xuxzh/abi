import {
  CONNECTION_LIMITS,
  DEFAULT_DIALECT_PORTS,
  mapDialectNativeType,
  type ControlledQueryColumn,
  type DialectCapabilities,
  type DialectErrorCode,
} from '@abi/shared';
import pg from 'pg';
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
  computeSqlLineColumn,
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
import { postgresqlTypeName } from './postgresql-type-names.js';
import { introspectPostgresqlSchema } from './postgresql.introspector.js';

const { Client, Pool, types: pgTypes } = pg;

const PG_CANCEL_CONTROL_TIMEOUT_MS = 2_000;
const PG_CANCEL_SETTLE_WAIT_MS = 2_000;
const PG_ROW_CAP_PREFIX = 'SELECT * FROM (';

// Keep numeric/bigint and date/time types as exact strings (no IEEE-754 rounding or TZ shift).
const EXACT_STRING_OIDS = new Set([
  20, // int8 / bigint
  1082, // date
  1083, // time
  1114, // timestamp
  1184, // timestamptz
  1266, // timetz
  1700, // numeric / decimal
]);

const POSTGRES_TYPE_PARSERS: pg.CustomTypesConfig = {
  getTypeParser(oid, format) {
    if (EXACT_STRING_OIDS.has(oid) && (format === undefined || format === 'text')) {
      return (value: string) => value;
    }
    return pgTypes.getTypeParser(oid, format);
  },
};

export interface PostgresqlManagedPool {
  readonly pool: pg.Pool;
  readonly clientConfig: pg.PoolConfig;
}

function buildPgPoolConfig(config: DialectConnectionConfig): pg.PoolConfig {
  return {
    host: config.host,
    port: config.port,
    database: config.database,
    user: config.username,
    ...(config.password !== null && config.password !== undefined
      ? { password: config.password }
      : {}),
    max: normalizePoolMax(config.poolMax),
    connectionTimeoutMillis: config.connectTimeoutMs,
    types: POSTGRES_TYPE_PARSERS,
    ssl: config.tlsEnabled
      ? { rejectUnauthorized: !config.tlsAllowSelfSigned }
      : false,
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

function mapPgError(
  cause: unknown,
  operation: string,
  positionOffset = 0,
  originalSql?: string,
): DialectExecutionError {
  if (cause instanceof DialectExecutionError) {
    return cause;
  }
  const message = redactDialectErrorMessage(cause);
  const pgCode =
    typeof cause === 'object' && cause !== null && 'code' in cause
      ? String((cause as { code: unknown }).code ?? '')
      : '';

  let code: DialectErrorCode = 'QUERY_FAILED';
  if (pgCode === '57014' || pgCode === '57P03' || pgCode === 'ETIMEDOUT') {
    code = 'TIMEOUT';
  } else if (pgCode === '25006') {
    code = 'READ_ONLY_VIOLATION';
  } else if (pgCode === '28P01' || pgCode === '28000') {
    code = 'AUTH_FAILED';
  } else if (pgCode === '42501') {
    code = 'PERMISSION_DENIED';
  } else if (pgCode === '3D000') {
    code = 'DATABASE_NOT_FOUND';
  } else if (/ssl|tls|certificate/i.test(message)) {
    code = 'TLS_FAILED';
  } else if (
    operation === 'connect' ||
    pgCode === 'ECONNREFUSED' ||
    pgCode === 'ENOTFOUND' ||
    pgCode === 'EAI_AGAIN' ||
    pgCode === 'ECONNRESET'
  ) {
    code = 'CONNECTION_FAILED';
  }

  let sqlLocation: ReturnType<typeof computeSqlLineColumn>;
  if (
    pgCode === '42601' &&
    originalSql !== undefined &&
    typeof cause === 'object' &&
    cause !== null &&
    'position' in cause
  ) {
    const rawPos = Number((cause as { position: unknown }).position);
    const innerPos = rawPos - positionOffset;
    sqlLocation = computeSqlLineColumn(originalSql, innerPos);
  }

  return new DialectExecutionError(code, message, 'postgresql', operation, {
    cause,
    sqlLocation,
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

async function sendPgCancelBackend(
  baseConfig: pg.PoolConfig,
  processID: number,
): Promise<boolean> {
  const control = new Client({
    ...baseConfig,
    connectionTimeoutMillis: PG_CANCEL_CONTROL_TIMEOUT_MS,
    statement_timeout: PG_CANCEL_CONTROL_TIMEOUT_MS,
  });
  control.on('error', () => undefined);
  try {
    await control.connect();
    const res = await control.query<{ cancelled: boolean }>(
      'SELECT pg_cancel_backend($1) AS cancelled',
      [processID],
    );
    return res.rows[0]?.cancelled === true;
  } catch {
    return false;
  } finally {
    await control.end().catch(() => undefined);
  }
}

function asManagedPool(pool: unknown): PostgresqlManagedPool {
  if (
    typeof pool !== 'object' ||
    pool === null ||
    !('pool' in pool) ||
    !('clientConfig' in pool)
  ) {
    throw new DialectExecutionError(
      'CONNECTION_FAILED',
      'Invalid PostgreSQL pool handle',
      'postgresql',
      'pool',
    );
  }
  return pool as PostgresqlManagedPool;
}

function createAbortError(): DialectExecutionError {
  return new DialectExecutionError(
    'QUERY_CANCELLED',
    'Query was cancelled',
    'postgresql',
    'executeQuery',
  );
}

export class PostgresqlAdapter implements DialectAdapter {
  readonly dialect = 'postgresql' as const;

  getCapabilities(): DialectCapabilities {
    return {
      dialect: 'postgresql',
      available: true,
      driverPackage: 'pg',
      supportedVersions: ['15', '16', '17', '18'],
      defaultPort: DEFAULT_DIALECT_PORTS.postgresql,
      defaultSchema: 'public',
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

  async createPool(config: DialectConnectionConfig): Promise<PostgresqlManagedPool> {
    const clientConfig = buildPgPoolConfig(config);
    const pool = new Pool(clientConfig);
    pool.on('error', () => undefined);
    return { pool, clientConfig };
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

    const client = new Client(buildPgPoolConfig({ ...config, poolMax: 1 }));
    client.on('error', () => undefined);
    const onAbort = () => {
      client.connection?.stream?.destroy();
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    try {
      await client.connect();
      await client.query('SELECT 1');
      const versionRes = await client.query<{ server_version: string }>(
        'SHOW server_version',
      );
      return {
        ok: true,
        durationMs: Date.now() - startedAt,
        serverVersion: versionRes.rows[0]?.server_version ?? null,
        errorCode: null,
        errorMessage: null,
      };
    } catch (cause) {
      const mapped = signal?.aborted
        ? createAbortError()
        : mapPgError(cause, 'connect');
      return {
        ok: false,
        durationMs: Date.now() - startedAt,
        serverVersion: null,
        errorCode: mapped.code,
        errorMessage: mapped.message,
      };
    } finally {
      signal?.removeEventListener('abort', onAbort);
      await client.end().catch(() => undefined);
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
    let client: pg.PoolClient;
    try {
      client = await managed.pool.connect();
    } catch (cause) {
      throw mapPgError(cause, 'connect');
    }

    const onClientError = () => undefined;
    client.on('error', onClientError);
    let destroyClient = false;

    try {
      await client.query('BEGIN TRANSACTION READ ONLY');
      const timeoutMs = clampTimeoutMs(config.connectTimeoutMs);
      await client.query(`SET LOCAL statement_timeout = ${timeoutMs}`);
      const result = await introspectPostgresqlSchema(client, config.database);
      await client.query('ROLLBACK');
      return result;
    } catch (cause) {
      destroyClient = true;
      await client.query('ROLLBACK').catch(() => undefined);
      throw mapPgError(cause, 'introspectSchema');
    } finally {
      client.off('error', onClientError);
      client.release(destroyClient);
    }
  }

  async executeQuery(
    pool: unknown,
    input: DialectQueryInput,
  ): Promise<DialectQueryResult> {
    if (input.signal?.aborted) {
      throw createAbortError();
    }

    assertReadOnlySql('postgresql', input.sql);
    const innerSql = stripSingleTrailingSemicolon('postgresql', input.sql);
    const compiled = compileNamedParams('postgresql', innerSql, input.params);
    const maxRows = clampMaxRows(input.maxRows);
    const timeoutMs = clampTimeoutMs(input.timeoutMs);

    const wrappedSql = `${PG_ROW_CAP_PREFIX}${compiled.sql}) AS "__abi_limited" LIMIT $${compiled.values.length + 1}`;
    const wrappedParams = [...compiled.values, maxRows + 1];
    const positionOffset = PG_ROW_CAP_PREFIX.length;

    const managed = asManagedPool(pool);
    const startedAt = Date.now();
    let client: pg.PoolClient;
    try {
      client = await managed.pool.connect();
    } catch (cause) {
      throw mapPgError(cause, 'connect');
    }

    const onClientError = () => undefined;
    client.on('error', onClientError);
    let destroyClient = false;
    let cancelled = false;
    let inTransaction = false;
    let activeQuerySettled: Promise<void> | undefined;
    let cancelSettlementPromise: Promise<void> | undefined;

    const processID = (client as unknown as { processID?: number }).processID;

    const onAbort = () => {
      if (cancelled) return;
      cancelled = true;
      destroyClient = true;
      if (typeof processID === 'number' && processID > 0) {
        const cancelCall = sendPgCancelBackend(managed.clientConfig, processID).then(() => undefined);
        const settlement = activeQuerySettled
          ? Promise.all([cancelCall, activeQuerySettled]).then(() => undefined)
          : cancelCall;
        cancelSettlementPromise = waitForSettlement(settlement, PG_CANCEL_SETTLE_WAIT_MS);
      }
    };

    input.signal?.addEventListener('abort', onAbort, { once: true });

    try {
      if (input.signal?.aborted) {
        onAbort();
        throw createAbortError();
      }

      await client.query('BEGIN TRANSACTION READ ONLY');
      inTransaction = true;
      await client.query(`SET LOCAL statement_timeout = ${timeoutMs}`);

      if (cancelled || input.signal?.aborted) {
        onAbort();
        throw createAbortError();
      }

      const queryPromise = this.runCancelableQuery(client, wrappedSql, wrappedParams);
      activeQuerySettled = queryPromise.then(
        () => undefined,
        () => undefined,
      );
      const result = await queryPromise;

      if (cancelled || input.signal?.aborted) {
        onAbort();
        throw createAbortError();
      }

      const rawRows = Array.isArray(result.rows) ? result.rows : [];
      const truncated = rawRows.length > maxRows;
      const boundedRows = truncated ? rawRows.slice(0, maxRows) : rawRows;

      const fields = Array.isArray(result.fields) ? result.fields : [];
      const columns: ControlledQueryColumn[] = fields.map((field) => {
        const nativeType = postgresqlTypeName(field.dataTypeID);
        return {
          name: field.name,
          nativeType: nativeType || undefined,
          logicalType: mapDialectNativeType('postgresql', nativeType),
        };
      });

      const rows = boundedRows.map((row) =>
        Array.isArray(row) ? row.map((cell) => normalizeQueryCellValue(cell)) : [],
      );

      await client.query('ROLLBACK');
      inTransaction = false;

      return {
        columns,
        rows,
        truncated,
        durationMs: Date.now() - startedAt,
      };
    } catch (cause) {
      if (cancelled || input.signal?.aborted) {
        destroyClient = true;
        if (cancelSettlementPromise) {
          await cancelSettlementPromise;
        }
        throw createAbortError();
      }
      if (inTransaction) {
        await client.query('ROLLBACK').catch(() => {
          destroyClient = true;
        });
      }
      throw mapPgError(cause, 'query', positionOffset, innerSql);
    } finally {
      input.signal?.removeEventListener('abort', onAbort);
      if (cancelled && cancelSettlementPromise) {
        await cancelSettlementPromise;
      }
      client.off('error', onClientError);
      client.release(destroyClient);
    }
  }

  private runCancelableQuery(
    client: pg.PoolClient,
    sql: string,
    params: unknown[],
  ): Promise<pg.QueryArrayResult<unknown[]>> {
    return client.query<unknown[]>({
      text: sql,
      values: params,
      rowMode: 'array',
    });
  }
}
