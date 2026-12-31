import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  computeMigrationChecksum,
  loadMigrationFiles,
  MigrationIntegrityError,
} from './migration-runner.js';

describe('migration-runner file checks', () => {
  it('normalizes CRLF when computing checksums', () => {
    expect(computeMigrationChecksum('SELECT 1;\r\nSELECT 2;')).toBe(
      computeMigrationChecksum('SELECT 1;\nSELECT 2;'),
    );
  });

  it('rejects invalid filenames and duplicate versions', () => {
    const dir = mkdtempSync(join(tmpdir(), 'abi-mig-unit-'));
    try {
      writeFileSync(join(dir, 'bad-name.sql'), 'SELECT 1;');
      expect(() => loadMigrationFiles(dir)).toThrowError(MigrationIntegrityError);

      rmSync(join(dir, 'bad-name.sql'));
      writeFileSync(join(dir, '0001_first.sql'), 'SELECT 1;');
      writeFileSync(join(dir, '0001_second.sql'), 'SELECT 2;');
      expect(() => loadMigrationFiles(dir)).toThrowError(MigrationIntegrityError);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
