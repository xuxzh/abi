import { describe, expect, it, vi } from 'vitest';
import type { Clock } from '../core/clock/clock.js';
import type { AppConfig } from '../core/config/app-config.js';
import type { PlatformDatabaseService } from '../core/database/platform-database.service.js';
import type { AuditWriteService } from '../system/audit/audit-write.service.js';
import { DataRetentionService } from './data-retention.service.js';

function makeConfig(nodeEnv: AppConfig['nodeEnv'] = 'test'): AppConfig {
  return {
    nodeEnv,
    port: 0,
    host: '127.0.0.1',
    platformDbUrl: 'postgres://localhost/test',
    platformDbPoolMax: 6,
    jwtSecret: 'test-jwt-secret-32-chars-minimum!!',
    dataSourceSecretKey: Buffer.alloc(32, 1).toString('base64'),
    bootstrapAdminToken: 'bootstrap-token-for-unit-tests-64-chars-abcdef0123456789',
    accessTokenTtlSeconds: 900,
    authRateLimitEnabled: false,
    authRateLimitWindowSeconds: 300,
    authRateLimitMaxAttempts: 50,
    storagePath: '/tmp',
    sandboxStatus: 'placeholder',
    modelConfigured: false,
  };
}

describe('DataRetentionService', () => {
  it('falls back to defaults (180d / 30d / 365d / exploration 7d) when settings rows are missing', async () => {
    const db = {
      getRepository: vi.fn(() => ({
        createQueryBuilder: () => ({
          where: () => ({
            getMany: async () => [],
          }),
        }),
      })),
    } as unknown as PlatformDatabaseService;
    const clock: Clock = { now: () => new Date('2026-12-31T12:00:00.000Z') };
    const audit = { recordOperation: vi.fn() } as unknown as AuditWriteService;

    const service = new DataRetentionService(db, clock, makeConfig('test'), audit);
    const policy = await service.getRetentionPolicy();

    expect(policy).toEqual({
      conversationRetentionDays: 180,
      taskEventRetentionDays: 30,
      modelUsageRetentionDays: 365,
      explorationResultRetentionDays: 7,
    });
  });

  it('clamps out-of-range explorationResult.retentionDays back to default 7 days', async () => {
    const db = {
      getRepository: vi.fn(() => ({
        createQueryBuilder: () => ({
          where: () => ({
            getMany: async () => [{ key: 'explorationResult.retentionDays', value: 120 }],
          }),
        }),
      })),
    } as unknown as PlatformDatabaseService;
    const clock: Clock = { now: () => new Date('2026-12-31T12:00:00.000Z') };
    const audit = { recordOperation: vi.fn() } as unknown as AuditWriteService;

    const service = new DataRetentionService(db, clock, makeConfig('test'), audit);
    const policy = await service.getRetentionPolicy();

    expect(policy.explorationResultRetentionDays).toBe(7);
  });

  it('uses configured retention days and stops batching when a batch returns fewer rows than batchSize', async () => {
    const now = new Date('2026-12-31T12:00:00.000Z');
    const queryCalls: Array<{ sql: string; params: unknown[] }> = [];
    const manager = {
      query: vi.fn(async (sql: string, params: unknown[] = []) => {
        queryCalls.push({ sql, params });
        if (sql.includes('DELETE FROM abi_agent_conversation')) {
          return [[{ id: 'c1' }, { id: 'c2' }], 2];
        }
        if (sql.includes('DELETE FROM abi_agent_task_event')) {
          return [[{ id: 'e1' }], 1];
        }
        if (sql.includes('DELETE FROM abi_model_usage')) {
          return [[{ id: 'u1' }, { id: 'u2' }, { id: 'u3' }], 3];
        }
        if (sql.includes('DELETE FROM abi_agent_rate_bucket')) {
          return [[{ scope: 'task_admission' }], 1];
        }
        if (sql.includes('UPDATE abi_exploration_query_result')) {
          return [[{ id: 'r1' }, { id: 'r2' }], 2];
        }
        return [];
      }),
    };
    const db = {
      getRepository: vi.fn(() => ({
        createQueryBuilder: () => ({
          where: () => ({
            getMany: async () => [
              { key: 'conversation.retentionDays', value: 60 },
              { key: 'taskEvent.retentionDays', value: 14 },
              { key: 'modelUsage.retentionDays', value: 90 },
              { key: 'explorationResult.retentionDays', value: 10 },
            ],
          }),
        }),
      })),
      runInTransaction: vi.fn(async <T>(fn: (m: typeof manager) => Promise<T>) => fn(manager)),
      query: vi.fn(async () => [{ cnt: 1 }]),
    } as unknown as PlatformDatabaseService;
    const clock: Clock = { now: () => now };
    const audit = { recordOperation: vi.fn(async () => undefined) } as unknown as AuditWriteService;

    const service = new DataRetentionService(db, clock, makeConfig('test'), audit);
    const result = await service.purgeExpiredData({ batchSize: 10 });

    expect(result.conversationRetentionDays).toBe(60);
    expect(result.taskEventRetentionDays).toBe(14);
    expect(result.modelUsageRetentionDays).toBe(90);
    expect(result.explorationResultRetentionDays).toBe(10);
    expect(result.deletedConversations).toBe(2);
    expect(result.skippedActiveConversations).toBe(1);
    expect(result.deletedTaskEvents).toBe(1);
    expect(result.deletedModelUsage).toBe(3);
    expect(result.deletedRateBuckets).toBe(1);
    expect(result.purgedExplorationResults).toBe(2);
    expect(result.conversationCutoff).toBe('2026-11-01T12:00:00.000Z');
    expect(result.taskEventCutoff).toBe('2026-12-17T12:00:00.000Z');
    expect(result.modelUsageCutoff).toBe('2026-10-02T12:00:00.000Z');
    expect(result.explorationResultCutoff).toBe('2026-12-21T12:00:00.000Z');
    expect(result.rateBucketCutoff).toBe('2026-12-31T12:00:00.000Z');
    expect(audit.recordOperation).not.toHaveBeenCalled();
  });

  it('does not start timers when nodeEnv is test', () => {
    const db = {} as unknown as PlatformDatabaseService;
    const clock: Clock = { now: () => new Date() };
    const audit = {} as unknown as AuditWriteService;
    const service = new DataRetentionService(db, clock, makeConfig('test'), audit);

    expect(() => service.onModuleInit()).not.toThrow();
    expect(() => service.onModuleDestroy()).not.toThrow();
  });
});
