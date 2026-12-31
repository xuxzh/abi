import 'reflect-metadata';
import { Inject, Injectable, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import {
  DataSource,
  type EntityManager,
  type EntityTarget,
  type ObjectLiteral,
  type Repository,
} from 'typeorm';
import { APP_CONFIG, type AppConfig } from '../config/app-config.js';
import { PLATFORM_ENTITIES } from './entities/index.js';
import { assertExpectedPostgresMajor, inspectPostgresMajor } from './postgres-version.js';

export interface DatabasePingResult {
  readonly ok: boolean;
  readonly majorVersion: number | null;
}

@Injectable()
export class PlatformDatabaseService implements OnModuleInit, OnModuleDestroy {
  readonly dataSource: DataSource;

  constructor(@Inject(APP_CONFIG) config: AppConfig) {
    this.dataSource = new DataSource({
      type: 'postgres',
      url: config.platformDbUrl,
      entities: [...PLATFORM_ENTITIES],
      synchronize: false,
      migrationsRun: false,
      logging: false,
      extra: {
        // Reserve 1 dedicated connection for the single-process execution advisory lock
        // while keeping at least 1 connection available for application queries.
        min: 2,
        max: Math.max(config.platformDbPoolMax, 2),
        connectionTimeoutMillis: 5_000,
      },
    });
  }

  private get versionQueryClient() {
    return {
      query: async <R = Record<string, unknown>>(sql: string, params?: unknown[]) => {
        const rows = (await this.dataSource.query(sql, params)) as R[];
        return { rows };
      },
    };
  }

  async onModuleInit(): Promise<void> {
    if (!this.dataSource.isInitialized) {
      await this.dataSource.initialize();
    }
    try {
      await assertExpectedPostgresMajor(this.versionQueryClient);
    } catch (error) {
      if (this.dataSource.isInitialized) {
        await this.dataSource.destroy().catch(() => undefined);
      }
      throw error;
    }
  }

  async onModuleDestroy(): Promise<void> {
    if (this.dataSource.isInitialized) {
      await this.dataSource.destroy();
    }
  }

  get manager(): EntityManager {
    return this.dataSource.manager;
  }

  getRepository<Entity extends ObjectLiteral>(target: EntityTarget<Entity>): Repository<Entity> {
    return this.dataSource.getRepository(target);
  }

  async query<T = Record<string, unknown>>(
    sql: string,
    parameters?: unknown[],
    manager?: EntityManager,
  ): Promise<T[]> {
    const executor = manager ?? this.dataSource.manager;
    return (await executor.query(sql, parameters)) as T[];
  }

  async runInTransaction<T>(fn: (manager: EntityManager) => Promise<T>): Promise<T> {
    const queryRunner = this.dataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();
    try {
      const result = await fn(queryRunner.manager);
      await queryRunner.commitTransaction();
      return result;
    } catch (error) {
      if (queryRunner.isTransactionActive) {
        await queryRunner.rollbackTransaction().catch(() => undefined);
      }
      throw error;
    } finally {
      await queryRunner.release();
    }
  }

  async ping(): Promise<DatabasePingResult> {
    try {
      if (!this.dataSource.isInitialized) {
        return { ok: false, majorVersion: null };
      }
      const info = await inspectPostgresMajor(this.versionQueryClient);
      return {
        ok: info.ok,
        majorVersion: info.majorVersion,
      };
    } catch {
      return { ok: false, majorVersion: null };
    }
  }
}
