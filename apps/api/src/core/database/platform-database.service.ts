import 'reflect-metadata';
import { Inject, Injectable, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import pg from 'pg';
import { APP_CONFIG, type AppConfig } from '../config/app-config.js';
import { assertExpectedPostgresMajor, inspectPostgresMajor } from './postgres-version.js';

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
    await assertExpectedPostgresMajor(this.pool);
  }

  async onModuleDestroy(): Promise<void> {
    await this.pool.end();
  }

  async ping(): Promise<DatabasePingResult> {
    try {
      const info = await inspectPostgresMajor(this.pool);
      return {
        ok: info.ok,
        majorVersion: info.majorVersion,
      };
    } catch {
      return { ok: false, majorVersion: null };
    }
  }
}
