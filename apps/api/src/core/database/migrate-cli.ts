import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { loadDatabaseConfig } from '../config/app-config.js';
import { redactSensitiveText } from '../http/api-exception.filter.js';
import { applyMigrations, getMigrationStatus } from './migration-runner.js';

const { Pool } = pg;

function defaultMigrationsDir(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), 'migrations');
}

async function run(): Promise<void> {
  const command = process.argv[2];
  if (command !== 'status' && command !== 'apply') {
    process.stderr.write('Usage: db-migrate <status|apply>\n');
    process.exitCode = 2;
    return;
  }

  const dbConfig = loadDatabaseConfig(process.env);
  const migrationsDir = defaultMigrationsDir();
  const pool = new Pool({
    connectionString: dbConfig.platformDbUrl,
    max: 2,
    connectionTimeoutMillis: 10_000,
  });

  try {
    if (command === 'status') {
      const report = await getMigrationStatus(pool, migrationsDir);
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      if (report.mismatches.length > 0) {
        process.exitCode = 1;
      }
      return;
    }

    const report = await applyMigrations(pool, migrationsDir);
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } finally {
    await pool.end();
  }
}

run().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : 'Unknown migration failure';
  process.stderr.write(`[db-migrate] ${redactSensitiveText(message)}\n`);
  process.exit(1);
});
