import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  POSTGRES_PLATFORM_MAJOR_VERSION,
  isExpectedPostgresPlatformMajor,
  parsePostgresMajorVersion,
} from '@abi/shared';
import type pg from 'pg';

export const ABI_MIGRATION_ADVISORY_LOCK_KEY = 0x41424901;
const MIGRATION_FILE_PATTERN = /^(\d{4,})_([a-z0-9_]+)\.sql$/;
const LEDGER_TABLE = 'abi_schema_migrations';

export interface MigrationFile {
  readonly version: string;
  readonly name: string;
  readonly filename: string;
  readonly sql: string;
  readonly checksum: string;
}

export interface AppliedMigration {
  readonly version: string;
  readonly name: string;
  readonly checksum: string;
  readonly appliedAt: string;
}

export interface MigrationStatusReport {
  readonly applied: AppliedMigration[];
  readonly pending: Array<{ version: string; name: string; filename: string }>;
  readonly mismatches: Array<{ version: string; reason: 'missing_on_disk' | 'checksum_mismatch' }>;
}

export interface MigrationApplyReport {
  readonly appliedNow: string[];
  readonly skippedCount: number;
}

export class MigrationLockTimeoutError extends Error {
  constructor(waitMs: number) {
    super(`Timed out after ${waitMs}ms waiting for PostgreSQL migration advisory lock`);
    this.name = 'MigrationLockTimeoutError';
  }
}

export class MigrationIntegrityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MigrationIntegrityError';
  }
}

export function computeMigrationChecksum(sql: string): string {
  const normalized = sql.replaceAll('\r\n', '\n');
  return createHash('sha256').update(normalized, 'utf8').digest('hex');
}

export function loadMigrationFiles(migrationsDir: string): MigrationFile[] {
  const entries = readdirSync(migrationsDir)
    .filter((entry) => entry.endsWith('.sql'))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const seenVersions = new Set<string>();
  const files: MigrationFile[] = [];

  for (const filename of entries) {
    const match = MIGRATION_FILE_PATTERN.exec(filename);
    if (!match || !match[1] || !match[2]) {
      throw new MigrationIntegrityError(
        `Invalid migration filename "${filename}"; expected NNNN_description.sql`,
      );
    }
    const version = match[1];
    const normalizedVersion = BigInt(version).toString();
    const name = match[2];
    if (seenVersions.has(normalizedVersion)) {
      throw new MigrationIntegrityError(`Duplicate migration version "${version}"`);
    }
    seenVersions.add(normalizedVersion);
    const sql = readFileSync(resolve(migrationsDir, filename), 'utf8');
    files.push({
      version,
      name,
      filename,
      sql,
      checksum: computeMigrationChecksum(sql),
    });
  }

  return files;
}

export async function assertExpectedPostgresMajor(
  client: Pick<pg.PoolClient, 'query'>,
): Promise<number> {
  const result = await client.query<{ server_version: string }>('SHOW server_version');
  const version = result.rows[0]?.server_version ?? '';
  const major = parsePostgresMajorVersion(version);
  if (!isExpectedPostgresPlatformMajor(version)) {
    throw new MigrationIntegrityError(
      `Unsupported platform database version "${version || 'unknown'}"; PostgreSQL ${POSTGRES_PLATFORM_MAJOR_VERSION} is required`,
    );
  }
  return major ?? POSTGRES_PLATFORM_MAJOR_VERSION;
}

