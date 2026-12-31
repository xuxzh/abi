import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import {
  applyMigrations,
  assertExpectedPostgresMajor,
  computeMigrationChecksum,
  getMigrationStatus,
  loadMigrationFiles,
  MigrationIntegrityError,
  MigrationLockTimeoutError,
} from './migration-runner.js';

describe('migration-runner file checks', () => {
  it('normalizes CRLF when computing checksums', () => {
    expect(computeMigrationChecksum('SELECT 1;\r\nSELECT 2;')).toBe(
      computeMigrationChecksum('SELECT 1;\nSELECT 2;'),
    );
  });

  it('rejects invalid filenames and duplicate versions (including zero-padded equivalents)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'abi-mig-unit-'));
    try {
      writeFileSync(join(dir, 'bad-name.sql'), 'SELECT 1;');
      expect(() => loadMigrationFiles(dir)).toThrowError(MigrationIntegrityError);

      rmSync(join(dir, 'bad-name.sql'));
      writeFileSync(join(dir, '0001_first.sql'), 'SELECT 1;');
      writeFileSync(join(dir, '0001_second.sql'), 'SELECT 2;');
      expect(() => loadMigrationFiles(dir)).toThrowError(MigrationIntegrityError);

      rmSync(join(dir, '0001_second.sql'));
      writeFileSync(join(dir, '00001_dup.sql'), 'SELECT 3;');
      expect(() => loadMigrationFiles(dir)).toThrowError(MigrationIntegrityError);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects non-PostgreSQL-18 server versions', async () => {
    const mockClient = {
      query: vi.fn().mockResolvedValue({ rows: [{ server_version: '17.2' }] }),
    };
    await expect(assertExpectedPostgresMajor(mockClient)).rejects.toThrowError(/PostgreSQL 18/);
  });

  it('reports missing_on_disk mismatches and throws MigrationLockTimeoutError on contention', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'abi-mig-status-'));
    try {
      const client = {
        query: vi.fn(async (sql: string) => {
          if (sql.includes('SHOW server_version')) return { rows: [{ server_version: '18.1' }] };
          if (sql.includes('to_regclass')) return { rows: [{ exists: true }] };
          if (sql.includes('FROM abi_schema_migrations')) {
            return {
              rows: [
                {
                  version: '0001',
                  name: 'init',
                  checksum: 'a'.repeat(64),
                  applied_at: new Date('2026-01-01T00:00:00Z'),
                },
              ],
            };
          }
          if (sql.includes('pg_try_advisory_lock')) return { rows: [{ acquired: false }] };
          return { rows: [] };
        }),
        release: vi.fn(),
      };
      const pool = { connect: vi.fn().mockResolvedValue(client) } as unknown as pg.Pool;

      const status = await getMigrationStatus(pool, dir);
      expect(status.mismatches).toEqual([{ version: '0001', reason: 'missing_on_disk' }]);

      writeFileSync(join(dir, '00001_init.sql'), 'SELECT 1;');
      const paddedStatus = await getMigrationStatus(pool, dir);
      expect(paddedStatus.pending).toEqual([]);
      expect(paddedStatus.mismatches).toEqual([{ version: '0001', reason: 'checksum_mismatch' }]);

      await expect(
        applyMigrations(pool, dir, { lockWaitMs: 200, pollIntervalMs: 30 }),
      ).rejects.toBeInstanceOf(MigrationLockTimeoutError);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
