import mssql from 'mssql';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AppConfig } from '../../src/core/config/app-config.js';
import type { DialectConnectionConfig } from '../../src/data/dialects/dialect-adapter.js';
import { DialectRegistryService } from '../../src/data/dialects/dialect-registry.service.js';
import {
  MssqlAdapter,
  buildMssqlConfig,
} from '../../src/data/dialects/mssql/mssql.adapter.js';
import { ExternalPoolManagerService } from '../../src/data/pool-manager/external-pool-manager.service.js';
import {
  startEphemeralMssql2022,
  type EphemeralMssqlHandle,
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

describe('SQL Server 2022 real business adapter integration', () => {
  let mssqlHandle: EphemeralMssqlHandle;
  let adapter: MssqlAdapter;
  let poolManager: ExternalPoolManagerService;
  let connConfig: DialectConnectionConfig;

  const database = 'biz_mssql';

  beforeAll(async () => {
    mssqlHandle = startEphemeralMssql2022();

    const masterPool = new mssql.ConnectionPool({
      server: mssqlHandle.host,
      port: mssqlHandle.port,
      database: 'master',
      user: 'sa',
      password: mssqlHandle.saPassword,
      options: { encrypt: true, trustServerCertificate: true, useUTC: true },
      connectionTimeout: 15_000,
      requestTimeout: 30_000,
    });
    await masterPool.connect();
    try {
      await masterPool.request().batch(`CREATE DATABASE [${database}];`);
    } finally {
      await masterPool.close();
    }

    const bizPool = new mssql.ConnectionPool({
      server: mssqlHandle.host,
      port: mssqlHandle.port,
      database,
      user: 'sa',
      password: mssqlHandle.saPassword,
      options: { encrypt: true, trustServerCertificate: true, useUTC: true },
      connectionTimeout: 15_000,
      requestTimeout: 30_000,
    });
    await bizPool.connect();
    try {
      await bizPool.request().batch(`
        CREATE SCHEMA sales;
      `);
      await bizPool.request().batch(`
        CREATE TABLE dbo.orders (
          id BIGINT PRIMARY KEY,
          customer_phone NVARCHAR(32) NOT NULL,
          status NVARCHAR(32) NOT NULL,
          amount DECIMAL(38, 10) NOT NULL,
          created_date DATE NOT NULL
        );

        EXEC sys.sp_addextendedproperty
          @name = N'MS_Description',
          @value = N'Exact 38-digit order amount',
          @level0type = N'SCHEMA', @level0name = N'dbo',
          @level1type = N'TABLE', @level1name = N'orders',
          @level2type = N'COLUMN', @level2name = N'amount';

        CREATE TABLE sales.ledger (
          id INT PRIMARY KEY,
          big_pos BIGINT NOT NULL,
          big_neg BIGINT NOT NULL,
          num_38 NUMERIC(38, 4) NOT NULL,
          money_max MONEY NOT NULL,
          money_min MONEY NOT NULL,
          small_neg SMALLMONEY NOT NULL
        );

        CREATE TABLE dbo.side_effects (
          id INT IDENTITY(1,1) PRIMARY KEY,
          note NVARCHAR(64) NOT NULL
        );

        INSERT INTO dbo.orders (id, customer_phone, status, amount, created_date) VALUES
          (9007199254740993, N'13800138000', N'paid', 9999999999999999999999999999.1234567891, '2026-01-15'),
          (9007199254740994, N'13900139000', N'paid', 0.0000000001, '2026-01-16'),
          (9007199254740995, N'13700137000', N'cancelled', 99.9500000000, '2026-01-17'),
          (9007199254740996, N'13600136000', N'paid', 1234.5000000000, '2026-01-18');

        INSERT INTO sales.ledger (id, big_pos, big_neg, num_38, money_max, money_min, small_neg) VALUES
          (1, 9223372036854775807, -9223372036854775808, 123456789012345678901234567890.1234, 922337203685477.5807, -922337203685477.5808, -214748.3648);
      `);
    } finally {
      await bizPool.close();
    }

    adapter = new MssqlAdapter();
    const registry = new DialectRegistryService(makeAppConfig(), [adapter]);
    poolManager = new ExternalPoolManagerService(registry);
    connConfig = {
      host: mssqlHandle.host,
      port: mssqlHandle.port,
      database,
      defaultSchema: 'dbo',
      username: 'sa',
      password: mssqlHandle.saPassword,
      tlsEnabled: true,
      tlsAllowSelfSigned: true,
      connectTimeoutMs: 15_000,
      poolMax: 1,
    };
  }, 240_000);

  afterAll(async () => {
    await poolManager?.shutdown();
    mssqlHandle?.stop();
  });

  it('sets ApplicationIntent=ReadOnly, tests connection, and sanitizes auth/TLS failures', async () => {
    const built = buildMssqlConfig(connConfig);
    expect(built.options?.readOnlyIntent).toBe(true);

    const ok = await adapter.testConnection(connConfig);
    expect(ok.ok).toBe(true);
    expect(ok.serverVersion).toMatch(/^16\./);
    expect(ok.errorCode).toBeNull();

    const bad = await adapter.testConnection({
      ...connConfig,
      password: 'wrong-mssql-password-never-echo',
    });
    expect(bad.ok).toBe(false);
    expect(bad.errorCode).toBe('AUTH_FAILED');
    expect(bad.errorMessage).not.toContain('wrong-mssql-password-never-echo');

    const badTls = await adapter.testConnection({
      ...connConfig,
      tlsAllowSelfSigned: false,
    });
    expect(badTls.ok).toBe(false);
    expect(badTls.errorCode).toBe('TLS_FAILED');
  });

  it('introspects multiple schemas inside the single target database with comments, PKs, and sensitive hints', async () => {
    const pool = await poolManager.acquirePool('biz-mssql', 'mssql', connConfig);
    const snapshot = await adapter.introspectSchema(pool, connConfig);

    expect(snapshot.truncated).toBe(false);
    const orders = snapshot.tables.find((t) => t.schema === 'dbo' && t.name === 'orders');
    const ledger = snapshot.tables.find((t) => t.schema === 'sales' && t.name === 'ledger');
    expect(orders).toBeDefined();
    expect(ledger).toBeDefined();
    expect(orders?.primaryKey).toEqual(['id']);
    expect(orders?.columns.find((c) => c.name === 'amount')?.logicalType).toBe('decimal');
    expect(orders?.columns.find((c) => c.name === 'amount')?.comment).toBe(
      'Exact 38-digit order amount',
    );
    expect(orders?.columns.find((c) => c.name === 'customer_phone')?.isSensitive).toBe(true);
    expect(ledger?.columns.find((c) => c.name === 'money_max')?.logicalType).toBe('decimal');
    expect(snapshot.tables.some((t) => t.schema === 'sys' || t.schema === 'INFORMATION_SCHEMA')).toBe(
      false,
    );
  });

  it('executes named-param queries, preserves exact 38-digit DECIMAL/MONEY/SMALLMONEY/BIGINT strings, and detects maxRows+1 truncation', async () => {
    const pool = await poolManager.acquirePool('biz-mssql', 'mssql', connConfig);
    const res = await adapter.executeQuery(pool, {
      sql: `
        WITH paid_orders AS (
          SELECT id, amount, created_date, status
            FROM dbo.orders
           WHERE status = :status
        )
        SELECT id, amount, created_date, status
          FROM paid_orders
         WHERE status = :status
         ORDER BY id ASC
      `,
      params: { status: 'paid' },
      maxRows: 2,
      timeoutMs: 10_000,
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
      '9999999999999999999999999999.1234567891',
      '2026-01-15',
      'paid',
    ]);

    const exactRes = await adapter.executeQuery(pool, {
      sql: `
        SELECT big_pos, big_neg, num_38, money_max, money_min, small_neg
          FROM sales.ledger
         WHERE id = :id
      `,
      params: { id: 1 },
      maxRows: 10,
      timeoutMs: 10_000,
    });
    expect(exactRes.truncated).toBe(false);
    expect(exactRes.rows).toEqual([
      [
        '9223372036854775807',
        '-9223372036854775808',
        '123456789012345678901234567890.1234',
        '922337203685477.5807',
        '-922337203685477.5808',
        '-214748.3648',
      ],
    ]);
  });

  it('rejects writes, EXEC, OPENROWSET, lock hints, and 4-part linked server references', async () => {
    const pool = await poolManager.acquirePool('biz-mssql', 'mssql', connConfig);

    for (const badSql of [
      "INSERT INTO dbo.side_effects(note) VALUES (N'evil')",
      'SELECT id FROM dbo.orders; DELETE FROM dbo.side_effects',
      "EXEC sp_executesql N'SELECT 1'",
      "SELECT * FROM OPENROWSET('SQLNCLI', 'Server=x;', 'SELECT 1')",
      'SELECT id FROM dbo.orders WITH (UPDLOCK)',
      'SELECT id FROM linked_srv.other_db.dbo.orders',
      'SELECT id FROM [linked_srv].[other_db].[dbo].[orders]',
    ]) {
      await expect(
        adapter.executeQuery(pool, {
          sql: badSql,
          maxRows: 10,
          timeoutMs: 5_000,
        }),
      ).rejects.toMatchObject({ code: 'READ_ONLY_VIOLATION' });
    }

    const cnt = await adapter.executeQuery(pool, {
      sql: 'SELECT COUNT(*) AS cnt FROM dbo.side_effects',
      maxRows: 5,
      timeoutMs: 5_000,
    });
    expect(String(cnt.rows[0]?.[0])).toBe('0');
  });

  it('enforces request timeout and keeps the single-connection pool healthy', async () => {
    const pool = await poolManager.acquirePool('biz-mssql', 'mssql', connConfig);
    const startedAt = Date.now();
    const slowSql = `
      SELECT COUNT_BIG(a.object_id + b.object_id) AS c
        FROM sys.all_columns a
       CROSS JOIN sys.all_columns b
       WHERE CHECKSUM(a.name, b.name) = 1
    `;
    await expect(
      adapter.executeQuery(pool, {
        sql: slowSql,
        maxRows: 1,
        timeoutMs: 1_000,
      }),
    ).rejects.toMatchObject({ code: 'TIMEOUT' });
    expect(Date.now() - startedAt).toBeLessThan(15_000);

    // Confirm SET ROWCOUNT was reset and pool remains usable.
    const followUp = await adapter.executeQuery(pool, {
      sql: 'SELECT id FROM dbo.orders ORDER BY id ASC',
      maxRows: 10,
      timeoutMs: 10_000,
    });
    expect(followUp.rows).toHaveLength(4);
    expect(followUp.truncated).toBe(false);
  });

  it('cancels in-flight query via request.cancel() (TDS Attention) and does not leak SET ROWCOUNT on poolMax=1', async () => {
    const pool = await poolManager.acquirePool('biz-mssql', 'mssql', connConfig);
    const controller = new AbortController();
    const startedAt = Date.now();

    const queryPromise = adapter.executeQuery(pool, {
      sql: `
        SELECT COUNT_BIG(a.object_id + b.object_id) AS c
          FROM sys.all_columns a
         CROSS JOIN sys.all_columns b
         WHERE CHECKSUM(a.name, b.name) = 1
      `,
      maxRows: 1,
      timeoutMs: 30_000,
      signal: controller.signal,
    });

    setTimeout(() => controller.abort(), 350);

    await expect(queryPromise).rejects.toMatchObject({ code: 'QUERY_CANCELLED' });
    expect(Date.now() - startedAt).toBeLessThan(15_000);

    // CRITICAL: verify SET ROWCOUNT 2 from the cancelled query did NOT persist on the pooled connection!
    const afterCancel = await adapter.executeQuery(pool, {
      sql: 'SELECT id FROM dbo.orders ORDER BY id ASC',
      maxRows: 10,
      timeoutMs: 10_000,
    });
    expect(afterCancel.rows).toHaveLength(4);
    expect(afterCancel.truncated).toBe(false);
  });

  it('invalidates and drains the pool cleanly', async () => {
    await poolManager.acquirePool('biz-mssql-drain', 'mssql', connConfig);
    expect(poolManager.getActivePoolCount('biz-mssql-drain')).toBe(1);
    await poolManager.invalidateDataSource('biz-mssql-drain');
    expect(poolManager.getActivePoolCount('biz-mssql-drain')).toBe(0);
  });
});
