import {
  DEFAULT_SYSTEM_SETTINGS,
  EXPLORATION_RESULT_DEFAULT_RETENTION_DAYS,
  ExplorationResultRetentionDaysSchema,
  SystemSettingValueSchemas,
  type DataRetentionPurgeResponse,
} from '@abi/shared';
import { Inject, Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { CLOCK, type Clock } from '../core/clock/clock.js';
import { APP_CONFIG, type AppConfig } from '../core/config/app-config.js';
import { SystemSettingEntity } from '../core/database/entities/system-setting.entity.js';
import { unpackMutationRows } from '../core/database/pg-helpers.js';
import { PlatformDatabaseService } from '../core/database/platform-database.service.js';
import type { ActorAuditMeta } from '../core/http/mutation-meta.js';
import { emitStructuredLog } from '../core/logging/structured-logger.js';
import { AuditWriteService } from '../system/audit/audit-write.service.js';

const DAY_MS = 86_400_000;
const DEFAULT_CONVERSATION_BATCH_SIZE = 100;
const DEFAULT_ROW_BATCH_SIZE = 500;
const MAX_BATCHES_PER_RUN = 1000;

export interface DataRetentionPurgeOptions {
  readonly nowOverride?: Date;
  readonly batchSize?: number;
  readonly actor?: ActorAuditMeta;
}

interface RetentionPolicy {
  readonly conversationRetentionDays: number;
  readonly taskEventRetentionDays: number;
  readonly modelUsageRetentionDays: number;
  readonly explorationResultRetentionDays: number;
}

@Injectable()
export class DataRetentionService implements OnModuleInit, OnModuleDestroy {
  private timer: NodeJS.Timeout | null = null;

  constructor(
    @Inject(PlatformDatabaseService) private readonly db: PlatformDatabaseService,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(AuditWriteService) private readonly audit: AuditWriteService,
  ) {}

  onModuleInit(): void {
    // Never run startup sweeps or background interval timers in automated tests.
    if (this.config.nodeEnv === 'test') {
      return;
    }
    void this.purgeExpiredData().catch((error: unknown) => {
      const message =
        error instanceof Error ? error.message : 'Unknown startup data retention failure';
      emitStructuredLog('error', DataRetentionService.name, message);
    });
    this.timer = setInterval(() => {
      void this.purgeExpiredData().catch((error: unknown) => {
        const message =
          error instanceof Error ? error.message : 'Unknown scheduled data retention failure';
        emitStructuredLog('error', DataRetentionService.name, message);
      });
    }, DAY_MS);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async getRetentionPolicy(manager?: EntityManager): Promise<RetentionPolicy> {
    const repo = manager
      ? manager.getRepository(SystemSettingEntity)
      : this.db.getRepository(SystemSettingEntity);

    const rows = await repo
      .createQueryBuilder('s')
      .where('s.key IN (:...keys)', {
        keys: [
          'conversation.retentionDays',
          'taskEvent.retentionDays',
          'modelUsage.retentionDays',
          'explorationResult.retentionDays',
        ],
      })
      .getMany();

    const byKey = new Map<string, unknown>(rows.map((r) => [r.key, r.value]));

    const convParsed = SystemSettingValueSchemas['conversation.retentionDays'].safeParse(
      byKey.get('conversation.retentionDays'),
    );
    const eventParsed = SystemSettingValueSchemas['taskEvent.retentionDays'].safeParse(
      byKey.get('taskEvent.retentionDays'),
    );
    const usageParsed = SystemSettingValueSchemas['modelUsage.retentionDays'].safeParse(
      byKey.get('modelUsage.retentionDays'),
    );
    const explorationParsed = ExplorationResultRetentionDaysSchema.safeParse(
      byKey.get('explorationResult.retentionDays'),
    );

    return {
      conversationRetentionDays: convParsed.success
        ? convParsed.data
        : DEFAULT_SYSTEM_SETTINGS['conversation.retentionDays'],
      taskEventRetentionDays: eventParsed.success
        ? eventParsed.data
        : DEFAULT_SYSTEM_SETTINGS['taskEvent.retentionDays'],
      modelUsageRetentionDays: usageParsed.success
        ? usageParsed.data
        : DEFAULT_SYSTEM_SETTINGS['modelUsage.retentionDays'],
      explorationResultRetentionDays: explorationParsed.success
        ? explorationParsed.data
        : EXPLORATION_RESULT_DEFAULT_RETENTION_DAYS,
    };
  }

  /**
   * Executes tiered retention cleanup in bounded transactional batches (ADR 0004 Q49).
   * - Conversations (active and archived): deleted after last_activity_at + conversationRetentionDays,
   *   skipping any conversation with an active task (`accepted`, `running`, `cancelling`).
   * - Task events: deleted after parent terminal task's finished_at + taskEventRetentionDays.
   *   Task rows remain intact so Receipts stay queryable while the conversation is retained.
   * - Model usage: deleted after COALESCE(finished_at, started_at) + modelUsageRetentionDays
   *   for non-pending rows.
   * - Rate buckets: deleted once expires_at <= now.
   */
  async purgeExpiredData(
    options: DataRetentionPurgeOptions = {},
  ): Promise<DataRetentionPurgeResponse> {
    const now = options.nowOverride ?? this.clock.now();
    const convBatchSize = options.batchSize ?? DEFAULT_CONVERSATION_BATCH_SIZE;
    const rowBatchSize = options.batchSize ?? DEFAULT_ROW_BATCH_SIZE;

    const policy = await this.getRetentionPolicy();
    const conversationCutoff = new Date(
      now.getTime() - policy.conversationRetentionDays * DAY_MS,
    );
    const taskEventCutoff = new Date(now.getTime() - policy.taskEventRetentionDays * DAY_MS);
    const modelUsageCutoff = new Date(now.getTime() - policy.modelUsageRetentionDays * DAY_MS);
    const explorationResultCutoff = new Date(
      now.getTime() - policy.explorationResultRetentionDays * DAY_MS,
    );
    const rateBucketCutoff = new Date(now.getTime());

    let deletedConversations = 0;
    for (let i = 0; i < MAX_BATCHES_PER_RUN; i++) {
      const deletedInBatch = await this.db.runInTransaction(async (manager) => {
        const raw = await manager.query(
          `WITH candidates AS (
             SELECT c.id
             FROM abi_agent_conversation c
             WHERE c.last_activity_at < $1
               AND NOT EXISTS (
                 SELECT 1
                 FROM abi_agent_task t
                 WHERE t.conversation_id = c.id
                   AND t.status IN ('accepted', 'running', 'cancelling')
               )
             ORDER BY c.last_activity_at ASC, c.id ASC
             LIMIT $2
             FOR UPDATE SKIP LOCKED
           )
           DELETE FROM abi_agent_conversation c
           USING candidates
           WHERE c.id = candidates.id
           RETURNING c.id`,
          [conversationCutoff.toISOString(), convBatchSize],
        );
        return unpackMutationRows<{ id: string }>(raw).length;
      });
      deletedConversations += deletedInBatch;
      if (deletedInBatch < convBatchSize) {
        break;
      }
    }

    const skippedRows = await this.db.query<{ cnt: number | string }>(
      `SELECT COUNT(*)::int AS cnt
       FROM abi_agent_conversation c
       WHERE c.last_activity_at < $1
         AND EXISTS (
           SELECT 1
           FROM abi_agent_task t
           WHERE t.conversation_id = c.id
             AND t.status IN ('accepted', 'running', 'cancelling')
         )`,
      [conversationCutoff.toISOString()],
    );
    const skippedActiveConversations = Number(skippedRows[0]?.cnt ?? 0);

    let deletedTaskEvents = 0;
    for (let i = 0; i < MAX_BATCHES_PER_RUN; i++) {
      const deletedInBatch = await this.db.runInTransaction(async (manager) => {
        const raw = await manager.query(
          `WITH candidates AS (
             SELECT e.id
             FROM abi_agent_task_event e
             INNER JOIN abi_agent_task t ON t.id = e.task_id
             WHERE t.status IN ('succeeded', 'failed', 'cancelled', 'interrupted')
               AND t.finished_at IS NOT NULL
               AND t.finished_at < $1
             ORDER BY e.created_at ASC, e.id ASC
             LIMIT $2
             FOR UPDATE OF e SKIP LOCKED
           )
           DELETE FROM abi_agent_task_event e
           USING candidates
           WHERE e.id = candidates.id
           RETURNING e.id`,
          [taskEventCutoff.toISOString(), rowBatchSize],
        );
        return unpackMutationRows<{ id: string }>(raw).length;
      });
      deletedTaskEvents += deletedInBatch;
      if (deletedInBatch < rowBatchSize) {
        break;
      }
    }

    let deletedModelUsage = 0;
    for (let i = 0; i < MAX_BATCHES_PER_RUN; i++) {
      const deletedInBatch = await this.db.runInTransaction(async (manager) => {
        const raw = await manager.query(
          `WITH candidates AS (
             SELECT u.id
             FROM abi_model_usage u
             WHERE u.status IN ('succeeded', 'failed', 'cancelled', 'interrupted', 'unknown')
               AND COALESCE(u.finished_at, u.started_at) < $1
             ORDER BY COALESCE(u.finished_at, u.started_at) ASC, u.id ASC
             LIMIT $2
             FOR UPDATE SKIP LOCKED
           )
           DELETE FROM abi_model_usage u
           USING candidates
           WHERE u.id = candidates.id
           RETURNING u.id`,
          [modelUsageCutoff.toISOString(), rowBatchSize],
        );
        return unpackMutationRows<{ id: string }>(raw).length;
      });
      deletedModelUsage += deletedInBatch;
      if (deletedInBatch < rowBatchSize) {
        break;
      }
    }

    let deletedRateBuckets = 0;
    for (let i = 0; i < MAX_BATCHES_PER_RUN; i++) {
      const deletedInBatch = await this.db.runInTransaction(async (manager) => {
        const raw = await manager.query(
          `WITH candidates AS (
             SELECT scope, subject_key, window_start
             FROM abi_agent_rate_bucket
             WHERE expires_at <= $1
             ORDER BY expires_at ASC
             LIMIT $2
             FOR UPDATE SKIP LOCKED
           )
           DELETE FROM abi_agent_rate_bucket b
           USING candidates
           WHERE b.scope = candidates.scope
             AND b.subject_key = candidates.subject_key
             AND b.window_start = candidates.window_start
           RETURNING b.scope`,
          [rateBucketCutoff.toISOString(), rowBatchSize],
        );
        return unpackMutationRows<{ scope: string }>(raw).length;
      });
      deletedRateBuckets += deletedInBatch;
      if (deletedInBatch < rowBatchSize) {
        break;
      }
    }

    let purgedExplorationResults = 0;
    for (let i = 0; i < MAX_BATCHES_PER_RUN; i++) {
      const purgedInBatch = await this.db.runInTransaction(async (manager) => {
        const raw = await manager.query(
          `WITH candidates AS (
             SELECT r.id
             FROM abi_exploration_query_result r
             WHERE r.rows_purged_at IS NULL
               AND (r.expires_at <= $1 OR r.created_at < $2)
             ORDER BY r.expires_at ASC, r.id ASC
             LIMIT $3
             FOR UPDATE SKIP LOCKED
           )
           UPDATE abi_exploration_query_result r
           SET rows = NULL,
               rows_byte_size = 0,
               rows_purged_at = $1
           FROM candidates
           WHERE r.id = candidates.id
           RETURNING r.id`,
          [now.toISOString(), explorationResultCutoff.toISOString(), rowBatchSize],
        );
        return unpackMutationRows<{ id: string }>(raw).length;
      });
      purgedExplorationResults += purgedInBatch;
      if (purgedInBatch < rowBatchSize) {
        break;
      }
    }

    const result: DataRetentionPurgeResponse = {
      conversationRetentionDays: policy.conversationRetentionDays,
      conversationCutoff: conversationCutoff.toISOString(),
      deletedConversations,
      skippedActiveConversations,
      taskEventRetentionDays: policy.taskEventRetentionDays,
      taskEventCutoff: taskEventCutoff.toISOString(),
      deletedTaskEvents,
      modelUsageRetentionDays: policy.modelUsageRetentionDays,
      modelUsageCutoff: modelUsageCutoff.toISOString(),
      deletedModelUsage,
      rateBucketCutoff: rateBucketCutoff.toISOString(),
      deletedRateBuckets,
      explorationResultRetentionDays: policy.explorationResultRetentionDays,
      explorationResultCutoff: explorationResultCutoff.toISOString(),
      purgedExplorationResults,
    };

    if (options.actor) {
      await this.db.runInTransaction(async (manager) => {
        await this.audit.recordOperation(
          {
            occurredAt: now,
            actorUserId: options.actor!.userId,
            actorUsername: options.actor!.username,
            action: 'retention.purge',
            resourceKind: 'system_setting',
            resourceId: null,
            outcome: 'allowed',
            httpMethod: options.actor!.httpMethod,
            httpPath: options.actor!.httpPath,
            ipAddress: options.actor!.ipAddress,
            userAgent: options.actor!.userAgent,
            detail: { ...result },
          },
          manager,
        );
      });
    }

    return result;
  }
}
