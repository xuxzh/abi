import { randomUUID } from 'node:crypto';
import {
  CONNECTION_LIMITS,
  DEFAULT_DIALECT_PORTS,
  mapDialectNativeType,
  type ControlledQueryCellValue,
  type ControlledQueryColumn,
  type DialectCapabilities,
  type DialectErrorCode,
} from '@abi/shared';
import { Inject, Injectable, Optional } from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from '../../../core/config/app-config.js';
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
import {
  DMDB_MODULE_LOADER,
  defaultDmdbModuleLoader,
  type DmdbConnectionAttributes,
  type DmdbConnectionLike,
  type DmdbDriverModule,
  type DmdbMetadata,
  type DmdbModuleLoader,
  type DmdbPoolAttributes,
  type DmdbPoolLike,
} from './dmdb-module-loader.js';
import { introspectDmdbSchema } from './dmdb.introspector.js';

const DMDB_DEFAULT_SOCKET_TIMEOUT_MS = 8_000;
const DMDB_CANCEL_SETTLE_WAIT_MS = 2_000;
const DMDB_SUPPORTED_VERSIONS = ['8'] as const;

const DMDB_BASE_SUPPORTS = {
  connect: true,
  schemaIntrospection: true,
  controlledQuery: true,
  namedParameters: true,
  transactionReadOnly: true,
  // dmdb lacks server-side query cancellation; cancellation closes the socket/connection.
  serverSideCancel: false,
  exactDecimals: true,
} as const;

const NETWORK_CODES = new Set(['ECONNREFUSED', 'ETIMEDOUT', 'EAI_AGAIN', 'ENOTFOUND', 'ECONNRESET']);
const PERMISSION_DM_CODES = new Set([-2103]);
const QUERY_FAILED_DM_CODES = new Set([-2007, -2111, -6606, -2501, -6602]);

