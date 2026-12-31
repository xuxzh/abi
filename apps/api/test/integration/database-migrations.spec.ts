import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  applyMigrations,
  getMigrationStatus,
  MigrationIntegrityError,
} from '../../src/core/database/migration-runner.js';
import { PlatformDatabaseService } from '../../src/core/database/platform-database.service.js';

const { Pool } = pg;
const TEST_DB_URL =
  process.env.ABI_TEST_DB_URL ?? 'postgresql://abi_dev:abi_dev_local_password@127.0.0.1:55400/abi_dev';
const MIGRATIONS_DIR = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../src/core/database/migrations',
);

describe('PostgreSQL 18 platform database & migrations', () => {
  let pool: pg.Pool;

  beforeAll(() => {
    pool = new Pool({ connectionString: TEST_DB_URL, max: 6 });
  });

  afterAll(async () => {
    await pool.end();
  });

  it('applies migrations idempotently, enforces least privilege, and validates health', async () => {
    const first = await applyMigrations(pool, MIGRATIONS_DIR);
    expect(first.appliedNow.every((name) => name.endsWith('.sql'))).toBe(true);

    const second = await applyMigrations(pool, MIGRATIONS_DIR);
    expect(second.appliedNow).toEqual([]);
    expect(second.skippedCount).toBeGreaterThanOrEqual(1);

    const status = await getMigrationStatus(pool, MIGRATIONS_DIR);
    expect(status.pending).toEqual([]);
    expect(status.mismatches).toEqual([]);

    const roleCheck = await pool.query<{
      rolsuper: boolean;
      rolcreatedb: boolean;
      rolcreaterole: boolean;
    }>(
      `SELECT rolsuper, rolcreatedb, rolcreaterole FROM pg_roles WHERE rolname = current_user`,
    );
    expect(roleCheck.rows[0]).toEqual({
      rolsuper: false,
      rolcreatedb: false,
      rolcreaterole: false,
    });

    const dbService = new PlatformDatabaseService({
      nodeEnv: 'test',
      port: 3400,
      host: '127.0.0.1',
      platformDbUrl: TEST_DB_URL,
      platformDbPoolMax: 4,
      jwtSecret: 'x'.repeat(32),
      dataSourceSecretKey: Buffer.alloc(32, 2).toString('base64'),
      storagePath: '/tmp/abi-int-test-storage',
      sandboxStatus: 'placeholder',
      modelConfigured: false,
    });
    await dbService.onModuleInit();
    try {
      const ping = await dbService.ping();
      expect(ping).toEqual({ ok: true, majorVersion: 18 });
    } finally {
      await dbService.onModuleDestroy();
    }
  });

  it('serializes concurrent migration runners with advisory lock', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'abi-mig-conc-'));
    const tableName = `abi_conc_probe_${Date.now()}`;
    try {
      writeFileSync(
        join(tempDir, '0001_init.sql'),
        `CREATE TABLE ${tableName} (id INT PRIMARY KEY);\nSELECT pg_sleep(0.3);\nINSERT INTO ${tableName} (id) VALUES (1);`,
      );
      const poolA = new Pool({ connectionString: TEST_DB_URL, max: 2 });
      const poolB = new Pool({ connectionString: TEST_DB_URL, max: 2 });
      try {
        await pool.query('DROP TABLE IF EXISTS abi_schema_migrations');
        const [a, b] = await Promise.all([
          applyMigrations(poolA, tempDir, { lockWaitMs: 5_000, pollIntervalMs: 50 }),
          applyMigrations(poolB, tempDir, { lockWaitMs: 5_000, pollIntervalMs: 50 }),
        ]);
        expect(a.appliedNow.length + b.appliedNow.length).toBe(1);
        const rows = await pool.query<{ count: string }>(`SELECT count(*)::text AS count FROM ${tableName}`);
        expect(rows.rows[0]?.count).toBe('1');
      } finally {
        await pool.query(`DROP TABLE IF EXISTS ${tableName}`);
        await pool.query('DROP TABLE IF EXISTS abi_schema_migrations');
        await applyMigrations(pool, MIGRATIONS_DIR);
        await poolA.end();
        await poolB.end();
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('rolls back a failing migration and rejects tampered checksums', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'abi-mig-fail-'));
    const probeTable = `abi_rollback_probe_${Date.now()}`;
    try {
      writeFileSync(
        join(tempDir, '0001_init.sql'),
        `CREATE TABLE ${probeTable} (id INT PRIMARY KEY);\nSELECT 1 / 0;`,
      );
      await pool.query('DROP TABLE IF EXISTS abi_schema_migrations');
      await expect(applyMigrations(pool, tempDir)).rejects.toThrow();

      const exists = await pool.query<{ exists: boolean }>(
        `SELECT to_regclass('public.${probeTable}') IS NOT NULL AS exists`,
      );
      expect(exists.rows[0]?.exists).toBe(false);

      // Verify checksum tamper detection
      writeFileSync(join(tempDir, '0001_init.sql'), `CREATE TABLE ${probeTable} (id INT PRIMARY KEY);`);
      await applyMigrations(pool, tempDir);
      writeFileSync(
        join(tempDir, '0001_init.sql'),
        `CREATE TABLE ${probeTable} (id INT PRIMARY KEY, extra TEXT);`,
      );
      await expect(applyMigrations(pool, tempDir)).rejects.toBeInstanceOf(MigrationIntegrityError);
    } finally {
      await pool.query(`DROP TABLE IF EXISTS ${probeTable}`);
      await pool.query('DROP TABLE IF EXISTS abi_schema_migrations');
      await applyMigrations(pool, MIGRATIONS_DIR);
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
