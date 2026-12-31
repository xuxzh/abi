import { createConnection } from 'mysql2/promise';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AppConfig } from '../../src/core/config/app-config.js';
import type { DialectConnectionConfig } from '../../src/data/dialects/dialect-adapter.js';
import { DialectRegistryService } from '../../src/data/dialects/dialect-registry.service.js';
import {
  MysqlAdapter,
  type MysqlManagedPool,
} from '../../src/data/dialects/mysql/mysql.adapter.js';
import { ExternalPoolManagerService } from '../../src/data/pool-manager/external-pool-manager.service.js';
import {
  startEphemeralMysql8,
  type EphemeralMysqlHandle,
} from './ephemeral-containers.js';

function makeAppConfig(): AppConfig {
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
    dmdbModulePath: null,
  };
}

describe('MySQL 8.4 real business adapter integration', () => {
  let mysqlHandle: EphemeralMysqlHandle;
  let adapter: MysqlAdapter;
  let poolManager: ExternalPoolManagerService;
  let connConfig: DialectConnectionConfig;

  beforeAll(async () => {
    mysqlHandle = startEphemeralMysql8();
    const admin = await createConnection({
      host: mysqlHandle.host,
      port: mysqlHandle.port,
      database: mysqlHandle.database,
      user: 'root',
      password: mysqlHandle.rootPassword,
      multipleStatements: true,
      ssl: { rejectUnauthorized: false },
    });
    try {
      await admin.query(`
        CREATE TABLE orders (
          id BIGINT PRIMARY KEY,
          customer_phone VARCHAR(32) NOT NULL COMMENT 'Customer phone',
          status VARCHAR(32) NOT NULL,
          amount DECIMAL(30, 8) NOT NULL COMMENT 'Exact order amount',
          is_vip TINYINT(1) NOT NULL DEFAULT 0,
          created_date DATE NOT NULL
        );

        CREATE TABLE side_effects (
          id INT AUTO_INCREMENT PRIMARY KEY,
          note VARCHAR(64) NOT NULL
        );

        CREATE TABLE big_nums (
          id INT PRIMARY KEY,
          signed_big BIGINT NOT NULL,
          unsigned_big BIGINT UNSIGNED NOT NULL
        );

        INSERT INTO orders (id, customer_phone, status, amount, is_vip, created_date) VALUES
          (9007199254740993, '13800138000', 'paid', 12345678901234567890.12345678, 1, '2026-01-15'),
          (9007199254740994, '13900139000', 'paid', 0.00000001, 0, '2026-01-16'),
          (9007199254740995, '13700137000', 'cancelled', 99.95000000, 0, '2026-01-17'),
          (9007199254740996, '13600136000', 'paid', 1000.00000000, 1, '2026-01-18');

        INSERT INTO big_nums (id, signed_big, unsigned_big) VALUES
          (1, 9223372036854775807, 18446744073709551615);
      `);
      await admin.query(`
        CREATE FUNCTION evil_write(p_note VARCHAR(64)) RETURNS INT
        MODIFIES SQL DATA
        BEGIN
          INSERT INTO side_effects(note) VALUES (p_note);
          RETURN 1;
        END
      `);
    } finally {
      await admin.end();
    }

    adapter = new MysqlAdapter();
    const registry = new DialectRegistryService(makeAppConfig(), [adapter]);
    poolManager = new ExternalPoolManagerService(registry);
    connConfig = {
      host: mysqlHandle.host,
      port: mysqlHandle.port,
      database: mysqlHandle.database,
      defaultSchema: mysqlHandle.database,
      username: mysqlHandle.user,
      password: mysqlHandle.password,
      tlsEnabled: true,
      tlsAllowSelfSigned: true,
      connectTimeoutMs: 5_000,
      poolMax: 3,
    };
  });

  afterAll(async () => {
    await poolManager?.shutdown();
    mysqlHandle?.stop();
  });

  it('tests connection successfully and reports sanitized auth failures', async () => {
    const ok = await adapter.testConnection(connConfig);
    expect(ok.ok).toBe(true);
    expect(ok.serverVersion).toMatch(/^8\.4/);
    expect(ok.errorCode).toBeNull();

    const bad = await adapter.testConnection({
      ...connConfig,
      password: 'wrong-mysql-password-never-echo',
    });
    expect(bad.ok).toBe(false);
    expect(bad.errorCode).toBe('AUTH_FAILED');
    expect(bad.errorMessage).not.toContain('wrong-mysql-password-never-echo');

    const badTls = await adapter.testConnection({
      ...connConfig,
      tlsAllowSelfSigned: false,
    });
    expect(badTls.ok).toBe(false);
    expect(badTls.errorCode).toBe('TLS_FAILED');
  });

  it('introspects MySQL schema metadata with PKs, comments, logical types, and sensitive hints', async () => {
    const pool = await poolManager.acquirePool('biz-mysql', 'mysql', connConfig);
    const snapshot = await adapter.introspectSchema(pool, connConfig);

    expect(snapshot.truncated).toBe(false);
    const orders = snapshot.tables.find((t) => t.name === 'orders');
    expect(orders).toBeDefined();
    expect(orders?.schema).toBe(mysqlHandle.database);
    expect(orders?.primaryKey).toEqual(['id']);
    expect(orders?.columns.find((c) => c.name === 'amount')?.logicalType).toBe('decimal');
    expect(orders?.columns.find((c) => c.name === 'amount')?.comment).toBe('Exact order amount');
    expect(orders?.columns.find((c) => c.name === 'customer_phone')?.isSensitive).toBe(true);
    expect(orders?.columns.find((c) => c.name === 'is_vip')?.logicalType).toBe('boolean');
  });

  it('executes named-param queries, preserves exact DECIMAL/BIGINT strings, and probes maxRows+1 truncation', async () => {
    const pool = await poolManager.acquirePool('biz-mysql', 'mysql', connConfig);
    const res = await adapter.executeQuery(pool, {
      sql: `
        SELECT id, amount, created_date, status
          FROM orders
         WHERE status = :status
         ORDER BY id ASC
      `,
      params: { status: 'paid' },
      maxRows: 2,
      timeoutMs: 5_000,
    });

    expect(res.truncated).toBe(true);
    expect(res.rows).toHaveLength(2);
    expect(res.columns.map((c) => c.logicalType)).toEqual([
      'bigint',
      'decimal',
      'date',
      'string',
    ]);
    expect(res.rows[0]).toEqual([
      '9007199254740993',
      '12345678901234567890.12345678',
      '2026-01-15',
      'paid',
    ]);

    const bigRes = await adapter.executeQuery(pool, {
      sql: 'SELECT signed_big, unsigned_big FROM big_nums WHERE id = 1',
      maxRows: 5,
      timeoutMs: 5_000,
    });
    expect(bigRes.rows).toEqual([['9223372036854775807', '18446744073709551615']]);
  });

  it('enforces multipleStatements=false, disables LOCAL INFILE, and blocks static and read-only-tx writes', async () => {
    const pool = (await poolManager.acquirePool(
      'biz-mysql',
      'mysql',
      connConfig,
    )) as MysqlManagedPool;

    // Verify driver flags enforce multipleStatements=false and LOCAL_FILES disabled.
    expect(pool.connectionOptions.multipleStatements).toBe(false);
    expect(pool.connectionOptions.flags).toContain('-LOCAL_FILES');

    // Static write & stacked statements rejected
    await expect(
      adapter.executeQuery(pool, {
        sql: "INSERT INTO side_effects(note) VALUES ('static')",
        maxRows: 10,
        timeoutMs: 5_000,
      }),
    ).rejects.toMatchObject({ code: 'READ_ONLY_VIOLATION' });

    await expect(
      adapter.executeQuery(pool, {
        sql: "SELECT 1; DELETE FROM side_effects",
        maxRows: 10,
        timeoutMs: 5_000,
      }),
    ).rejects.toMatchObject({ code: 'READ_ONLY_VIOLATION' });

    // Even with a write-capable DB account, START TRANSACTION READ ONLY blocks evil_write()!
    await expect(
      adapter.executeQuery(pool, {
        sql: "SELECT evil_write('via-fn') AS r",
        maxRows: 10,
        timeoutMs: 5_000,
      }),
    ).rejects.toMatchObject({ code: 'READ_ONLY_VIOLATION' });

    const countRes = await adapter.executeQuery(pool, {
      sql: 'SELECT COUNT(*) AS cnt FROM side_effects',
      maxRows: 10,
      timeoutMs: 5_000,
    });
    expect(String(countRes.rows[0]?.[0])).toBe('0');

    // Confirm raw connection also rejects multi-statements and LOCAL INFILE.
    const rawConn = await pool.pool.getConnection();
    try {
      await expect(rawConn.query('SELECT 1; SELECT 2')).rejects.toThrow();
      await expect(
        rawConn.query("LOAD DATA LOCAL INFILE '/etc/passwd' INTO TABLE side_effects"),
      ).rejects.toThrow();
    } finally {
      rawConn.release();
    }
  });

  it('aborts slow SELECT via MAX_EXECUTION_TIME timeout and keeps pool healthy', async () => {
    const pool = await poolManager.acquirePool('biz-mysql', 'mysql', connConfig);
    const startedAt = Date.now();
    // Recursive CTE cross join produces sustained CPU work interruptible by MAX_EXECUTION_TIME.
    await expect(
      adapter.executeQuery(pool, {
        sql: `
          WITH RECURSIVE seq(n) AS (
            SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 900
          )
          SELECT COUNT(*) AS c FROM seq a CROSS JOIN seq b CROSS JOIN seq c
        `,
        maxRows: 10,
        timeoutMs: 1_000,
      }),
    ).rejects.toMatchObject({ code: 'TIMEOUT' });
    expect(Date.now() - startedAt).toBeLessThan(8_000);

    const ok = await adapter.executeQuery(pool, {
      sql: 'SELECT 1 AS ok',
      maxRows: 1,
      timeoutMs: 5_000,
    });
    expect(ok.rows).toEqual([[1]]);
  });

  it('cancels in-flight query via AbortSignal + KILL QUERY, destroys damaged connection, and settles cleanly', async () => {
    const pool = (await poolManager.acquirePool(
      'biz-mysql',
      'mysql',
      connConfig,
    )) as MysqlManagedPool;

    // Warm one pooled connection and record its threadId.
    const probeConn = await pool.pool.getConnection();
    const originalThreadId = probeConn.threadId;
    probeConn.release();

    const controller = new AbortController();
    const startedAt = Date.now();
    const queryPromise = adapter.executeQuery(pool, {
      sql: `
        WITH RECURSIVE seq(n) AS (
          SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 900
        )
        SELECT COUNT(*) AS c FROM seq a CROSS JOIN seq b CROSS JOIN seq c
      `,
      maxRows: 10,
      timeoutMs: 30_000,
      signal: controller.signal,
    });

    setTimeout(() => controller.abort(), 350);

    await expect(queryPromise).rejects.toMatchObject({ code: 'QUERY_CANCELLED' });
    expect(Date.now() - startedAt).toBeLessThan(6_000);

    // Ensure the cancelled connection was destroyed rather than returned to the healthy pool.
    const nextConn = await pool.pool.getConnection();
    const nextThreadId = nextConn.threadId;
    nextConn.release();
    expect(nextThreadId).not.toBe(originalThreadId);

    const ok = await adapter.executeQuery(pool, {
      sql: 'SELECT 42 AS answer',
      maxRows: 1,
      timeoutMs: 5_000,
    });
    expect(ok.rows).toEqual([[42]]);
  });

  it('invalidates and drains the pool when config invalidation runs', async () => {
    await poolManager.acquirePool('biz-mysql-drain', 'mysql', connConfig);
    expect(poolManager.getActivePoolCount('biz-mysql-drain')).toBe(1);
    await poolManager.invalidateDataSource('biz-mysql-drain');
    expect(poolManager.getActivePoolCount('biz-mysql-drain')).toBe(0);
  });
});
