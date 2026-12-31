import 'reflect-metadata';
import { Inject, Injectable, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { isExpectedPostgresPlatformMajor, parsePostgresMajorVersion } from '@abi/shared';
import pg from 'pg';
import { APP_CONFIG, type AppConfig } from '../config/app-config.js';
import { assertExpectedPostgresMajor } from './migration-runner.js';

const { Pool } = pg;

export interface DatabasePingResult {
  readonly ok: boolean;
  readonly majorVersion: number | null;
}

@Injectable()
export class PlatformDatabaseService implements OnModuleInit, OnModuleDestroy {
  readonly pool: pg.Pool;

  constructor(@Inject(APP_CONFIG) config: AppConfig) {
    this.pool = new Pool({
      connectionString: config.platformDbUrl,
      max: config.platformDbPoolMax,
      connectionTimeoutMillis: 5_000,
    });
  }

  async onModuleInit(): Promise<void> {
    const client = await this.pool.connect();
    try {
      await assertExpectedPostgresMajor(client);
    } finally {
      client.release();
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.pool.end();
  }

  async ping(): Promise<DatabasePingResult> {
    try {
      const result = await this.pool.query<{ server_version: string }>('SHOW server_version');
      const version = result.rows[0]?.server_version ?? '';
      const majorVersion = parsePostgresMajorVersion(version);
      return {
        ok: isExpectedPostgresPlatformMajor(version),
        majorVersion,
      };
    } catch {
      return { ok: false, majorVersion: null };
    }
  }
}