export interface DmdbManagedPool {
  readonly pool: DmdbPoolLike;
  readonly driver: DmdbDriverModule;
  readonly config: DialectConnectionConfig;
  readonly poolAttributes: DmdbPoolAttributes;
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function assertSafeDmdbHost(host: string): string {
  const trimmed = host.trim();
  if (!trimmed || /[\s@?#/\\;]/.test(trimmed) || hasControlChar(trimmed)) {
    throw new DialectExecutionError(
      'CONNECTION_FAILED',
      'DM8 host contains disallowed characters',
      'dmdb',
      'connect',
    );
  }
  return trimmed;
}

function assertSafeDmdbPort(port: number): number {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new DialectExecutionError(
      'CONNECTION_FAILED',
      'DM8 port must be an integer between 1 and 65535',
      'dmdb',
      'connect',
    );
  }
  return port;
}

/**
 * Ensures `dmdb` returns `NUMBER` and `CLOB` values as exact strings and
 * `BLOB` values as `Buffer` instances so JSON responses never lose precision.
 */
export function ensureDmdbFetchModes(driver: DmdbDriverModule): void {
  const existingStrings = Array.isArray(driver.fetchAsString) ? driver.fetchAsString : [];
  const nextStrings = [...existingStrings];
  for (const typeCode of [driver.NUMBER, driver.CLOB]) {
    if (!nextStrings.includes(typeCode)) {
      nextStrings.push(typeCode);
    }
  }
  driver.fetchAsString = nextStrings;

  const existingBuffers = Array.isArray(driver.fetchAsBuffer) ? driver.fetchAsBuffer : [];
  if (!existingBuffers.includes(driver.BLOB)) {
    driver.fetchAsBuffer = [...existingBuffers, driver.BLOB];
  }
}

/**
 * Builds DM8 pool attributes using a strictly allowlisted `URLSearchParams`
 * set so untrusted connection fields can never inject arbitrary driver options.
 */
export function buildDmdbPoolAttributes(config: DialectConnectionConfig): DmdbPoolAttributes {
  const host = assertSafeDmdbHost(config.host);
  const port = assertSafeDmdbPort(config.port);
  const userInfo = `${encodeURIComponent(config.username)}:${encodeURIComponent(config.password ?? '')}`;
  const params = new URLSearchParams();
  const explicitSchema = config.defaultSchema?.trim();
  if (explicitSchema) {
    params.set('schema', explicitSchema);
  }
  params.set('connectTimeout', String(Math.max(1_000, Math.floor(config.connectTimeoutMs))));
  params.set('socketTimeout', String(DMDB_DEFAULT_SOCKET_TIMEOUT_MS));
  params.set('loginEncrypt', String(Boolean(config.tlsEnabled)));
  params.set('escapeProcess', 'false');
  params.set('injectArray', 'false');

  return {
    connectString: `dm://${userInfo}@${host}:${port}?${params.toString()}`,
    poolMax: normalizePoolMax(config.poolMax),
    poolMin: 0,
    queueRequests: true,
    queueTimeout: 60_000,
    poolAlias: `external_dmdb_${randomUUID().replaceAll('-', '')}`,
  };
}

/**
 * Builds DM8 direct (ephemeral) connection attributes using `host:port`.
 */
export function buildDmdbEphemeralAttributes(
  config: DialectConnectionConfig,
  socketTimeoutMs = DMDB_DEFAULT_SOCKET_TIMEOUT_MS,
): DmdbConnectionAttributes {
  const host = assertSafeDmdbHost(config.host);
  const port = assertSafeDmdbPort(config.port);
  const explicitSchema = config.defaultSchema?.trim();

  return {
    connectString: `${host}:${port}`,
    ...(config.username ? { user: config.username } : {}),
    ...(config.password !== null && config.password !== undefined
      ? { password: config.password }
      : {}),
    ...(explicitSchema ? { schema: explicitSchema } : {}),
    connectTimeout: Math.max(1_000, Math.floor(config.connectTimeoutMs)),
    socketTimeout: Math.max(1_000, Math.floor(socketTimeoutMs)),
    loginEncrypt: Boolean(config.tlsEnabled),
    escapeProcess: false,
    injectArray: false,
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

function mapDmdbError(cause: unknown, operation: string): DialectExecutionError {
  if (cause instanceof DialectExecutionError) {
    return cause;
  }
  const message = redactDialectErrorMessage(cause);
  const errCode =
    typeof cause === 'object' && cause !== null && 'code' in cause
      ? String((cause as { code?: unknown }).code ?? '')
      : '';
  const dmErrCode =
    typeof cause === 'object' && cause !== null && 'errCode' in cause
      ? Number((cause as { errCode?: unknown }).errCode)
      : Number.NaN;

  let code: DialectErrorCode = 'QUERY_FAILED';
  if (errCode === 'ETIMEDOUT' || /timeout/i.test(message)) {
    code = 'TIMEOUT';
  } else if (NETWORK_CODES.has(errCode)) {
    code = 'CONNECTION_FAILED';
  } else if (!Number.isNaN(dmErrCode) && PERMISSION_DM_CODES.has(dmErrCode)) {
    code = operation === 'connect' ? 'AUTH_FAILED' : 'PERMISSION_DENIED';
  } else if (!Number.isNaN(dmErrCode) && QUERY_FAILED_DM_CODES.has(dmErrCode)) {
    code = 'QUERY_FAILED';
  } else if (/read[- ]?only/i.test(message)) {
    code = 'READ_ONLY_VIOLATION';
  } else if (operation === 'connect') {
    code = 'CONNECTION_FAILED';
  }

  return new DialectExecutionError(code, message, 'dmdb', operation, {
    cause,
    vendorCode: extractVendorCode(cause),
  });
}

function flattenMetadata(
  meta: ReadonlyArray<DmdbMetadata | ReadonlyArray<DmdbMetadata>> | undefined,
): DmdbMetadata[] {
  if (!meta) return [];
  const flat: DmdbMetadata[] = [];
  for (const item of meta) {
    if (Array.isArray(item)) {
      flat.push(...item);
    } else {
      flat.push(item as DmdbMetadata);
    }
  }
  return flat;
}

function normalizeDmdbCellValue(value: unknown): ControlledQueryCellValue {
  if (typeof value === 'number' && Number.isFinite(value) && !Number.isSafeInteger(value)) {
    return String(value);
  }
  return normalizeQueryCellValue(value);
}

function extractVersionBanner(rows: ReadonlyArray<Record<string, unknown>>): string | null {
  const aliases = new Set(['BANNER', 'VERSION', 'VER_TEXT', 'VERSION_TEXT', 'TEXT', 'VALUE', 'NAME']);
  const banners: string[] = [];
  for (const row of rows) {
    for (const [key, value] of Object.entries(row)) {
      if (!aliases.has(key.toUpperCase())) continue;
      const candidate = Array.isArray(value) ? value[0] : value;
      if (typeof candidate === 'string' && candidate.trim().length > 0) {
        banners.push(candidate.trim());
        break;
      }
    }
  }
  return banners.length > 0 ? banners.join(' | ') : null;
}

function asManagedPool(pool: unknown): DmdbManagedPool {
  if (
    typeof pool !== 'object' ||
    pool === null ||
    !('pool' in pool) ||
    !('driver' in pool) ||
    !('config' in pool)
  ) {
    throw new DialectExecutionError(
      'CONNECTION_FAILED',
      'Invalid DM8 managed pool handle',
      'dmdb',
      'pool',
    );
  }
  return pool as DmdbManagedPool;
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

function isReadOnlyUnsupportedError(cause: unknown): boolean {
  const message = cause instanceof Error ? cause.message : String(cause);
  return /not support|unsupported|syntax|invalid sql|feature not/i.test(message);
}

@Injectable()
export class DmdbAdapter implements DialectAdapter {
  readonly dialect = 'dmdb' as const;

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Optional() @Inject(DMDB_MODULE_LOADER) private readonly moduleLoader: DmdbModuleLoader = defaultDmdbModuleLoader,
  ) {}

  private async loadDriverOrThrow(operation: string): Promise<DmdbDriverModule> {
    const loaded = await this.moduleLoader(this.config.dmdbModulePath);
    if (!loaded.ok) {
      throw new DialectExecutionError(
        'DRIVER_UNAVAILABLE',
        loaded.message,
        'dmdb',
        operation,
      );
    }
    ensureDmdbFetchModes(loaded.driver);
    return loaded.driver;
  }

  async getCapabilities(): Promise<DialectCapabilities> {
    const loaded = await this.moduleLoader(this.config.dmdbModulePath);
    if (loaded.ok) {
      return {
        dialect: 'dmdb',
        available: true,
        driverPackage: 'dmdb',
        supportedVersions: [...DMDB_SUPPORTED_VERSIONS],
        defaultPort: DEFAULT_DIALECT_PORTS.dmdb,
        defaultSchema: null,
        supports: { ...DMDB_BASE_SUPPORTS },
      };
    }

    return {
      dialect: 'dmdb',
      available: false,
      reasonCode: loaded.reasonCode,
      reasonMessageKey: `dialect.reason.${loaded.reasonCode}`,
      driverPackage: 'dmdb',
      supportedVersions: [...DMDB_SUPPORTED_VERSIONS],
      defaultPort: DEFAULT_DIALECT_PORTS.dmdb,
      defaultSchema: null,
      supports: { ...DMDB_BASE_SUPPORTS },
    };
  }

  async createPool(config: DialectConnectionConfig): Promise<DmdbManagedPool> {
    const driver = await this.loadDriverOrThrow('createPool');
    const poolAttributes = buildDmdbPoolAttributes(config);
    let pool: DmdbPoolLike;
    try {
      pool = await driver.createPool(poolAttributes);
    } catch (cause) {
      throw mapDmdbError(cause, 'connect');
    }
    if (typeof pool.on === 'function') {
      pool.on('error', () => undefined);
    }
    return {
      pool,
      driver,
      config,
      poolAttributes,
    };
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

    let driver: DmdbDriverModule;
    try {
      driver = await this.loadDriverOrThrow('testConnection');
    } catch (error) {
      const mapped = error instanceof DialectExecutionError ? error : mapDmdbError(error, 'connect');
      return {
        ok: false,
        durationMs: Math.max(0, Date.now() - startedAt),
        serverVersion: null,
        errorCode: mapped.code,
        errorMessage: mapped.message,
      };
    }

    let conn: DmdbConnectionLike | undefined;
    const onAbort = () => {
      if (conn) {
        void conn.close().catch(() => undefined);
      }
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    try {
      const attrs = buildDmdbEphemeralAttributes(config);
      conn = await driver.getConnection(attrs);
      await conn.execute('SELECT 1 AS ONE FROM DUAL', [], {
        outFormat: driver.OUT_FORMAT_OBJECT,
      });
      const versionRes = await conn.execute('SELECT * FROM V$VERSION', [], {
        outFormat: driver.OUT_FORMAT_OBJECT,
      });
      return {
        ok: true,
        durationMs: Math.max(0, Date.now() - startedAt),
        serverVersion: extractVersionBanner(versionRes.rows ?? []),
        errorCode: null,
        errorMessage: null,
      };
    } catch (cause) {
      const mapped = signal?.aborted
        ? new DialectExecutionError('QUERY_CANCELLED', 'Connection test cancelled', 'dmdb', 'testConnection', { cause })
        : mapDmdbError(cause, 'connect');
      return {
        ok: false,
        durationMs: Math.max(0, Date.now() - startedAt),
        serverVersion: null,
        errorCode: mapped.code,
        errorMessage: mapped.message,
      };
    } finally {
      signal?.removeEventListener('abort', onAbort);
      if (conn) {
        await conn.close().catch(() => undefined);
      }
    }
  }

  async introspectSchema(
    pool: unknown,
    config: DialectConnectionConfig,
    signal?: AbortSignal,
  ): Promise<DialectIntrospectResult> {
    if (signal?.aborted) {
      throw new DialectExecutionError('QUERY_CANCELLED', 'Introspection cancelled', 'dmdb', 'introspectSchema');
    }
    const managed = asManagedPool(pool);
    const { conn, ephemeral } = await this.acquireConnection(managed, config.connectTimeoutMs);
    let cancelled = false;
    const onAbort = () => {
      cancelled = true;
      void conn.close().catch(() => undefined);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      return await introspectDmdbSchema(conn, config, managed.driver);
    } catch (cause) {
      if (cancelled || signal?.aborted) {
        throw new DialectExecutionError('QUERY_CANCELLED', 'Introspection cancelled', 'dmdb', 'introspectSchema', { cause });
      }
      throw mapDmdbError(cause, 'introspectSchema');
    } finally {
      signal?.removeEventListener('abort', onAbort);
      await this.disposeConnection(conn, ephemeral, cancelled);
    }
  }

  async executeQuery(pool: unknown, input: DialectQueryInput): Promise<DialectQueryResult> {
    if (input.signal?.aborted) {
      throw new DialectExecutionError('QUERY_CANCELLED', 'Query cancelled before execution', 'dmdb', 'executeQuery');
    }

    assertReadOnlySql('dmdb', input.sql);
    const singleSql = stripSingleTrailingSemicolon('dmdb', input.sql);
    const compiled = compileNamedParams('dmdb', singleSql, input.params);

    const maxRows = clampMaxRows(input.maxRows);
    const timeoutMs = clampTimeoutMs(input.timeoutMs);
    const managed = asManagedPool(pool);
    const startedAt = Date.now();

    const { conn, ephemeral } = await this.acquireConnection(managed, timeoutMs);
    let cancelled = false;
    let closePromise: Promise<void> | undefined;
    let readOnlyTxActive = false;

    const onAbort = () => {
      if (cancelled) return;
      cancelled = true;
      // dmdb has no server-side query cancel; close the connection immediately.
      closePromise = conn.close().catch(() => undefined);
    };
    input.signal?.addEventListener('abort', onAbort, { once: true });

    try {
      // Attempt transaction-level read-only enforcement; tolerate unsupported syntax honestly.
      try {
        await conn.execute('SET TRANSACTION READ ONLY', [], {
          outFormat: managed.driver.OUT_FORMAT_OBJECT,
        });
        readOnlyTxActive = true;
      } catch (txCause) {
        if (!isReadOnlyUnsupportedError(txCause)) {
          throw mapDmdbError(txCause, 'setReadOnly');
        }
      }

      const result = await conn.execute(compiled.sql, compiled.values, {
        outFormat: managed.driver.OUT_FORMAT_OBJECT,
        extendedMetaData: true,
        maxRows: maxRows + 1,
      });

      const meta = flattenMetadata(result.metaData);
      const rawRows = result.rows ?? [];
      const truncated = rawRows.length > maxRows;
      const slicedRows = truncated ? rawRows.slice(0, maxRows) : rawRows;

      const columns: ControlledQueryColumn[] =
        meta.length > 0
          ? meta.map((m) => {
              const nativeType = m.dbTypeName ?? (m.dbType !== undefined ? String(m.dbType) : '');
              return {
                name: m.name,
                logicalType: mapDialectNativeType('dmdb', nativeType, nativeType),
                ...(nativeType ? { nativeType } : {}),
                ...(typeof m.nullable === 'boolean' ? { nullable: m.nullable } : {}),
              };
            })
          : slicedRows.length > 0
            ? Object.keys(slicedRows[0]!).map((name) => ({
                name,
                logicalType: 'unknown' as const,
              }))
            : [];

      const rows: ControlledQueryCellValue[][] = slicedRows.map((row) =>
        columns.map((col) => normalizeDmdbCellValue(row[col.name])),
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
          'dmdb',
          'executeQuery',
          { cause },
        );
      }
      throw mapDmdbError(cause, 'executeQuery');
    } finally {
      input.signal?.removeEventListener('abort', onAbort);
      if (readOnlyTxActive && !cancelled) {
        await conn.execute('ROLLBACK', []).catch(() => undefined);
      }
      if (closePromise) {
        await waitForSettlement(closePromise, DMDB_CANCEL_SETTLE_WAIT_MS);
      } else {
        await this.disposeConnection(conn, ephemeral, cancelled);
      }
    }
  }

  private async acquireConnection(
    managed: DmdbManagedPool,
    socketTimeoutMs: number,
  ): Promise<{ conn: DmdbConnectionLike; ephemeral: boolean }> {
    const acquireTimeoutMs = Math.max(1_000, Math.floor(managed.config.connectTimeoutMs));
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    const acquirePromise = managed.pool.getConnection();
    void acquirePromise.then(
      (lateConn) => {
        if (timedOut) {
          void Promise.resolve()
            .then(() => (lateConn.release ? lateConn.release() : lateConn.close()))
            .catch(() => undefined);
        }
      },
      () => undefined,
    );

    try {
      const conn = await Promise.race([
        acquirePromise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            reject(new Error('DMDB pool acquire timeout'));
          }, acquireTimeoutMs);
        }),
      ]);
      return { conn, ephemeral: false };
    } catch (cause) {
      if (timedOut) {
        const fallback = await managed.driver
          .getConnection(buildDmdbEphemeralAttributes(managed.config, socketTimeoutMs))
          .catch((fallbackCause) => {
            throw mapDmdbError(fallbackCause, 'connect');
          });
        return { conn: fallback, ephemeral: true };
      }
      throw mapDmdbError(cause, 'connect');
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  }

  private async disposeConnection(
    conn: DmdbConnectionLike,
    ephemeral: boolean,
    destroy: boolean,
  ): Promise<void> {
    if (destroy || ephemeral || typeof conn.release !== 'function') {
      await conn.close().catch(() => undefined);
      return;
    }
    await conn.release().catch(() => undefined);
  }
}
