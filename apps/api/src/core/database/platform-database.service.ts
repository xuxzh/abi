import 'reflect-metadata';
import { Inject, Injectable, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { isExpectedPostgresPlatformMajor, parsePostgresMajorVersion } from '@abi/shared';
import pg from 'pg';
import { DataSource, type EntityManager } from 'typeorm';
import { APP_CONFIG, type AppConfig } from '../config/app-config.js';

const { Pool } = pg;

export interface DatabasePingResult {
  readonly ok: boolean;
  readonly majorVersion: number | null;
}

@Injectable()
export class PlatformDatabaseService implements OnModuleInit, OnModuleDestroy {
  readonly pool: pg.Pool;
  readonly dataSource: DataSource;

  constructor(@Inject(APP_CONFIG) config: AppConfig) {
    this.pool = new Pool({
      connectionString: config.platformDbUrl,
      max: config.platformDbPoolMax,
      connectionTimeoutMillis: 5_000,
    });
    this.dataSource = new DataSource({
      type: 'postgres',
      url: config.platformDbUrl,
      poolSize: config.platformDbPoolMax,
      entities: [],
      synchronize: false,
      migrationsRun: false,
      dropSchema: false,
      logging: false,
    });
  }

  async onModuleInit(): Promise<void> {
    if (!this.dataSource.isInitialized) {
      await this.dataSource.initialize();
    }
  }

  async onModuleDestroy(): Promise<void> {
    if (this.dataSource.isInitialized) {
      await this.dataSource.destroy();
    }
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

  async runInTransaction<T>(work: (manager: EntityManager) => Promise<T>): Promise<T> {
    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();
    try {
      const result = await work(queryRunner.manager);
      await queryRunner.commitTransaction();
      return result;
    } catch (error) {
      await queryRunner.rollbackTransaction().catch(() => undefined);
      throw error;
    } finally {
      await queryRunner.release();
    }
  }
}