async function ensureLedger(client: pg.PoolClient): Promise<void> {
  await client.query(`
    CREATE TABLE IF NOT EXISTS ${LEDGER_TABLE} (
      version TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      checksum CHAR(64) NOT NULL,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
}

async function ledgerExists(client: pg.PoolClient): Promise<boolean> {
  const res = await client.query<{ exists: boolean }>(
    'SELECT to_regclass($1) IS NOT NULL AS exists',
    [LEDGER_TABLE],
  );
  return res.rows[0]?.exists === true;
}

async function readApplied(client: pg.PoolClient): Promise<AppliedMigration[]> {
  const res = await client.query<{
    version: string;
    name: string;
    checksum: string;
    applied_at: Date | string;
  }>(`SELECT version, name, checksum, applied_at FROM ${LEDGER_TABLE} ORDER BY version ASC`);

  return res.rows.map((row) => ({
    version: row.version,
    name: row.name,
    checksum: row.checksum.trim(),
    appliedAt: row.applied_at instanceof Date ? row.applied_at.toISOString() : String(row.applied_at),
  }));
}

function diffMigrations(files: MigrationFile[], applied: AppliedMigration[]): MigrationStatusReport {
  const fileMap = new Map(files.map((file) => [file.version, file]));
  const appliedMap = new Map(applied.map((row) => [row.version, row]));
  const mismatches: MigrationStatusReport['mismatches'] = [];

  for (const row of applied) {
    const file = fileMap.get(row.version);
    if (!file) {
      mismatches.push({ version: row.version, reason: 'missing_on_disk' });
    } else if (file.checksum !== row.checksum) {
      mismatches.push({ version: row.version, reason: 'checksum_mismatch' });
    }
  }

  const pending = files
    .filter((file) => !appliedMap.has(file.version))
    .map(({ version, name, filename }) => ({ version, name, filename }));

  return { applied, pending, mismatches };
}

async function acquireAdvisoryLock(
  client: pg.PoolClient,
  waitMs: number,
  pollIntervalMs: number,
): Promise<void> {
  const deadline = Date.now() + Math.max(200, waitMs);
  for (;;) {
    const result = await client.query<{ acquired: boolean }>(
      'SELECT pg_try_advisory_lock($1) AS acquired',
      [ABI_MIGRATION_ADVISORY_LOCK_KEY],
    );
    if (result.rows[0]?.acquired === true) {
      return;
    }
    if (Date.now() >= deadline) {
      throw new MigrationLockTimeoutError(waitMs);
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, pollIntervalMs));
  }
}

export async function getMigrationStatus(
  pool: pg.Pool,
  migrationsDir: string,
): Promise<MigrationStatusReport> {
  const files = loadMigrationFiles(migrationsDir);
  const client = await pool.connect();
  try {
    await assertExpectedPostgresMajor(client);
    const exists = await ledgerExists(client);
    const applied = exists ? await readApplied(client) : [];
    return diffMigrations(files, applied);
  } finally {
    client.release();
  }
}

export async function applyMigrations(
  pool: pg.Pool,
  migrationsDir: string,
  options: { lockWaitMs?: number; pollIntervalMs?: number } = {},
): Promise<MigrationApplyReport> {
  const lockWaitMs = options.lockWaitMs ?? 15_000;
  const pollIntervalMs = options.pollIntervalMs ?? 100;
  const files = loadMigrationFiles(migrationsDir);
  const lockClient = await pool.connect();
  let lockHeld = false;

  try {
    await assertExpectedPostgresMajor(lockClient);
    await acquireAdvisoryLock(lockClient, lockWaitMs, pollIntervalMs);
    lockHeld = true;

    await ensureLedger(lockClient);
    const applied = await readApplied(lockClient);
    const diff = diffMigrations(files, applied);

    if (diff.mismatches.length > 0) {
      const detail = diff.mismatches.map((m) => `${m.version}:${m.reason}`).join(', ');
      throw new MigrationIntegrityError(`Applied migration integrity check failed (${detail})`);
    }

    const pendingFiles = files.filter((file) =>
      diff.pending.some((item) => item.version === file.version),
    );
    const appliedNow: string[] = [];

    for (const file of pendingFiles) {
      await lockClient.query('BEGIN');
      try {
        await lockClient.query(file.sql);
        await lockClient.query(
          `INSERT INTO ${LEDGER_TABLE} (version, name, checksum) VALUES ($1, $2, $3)`,
          [file.version, file.name, file.checksum],
        );
        await lockClient.query('COMMIT');
        appliedNow.push(file.filename);
      } catch (error) {
        await lockClient.query('ROLLBACK').catch(() => undefined);
        throw error;
      }
    }

    return {
      appliedNow,
      skippedCount: applied.length,
    };
  } finally {
    if (lockHeld) {
      await lockClient
        .query('SELECT pg_advisory_unlock($1)', [ABI_MIGRATION_ADVISORY_LOCK_KEY])
        .catch(() => undefined);
    }
    lockClient.release();
  }
}
