import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AppConfig } from '../../src/core/config/app-config.js';
import type { DialectConnectionConfig } from '../../src/data/dialects/dialect-adapter.js';
import { DialectExecutionError } from '../../src/data/dialects/dialect-error.js';
import { DialectRegistryService } from '../../src/data/dialects/dialect-registry.service.js';
import {
  PostgresqlAdapter,
  type PostgresqlManagedPool,
} from '../../src/data/dialects/postgresql/postgresql.adapter.js';
import { ExternalPoolManagerService } from '../../src/data/pool-manager/external-pool-manager.service.js';
import {
  startEphemeralPostgres18,
  type EphemeralPostgresHandle,
} from './ephemeral-containers.js';

const { Client } = pg;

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

describe('PostgreSQL 18 real business adapter integration', () => {
  let pgHandle: EphemeralPostgresHandle;
  let adapter: PostgresqlAdapter;
  let poolManager: ExternalPoolManagerService;
  let connConfig: DialectConnectionConfig;

  beforeAll(async () => {
    pgHandle = startEphemeralPostgres18();
    const admin = new Client({
      host: pgHandle.host,
      port: pgHandle.port,
      database: pgHandle.database,
      user: pgHandle.user,
      password: pgHandle.password,
    });
    await admin.connect();
    try {
      await admin.query(`
        CREATE SCHEMA analytics;
        CREATE TABLE public.orders (
          id bigint PRIMARY KEY,
          customer_email varchar(200) NOT NULL,
          status varchar(32) NOT NULL,
          amount numeric(30, 8) NOT NULL,
          created_date date NOT NULL
        );
        COMMENT ON COLUMN public.orders.amount IS 'Exact order amount';

        CREATE TABLE analytics.metrics (
          metric_key varchar(64) PRIMARY KEY,
          big_counter bigint NOT NULL
        );

        CREATE TABLE public.side_effects (
          id serial PRIMARY KEY,
          note text NOT NULL
        );

        CREATE OR REPLACE FUNCTION public.evil_write(p_note text) RETURNS int AS $$
        BEGIN
          INSERT INTO public.side_effects(note) VALUES (p_note);
          RETURN 1;
        END;
        $$ LANGUAGE plpgsql VOLATILE;

        INSERT INTO public.orders (id, customer_email, status, amount, created_date) VALUES
          (9007199254740993, 'a@example.com', 'paid', '12345678901234567890.12345678', '2026-01-15'),
          (9007199254740994, 'b@example.com', 'paid', '0.00000001', '2026-01-16'),
          (9007199254740995, 'c@example.com', 'cancelled', '99.95000000', '2026-01-17'),
          (9007199254740996, 'd@example.com', 'paid', '1000.00000000', '2026-01-18');

        INSERT INTO analytics.metrics (metric_key, big_counter) VALUES
          ('total_events', 9223372036854775807);
      `);
    } finally {
      await admin.end();
    }

    adapter = new PostgresqlAdapter();
    const registry = new DialectRegistryService(makeAppConfig(), [adapter]);
    poolManager = new ExternalPoolManagerService(registry);
    connConfig = {
      host: pgHandle.host,
      port: pgHandle.port,
      database: pgHandle.database,
      defaultSchema: 'public',
      username: pgHandle.user,
      password: pgHandle.password,
      tlsEnabled: false,
      tlsAllowSelfSigned: false,
      connectTimeoutMs: 5_000,
      poolMax: 3,
    };
  });

  afterAll(async () => {
    await poolManager?.shutdown();
    pgHandle?.stop();
  });

  it('tests connection successfully and reports sanitized auth failures', async () => {
    const ok = await adapter.testConnection(connConfig);
    expect(ok.ok).toBe(true);
    expect(ok.serverVersion).toMatch(/^18/);
    expect(ok.errorCode).toBeNull();

    const bad = await adapter.testConnection({
      ...connConfig,
      password: 'wrong-password-should-never-echo',
    });
    expect(bad.ok).toBe(false);
    expect(bad.errorCode).toBe('AUTH_FAILED');
    expect(bad.errorMessage).not.toContain('wrong-password-should-never-echo');
  });

  it('introspects multi-schema metadata with PKs, comments, logical types, and sensitive hints', async () => {
    const pool = await poolManager.acquirePool('biz-pg', 'postgresql', connConfig);
    const snapshot = await adapter.introspectSchema(pool, connConfig);

    expect(snapshot.truncated).toBe(false);
    const orders = snapshot.tables.find((t) => t.schema === 'public' && t.name === 'orders');
    expect(orders).toBeDefined();
    expect(orders?.primaryKey).toEqual(['id']);
    const amountCol = orders?.columns.find((c) => c.name === 'amount');
    expect(amountCol?.logicalType).toBe('decimal');
    expect(amountCol?.comment).toBe('Exact order amount');
    const emailCol = orders?.columns.find((c) => c.name === 'customer_email');
    expect(emailCol?.isSensitive).toBe(true);

    const metrics = snapshot.tables.find(
      (t) => t.schema === 'analytics' && t.name === 'metrics',
    );
    expect(metrics).toBeDefined();
    expect(metrics?.columns.find((c) => c.name === 'big_counter')?.logicalType).toBe('bigint');
  });

  it('executes named-param queries, preserves exact numeric/int8 strings, and probes maxRows+1 truncation', async () => {
    const pool = await poolManager.acquirePool('biz-pg', 'postgresql', connConfig);
    const res = await adapter.executeQuery(pool, {
      sql: `
        SELECT id, amount, created_date, status
          FROM public.orders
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
    // Exact bigint & numeric strings (no IEEE-754 precision loss!)
    expect(res.rows[0]).toEqual([
      '9007199254740993',
      '12345678901234567890.12345678',
      '2026-01-15',
      'paid',
    ]);
    expect(res.rows[1]).toEqual([
      '9007199254740994',
      '0.00000001',
      '2026-01-16',
      'paid',
    ]);

    const exact = await adapter.executeQuery(pool, {
      sql: 'SELECT id FROM public.orders WHERE status = :status ORDER BY id',
      params: { status: 'paid' },
      maxRows: 3,
      timeoutMs: 5_000,
    });
    expect(exact.truncated).toBe(false);
    expect(exact.rows).toHaveLength(3);
  });

  it('blocks static writes and blocks write-side-effect SELECT functions via READ ONLY transaction', async () => {
    const pool = await poolManager.acquirePool('biz-pg', 'postgresql', connConfig);

    await expect(
      adapter.executeQuery(pool, {
        sql: "INSERT INTO public.side_effects(note) VALUES ('static')",
        maxRows: 10,
        timeoutMs: 5_000,
      }),
    ).rejects.toMatchObject({ code: 'READ_ONLY_VIOLATION' });

    // Even with a write-capable DB role, BEGIN TRANSACTION READ ONLY must block side-effect functions!
    await expect(
      adapter.executeQuery(pool, {
        sql: "SELECT public.evil_write('via-fn') AS r",
        maxRows: 10,
        timeoutMs: 5_000,
      }),
    ).rejects.toMatchObject({ code: 'READ_ONLY_VIOLATION' });

    const countRes = await adapter.executeQuery(pool, {
      sql: 'SELECT COUNT(*) AS cnt FROM public.side_effects',
      maxRows: 10,
      timeoutMs: 5_000,
    });
    expect(countRes.rows[0]?.[0]).toBe('0');
  });

  it('maps PG syntax error position back to the original inner SQL', async () => {
    const pool = await poolManager.acquirePool('biz-pg', 'postgresql', connConfig);
    const badSql = 'SELECT id\n  FROMM public.orders';
    let caught: unknown;
    try {
      await adapter.executeQuery(pool, {
        sql: badSql,
        maxRows: 10,
        timeoutMs: 5_000,
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(DialectExecutionError);
    const err = caught as DialectExecutionError;
    expect(err.code).toBe('QUERY_FAILED');
    expect(err.sqlLocation).toBeDefined();
    // In `SELECT id\n  FROMM public.orders`, PG parses `FROMM` as an alias for `id`,
    // so the syntax error is reported at `public` (line 2, column 9).
    expect(err.sqlLocation?.line).toBe(2);
    expect(err.sqlLocation?.column).toBe(9);
  });

  it('aborts slow queries on statement_timeout and preserves healthy pool', async () => {
    const pool = await poolManager.acquirePool('biz-pg', 'postgresql', connConfig);
    const startedAt = Date.now();
    await expect(
      adapter.executeQuery(pool, {
        sql: 'SELECT COUNT(*) AS n FROM generate_series(1, 500000000) a CROSS JOIN generate_series(1, 10) b',
        maxRows: 10,
        timeoutMs: 1_000,
      }),
    ).rejects.toMatchObject({ code: 'TIMEOUT' });
    expect(Date.now() - startedAt).toBeLessThan(8_000);

    // Pool must remain healthy after timeout
    const check = await adapter.executeQuery(pool, {
      sql: 'SELECT 1 AS ok',
      maxRows: 1,
      timeoutMs: 5_000,
    });
    expect(check.rows).toEqual([[1]]);
  });

  it('cancels in-flight query via AbortSignal + pg_cancel_backend, destroys damaged connection, and settles cleanly', async () => {
    const pool = (await poolManager.acquirePool(
      'biz-pg',
      'postgresql',
      connConfig,
    )) as PostgresqlManagedPool;

    // Warm one pooled backend and record its PID to verify destruction on cancel.
    const probeClient = await pool.pool.connect();
    const backendPid = (probeClient as unknown as { processID: number }).processID;
    probeClient.release();

    const controller = new AbortController();
    const startedAt = Date.now();
    const queryPromise = adapter.executeQuery(pool, {
      sql: 'SELECT COUNT(*) AS n FROM generate_series(1, 500000000) a CROSS JOIN generate_series(1, 100) b',
      maxRows: 10,
      timeoutMs: 30_000,
      signal: controller.signal,
    });

    setTimeout(() => controller.abort(), 350);

    await expect(queryPromise).rejects.toMatchObject({ code: 'QUERY_CANCELLED' });
    expect(Date.now() - startedAt).toBeLessThan(6_000);

    // Confirm the cancelled backend connection was destroyed, not returned to the pool.
    const nextClient = await pool.pool.connect();
    const nextPid = (nextClient as unknown as { processID: number }).processID;
    nextClient.release();
    expect(nextPid).not.toBe(backendPid);

    // Subsequent queries succeed on a fresh healthy connection.
    const ok = await adapter.executeQuery(pool, {
      sql: 'SELECT 42 AS answer',
      maxRows: 1,
      timeoutMs: 5_000,
    });
    expect(ok.rows).toEqual([[42]]);
  });

  it('invalidates and drains the pool when config invalidation runs', async () => {
    await poolManager.acquirePool('biz-pg-drain', 'postgresql', connConfig);
    expect(poolManager.getActivePoolCount('biz-pg-drain')).toBe(1);
    await poolManager.invalidateDataSource('biz-pg-drain');
    expect(poolManager.getActivePoolCount('biz-pg-drain')).toBe(0);
  });
});
