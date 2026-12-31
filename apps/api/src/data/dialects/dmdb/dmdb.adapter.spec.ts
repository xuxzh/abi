import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../../../core/config/app-config.js';
import type { DialectConnectionConfig } from '../dialect-adapter.js';
import { DialectExecutionError } from '../dialect-error.js';
import {
  defaultDmdbModuleLoader,
  type DmdbConnectionLike,
  type DmdbDriverModule,
  type DmdbExecuteResult,
  type DmdbModuleLoader,
  type DmdbPoolLike,
} from './dmdb-module-loader.js';
import {
  DmdbAdapter,
  buildDmdbEphemeralAttributes,
  buildDmdbPoolAttributes,
  ensureDmdbFetchModes,
} from './dmdb.adapter.js';

function makeConfig(dmdbModulePath: string | null = null): AppConfig {
  return {
    nodeEnv: 'test',
    port: 0,
    host: '127.0.0.1',
    platformDbUrl: 'postgresql://abi_app:pw@127.0.0.1:5432/abi_test',
    platformDbPoolMax: 4,
    jwtSecret: 'x'.repeat(32),
    dataSourceSecretKey: Buffer.alloc(32, 1).toString('base64'),
    bootstrapAdminToken: null,
    accessTokenTtlSeconds: 900,
    authRateLimitEnabled: false,
    authRateLimitWindowSeconds: 300,
    authRateLimitMaxAttempts: 10,
    storagePath: './storage',
    sandboxStatus: 'placeholder',
    modelConfigured: false,
    dmdbModulePath,
  };
}

const baseConnConfig: DialectConnectionConfig = {
  host: '10.0.0.50',
  port: 5236,
  database: 'BIZ_DM',
  defaultSchema: 'BIZ_OWNER',
  username: 'biz_ro',
  password: 'secret-dm-password',
  tlsEnabled: true,
  tlsAllowSelfSigned: false,
  connectTimeoutMs: 5_000,
  poolMax: 4,
};

function createFakeDriver(overrides?: Partial<DmdbDriverModule>): {
  driver: DmdbDriverModule;
  conn: DmdbConnectionLike;
  pool: DmdbPoolLike;
  executeCalls: Array<{ sql: string; params: readonly unknown[] | undefined; options: unknown }>;
} {
  const executeCalls: Array<{
    sql: string;
    params: readonly unknown[] | undefined;
    options: unknown;
  }> = [];

  const conn: DmdbConnectionLike = {
    execute: vi.fn(async (sql, params, options) => {
      executeCalls.push({ sql, params, options });
      if (/^SELECT 1 AS ONE FROM DUAL/i.test(sql)) {
        return { rows: [{ ONE: 1 }], metaData: [{ name: 'ONE', dbTypeName: 'INTEGER' }] };
      }
      if (/^SELECT \* FROM V\$VERSION/i.test(sql)) {
        return { rows: [{ BANNER: ['DM Database Server 64 V8'] }] };
      }
      if (/^SET TRANSACTION READ ONLY$/i.test(sql) || /^ROLLBACK$/i.test(sql)) {
        return { rows: [] };
      }
      return {
        metaData: [
          { name: 'AMOUNT', dbTypeName: 'NUMBER' },
          { name: 'BIG_ID', dbTypeName: 'BIGINT' },
          { name: 'NOTE', dbTypeName: 'CLOB' },
        ],
        rows: [
          { AMOUNT: '12345678901234567890.1234', BIG_ID: '9007199254740993', NOTE: 'row-1' },
          { AMOUNT: '0.01', BIG_ID: '9007199254740994', NOTE: 'row-2' },
          { AMOUNT: '99.99', BIG_ID: '9007199254740995', NOTE: 'row-3' },
        ],
      };
    }),
    close: vi.fn(async () => undefined),
    release: vi.fn(async () => undefined),
  };

  const pool: DmdbPoolLike = {
    getConnection: vi.fn(async () => conn),
    close: vi.fn(async () => undefined),
  };

  const driver: DmdbDriverModule = {
    OUT_FORMAT_OBJECT: 4002,
    NUMBER: 2010,
    CLOB: 2006,
    BLOB: 2007,
    fetchAsString: [],
    fetchAsBuffer: [],
    createPool: vi.fn(async () => pool),
    getConnection: vi.fn(async () => conn),
    ...overrides,
  };

  return { driver, conn, pool, executeCalls };
}

