import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  applyMigrations,
  getMigrationStatus,
  loadMigrationFiles,
  MigrationIntegrityError,
} from '../../src/core/database/migration-runner.js';
import { PlatformDatabaseService } from '../../src/core/database/platform-database.service.js';

const { Pool } = pg;
const TEST_DB_URL = process.env.ABI_TEST_DB_URL?.trim();
if (!TEST_DB_URL) {
  throw new Error(
    'ABI_TEST_DB_URL must be explicitly set to an isolated PostgreSQL 18 test database (never falls back to abi_dev).',
  );
}
const DB_URL: string = TEST_DB_URL;

const API_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const MIGRATIONS_DIR = resolve(API_ROOT, 'src/core/database/migrations');

function runMigrateCli(
  args: string[],
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const distCli = resolve(API_ROOT, 'dist/core/database/migrate-cli.js');
  const command = existsSync(distCli) ? process.execPath : 'pnpm';
  const cmdArgs = existsSync(distCli)
    ? [distCli, ...args]
    : ['exec', 'tsx', 'src/core/database/migrate-cli.ts', ...args];

  const childEnv: NodeJS.ProcessEnv = { ...process.env, NODE_ENV: 'test', PLATFORM_DB_URL: DB_URL };
  delete childEnv.POSTGRES_HOST;
  delete childEnv.POSTGRES_PORT;
  delete childEnv.POSTGRES_DB;
  delete childEnv.POSTGRES_USER;
  delete childEnv.POSTGRES_PASSWORD;
  delete childEnv.POSTGRES_PASSWORD_FILE;

  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, cmdArgs, {
      cwd: API_ROOT,
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', reject);
    child.on('exit', (code) => resolvePromise({ code, stdout, stderr }));
  });
}

describe('PostgreSQL 18 platform database & migrations', () => {
  let pool: pg.Pool;

  beforeAll(() => {
    pool = new Pool({ connectionString: DB_URL, max: 6 });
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

    const storageDir = mkdtempSync(join(tmpdir(), 'abi-int-storage-'));
    const dbService = new PlatformDatabaseService({
      nodeEnv: 'test',
      port: 3400,
      host: '127.0.0.1',
      platformDbUrl: DB_URL,
      platformDbPoolMax: 4,
      jwtSecret: 'x'.repeat(32),
      dataSourceSecretKey: Buffer.alloc(32, 2).toString('base64'),
      bootstrapAdminToken: null,
      accessTokenTtlSeconds: 900,
      authRateLimitEnabled: true,
      authRateLimitWindowSeconds: 300,
      authRateLimitMaxAttempts: 10,
      storagePath: storageDir,
      sandboxStatus: 'placeholder',
      modelConfigured: false,
    });
    await dbService.onModuleInit();
    try {
      const ping = await dbService.ping();
      expect(ping).toEqual({ ok: true, majorVersion: 18 });
    } finally {
      await dbService.onModuleDestroy();
      rmSync(storageDir, { recursive: true, force: true });
    }
  });

  it('serializes two concurrent migrate-cli OS processes with advisory lock', async () => {
    const expectedCount = loadMigrationFiles(MIGRATIONS_DIR).length;
    await pool.query('DROP TABLE IF EXISTS abi_schema_migrations');
    try {
      const [a, b] = await Promise.all([runMigrateCli(['apply']), runMigrateCli(['apply'])]);
      expect(a.code).toBe(0);
      expect(b.code).toBe(0);

      const reportA = JSON.parse(a.stdout) as { appliedNow: string[] };
      const reportB = JSON.parse(b.stdout) as { appliedNow: string[] };
      expect(reportA.appliedNow.length + reportB.appliedNow.length).toBe(expectedCount);

      const status = await getMigrationStatus(pool, MIGRATIONS_DIR);
      expect(status.applied).toHaveLength(expectedCount);
      expect(status.pending).toEqual([]);
      expect(status.mismatches).toEqual([]);
    } finally {
      await applyMigrations(pool, MIGRATIONS_DIR);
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
      const poolA = new Pool({ connectionString: DB_URL, max: 2 });
      const poolB = new Pool({ connectionString: DB_URL, max: 2 });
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