describe('DmdbAdapter & DmdbModuleLoader seam', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('reports DRIVER_NOT_INSTALLED when dmdb is absent and returns controlled DRIVER_UNAVAILABLE errors', async () => {
    const adapter = new DmdbAdapter(makeConfig(null), defaultDmdbModuleLoader);
    const caps = await adapter.getCapabilities();

    expect(caps.dialect).toBe('dmdb');
    expect(caps.available).toBe(false);
    expect(caps.reasonCode).toBe('DRIVER_NOT_INSTALLED');
    expect(caps.reasonMessageKey).toBe('dialect.reason.DRIVER_NOT_INSTALLED');
    expect(caps.supports.serverSideCancel).toBe(false);

    await expect(adapter.createPool(baseConnConfig)).rejects.toMatchObject({
      code: 'DRIVER_UNAVAILABLE',
    });

    const testRes = await adapter.testConnection(baseConnConfig);
    expect(testRes.ok).toBe(false);
    expect(testRes.errorCode).toBe('DRIVER_UNAVAILABLE');
  });

  it('reports DRIVER_LOAD_FAILED when DMDB_MODULE_PATH points to an invalid module export', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'abi-dmdb-bad-'));
    tempDirs.push(dir);
    const badPath = join(dir, 'bad-dmdb.mjs');
    writeFileSync(badPath, 'export default { notADriver: true };\n', 'utf8');

    const adapter = new DmdbAdapter(makeConfig(badPath), defaultDmdbModuleLoader);
    const caps = await adapter.getCapabilities();
    expect(caps.available).toBe(false);
    expect(caps.reasonCode).toBe('DRIVER_LOAD_FAILED');
  });

  it('builds pool connection strings with strictly allowlisted URLSearchParams and rejects host injection', () => {
    const attrs = buildDmdbPoolAttributes(baseConnConfig);
    const url = new URL(attrs.connectString);
    expect(url.protocol).toBe('dm:');
    expect(url.hostname).toBe('10.0.0.50');
    expect(url.port).toBe('5236');
    expect(url.username).toBe('biz_ro');
    expect(url.password).toBe('secret-dm-password');

    const keys = Array.from(url.searchParams.keys()).sort();
    expect(keys).toEqual([
      'connectTimeout',
      'escapeProcess',
      'injectArray',
      'loginEncrypt',
      'schema',
      'socketTimeout',
    ]);
    expect(url.searchParams.get('schema')).toBe('BIZ_OWNER');
    expect(url.searchParams.get('escapeProcess')).toBe('false');
    expect(url.searchParams.get('injectArray')).toBe('false');
    expect(url.searchParams.get('loginEncrypt')).toBe('true');
    expect(attrs.poolAlias).toMatch(/^external_dmdb_[0-9a-f]{32}$/);

    const second = buildDmdbPoolAttributes(baseConnConfig);
    expect(second.poolAlias).not.toBe(attrs.poolAlias);

    const eph = buildDmdbEphemeralAttributes({ ...baseConnConfig, defaultSchema: null });
    expect(eph.connectString).toBe('10.0.0.50:5236');
    expect(eph.schema).toBeUndefined();
    expect(eph.escapeProcess).toBe(false);
    expect(eph.injectArray).toBe(false);

    for (const badHost of ['evil@10.0.0.1', '10.0.0.1?ssl=false', '10.0.0.1#x', '10.0.0.1/db', '10.0.0.1;x']) {
      expect(() => buildDmdbPoolAttributes({ ...baseConnConfig, host: badHost })).toThrow(
        DialectExecutionError,
      );
    }
  });

  it('configures fetchAsString=[NUMBER, CLOB] and fetchAsBuffer=[BLOB] idempotently', () => {
    const { driver } = createFakeDriver();
    ensureDmdbFetchModes(driver);
    ensureDmdbFetchModes(driver);
    expect(driver.fetchAsString).toEqual([driver.NUMBER, driver.CLOB]);
    expect(driver.fetchAsBuffer).toEqual([driver.BLOB]);
  });

  it('executes DM8 queries with SET TRANSACTION READ ONLY, appearance-order :1 params, maxRows+1 truncation, and exact string preservation', async () => {
    const { driver, conn, executeCalls } = createFakeDriver();
    const loader: DmdbModuleLoader = vi.fn(async () => ({ ok: true as const, driver }));
    const adapter = new DmdbAdapter(makeConfig('/opt/dmdb/index.mjs'), loader);

    const caps = await adapter.getCapabilities();
    expect(caps.available).toBe(true);
    expect(caps.supports.serverSideCancel).toBe(false);
    expect(loader).toHaveBeenCalledWith('/opt/dmdb/index.mjs');

    const pool = await adapter.createPool(baseConnConfig);
    const result = await adapter.executeQuery(pool, {
      sql: 'SELECT AMOUNT, BIG_ID, NOTE FROM ORDERS WHERE STATUS = :status AND FLAG = :flag OR STATUS = :status',
      params: { status: 'paid', flag: 'Y' },
      maxRows: 2,
      timeoutMs: 5_000,
    });

    expect(executeCalls[0]?.sql).toBe('SET TRANSACTION READ ONLY');
    expect(executeCalls[1]?.sql).toBe(
      'SELECT AMOUNT, BIG_ID, NOTE FROM ORDERS WHERE STATUS = :1 AND FLAG = :2 OR STATUS = :3',
    );
    expect(executeCalls[1]?.params).toEqual(['paid', 'Y', 'paid']);
    expect(executeCalls[1]?.options).toMatchObject({
      outFormat: driver.OUT_FORMAT_OBJECT,
      extendedMetaData: true,
      maxRows: 3,
    });
    expect(executeCalls[2]?.sql).toBe('ROLLBACK');

    expect(result.truncated).toBe(true);
    expect(result.rows).toHaveLength(2);
    expect(result.columns.map((c) => c.logicalType)).toEqual(['decimal', 'bigint', 'string']);
    expect(result.rows[0]).toEqual(['12345678901234567890.1234', '9007199254740993', 'row-1']);
    expect(conn.release).toHaveBeenCalledTimes(1);
    expect(conn.close).not.toHaveBeenCalled();

    // Static policy blocks dangerous DM8 calls before touching driver.
    const beforeLen = executeCalls.length;
    await expect(
      adapter.executeQuery(pool, {
        sql: 'SELECT DBMS_SQL.OPEN_CURSOR() FROM DUAL',
        maxRows: 10,
        timeoutMs: 5_000,
      }),
    ).rejects.toMatchObject({ code: 'READ_ONLY_VIOLATION' });
    expect(executeCalls).toHaveLength(beforeLen);
  });

  it('tolerates unsupported SET TRANSACTION READ ONLY and cancels in-flight queries via conn.close()', async () => {
    const controller = new AbortController();
    const nonSafeInt = 2 ** 54;
    const { driver, conn } = createFakeDriver();
    conn.execute = vi.fn(async (sql) => {
      if (/^SET TRANSACTION READ ONLY$/i.test(sql)) {
        throw new Error('Syntax not supported in current mode');
      }
      if (/SLOW_WAIT/i.test(sql)) {
        return new Promise<DmdbExecuteResult>((_resolve, reject) => {
          controller.signal.addEventListener('abort', () => reject(new Error('socket closed')), {
            once: true,
          });
        });
      }
      return {
        metaData: [{ name: 'VAL', dbTypeName: 'NUMBER' }],
        rows: [{ VAL: nonSafeInt }], // non-safe-integer number fallback -> string
      };
    });
    const loader: DmdbModuleLoader = async () => ({ ok: true as const, driver });
    const adapter = new DmdbAdapter(makeConfig(null), loader);
    const pool = await adapter.createPool(baseConnConfig);

    const okRes = await adapter.executeQuery(pool, {
      sql: 'SELECT 1 AS VAL FROM DUAL',
      maxRows: 5,
      timeoutMs: 5_000,
    });
    expect(okRes.rows[0]?.[0]).toBe(String(nonSafeInt));

    const pending = adapter.executeQuery(pool, {
      sql: 'SELECT SLOW_WAIT FROM DUAL',
      maxRows: 5,
      timeoutMs: 10_000,
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 20);
    await expect(pending).rejects.toMatchObject({ code: 'QUERY_CANCELLED' });
    expect(conn.close).toHaveBeenCalledTimes(1);
    expect(conn.release).toHaveBeenCalledTimes(1); // only from the first successful query
  });

  it('introspects DM8 owner schema while excluding system owners', async () => {
    const { driver, conn } = createFakeDriver();
    conn.execute = vi.fn(async (sql) => {
      if (/FROM ALL_OBJECTS/i.test(sql)) {
        return { rows: [{ NAME: 'ORDERS', OBJECT_TYPE: 'TABLE' }] };
      }
      if (/FROM ALL_TAB_COLUMNS/i.test(sql)) {
        return {
          rows: [
            { TABLE_NAME: 'ORDERS', NAME: 'ID', DATA_TYPE: 'BIGINT', IS_NULLABLE: 'N' },
            { TABLE_NAME: 'ORDERS', NAME: 'CUSTOMER_PHONE', DATA_TYPE: 'VARCHAR2', IS_NULLABLE: 'Y' },
            { TABLE_NAME: 'ORDERS', NAME: 'AMOUNT', DATA_TYPE: 'NUMBER', IS_NULLABLE: 'N' },
          ],
        };
      }
      if (/FROM ALL_COL_COMMENTS/i.test(sql)) {
        return {
          rows: [{ TABLE_NAME: 'ORDERS', COLUMN_NAME: 'AMOUNT', COMMENTS: 'Order amount' }],
        };
      }
      if (/FROM ALL_CONSTRAINTS/i.test(sql)) {
        return { rows: [{ TABLE_NAME: 'ORDERS', COLUMN_NAME: 'ID' }] };
      }
      return { rows: [] };
    });
    const loader: DmdbModuleLoader = async () => ({ ok: true as const, driver });
    const adapter = new DmdbAdapter(makeConfig(null), loader);
    const pool = await adapter.createPool(baseConnConfig);

    const snapshot = await adapter.introspectSchema(pool, baseConnConfig);
    expect(snapshot.truncated).toBe(false);
    expect(snapshot.tables).toHaveLength(1);
    expect(snapshot.tables[0]?.primaryKey).toEqual(['ID']);
    expect(snapshot.tables[0]?.columns.find((c) => c.name === 'AMOUNT')?.comment).toBe('Order amount');
    expect(snapshot.tables[0]?.columns.find((c) => c.name === 'CUSTOMER_PHONE')?.isSensitive).toBe(true);

    // System owner yields empty snapshot without querying dictionary tables.
    const sysSnap = await adapter.introspectSchema(pool, {
      ...baseConnConfig,
      defaultSchema: 'SYS',
    });
    expect(sysSnap.tables).toEqual([]);
  });
});
