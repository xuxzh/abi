import {
  DEFAULT_SYSTEM_SETTINGS,
  SystemSettingValueSchemas,
  type AuditRetentionPurgeResponse,
} from '@abi/shared';
import { Inject, Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { CLOCK, type Clock } from '../../core/clock/clock.js';
import { APP_CONFIG, type AppConfig } from '../../core/config/app-config.js';
import { SystemSettingEntity } from '../../core/database/entities/system-setting.entity.js';
import { PlatformDatabaseService } from '../../core/database/platform-database.service.js';
import { emitStructuredLog } from '../../core/logging/structured-logger.js';
import { unpackMutationRows } from '../../identity/token.util.js';
import { AuditWriteService } from './audit-write.service.js';

export interface RetentionPurgeActorMeta {
  readonly userId: string;
  readonly username: string;
  readonly httpMethod: string | null;
  readonly httpPath: string | null;
  readonly ipAddress: string | null;
  readonly userAgent: string | null;
}

const DAY_MS = 86_400_000;

@Injectable()
export class AuditRetentionService implements OnModuleInit, OnModuleDestroy {
  private timer: NodeJS.Timeout | null = null;

  constructor(
    @Inject(PlatformDatabaseService) private readonly db: PlatformDatabaseService,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(AuditWriteService) private readonly audit: AuditWriteService,
  ) {}

  onModuleInit(): void {
    // Never run background interval timers in automated tests.
    if (this.config.nodeEnv === 'test') {
      return;
    }
    this.timer = setInterval(() => {
      void this.purgeExpiredLogs().catch((error: unknown) => {
        const message = error instanceof Error ? error.message : 'Unknown retention purge failure';
        emitStructuredLog('error', AuditRetentionService.name, message);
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

  private async getRetentionDays(manager?: EntityManager): Promise<number> {
    const repo = manager
      ? manager.getRepository(SystemSettingEntity)
      : this.db.getRepository(SystemSettingEntity);
    const row = await repo.findOne({ where: { key: 'audit.retentionDays' } });
    if (!row) {
      return DEFAULT_SYSTEM_SETTINGS['audit.retentionDays'];
    }
    const parsed = SystemSettingValueSchemas['audit.retentionDays'].safeParse(row.value);
    return parsed.success ? parsed.data : DEFAULT_SYSTEM_SETTINGS['audit.retentionDays'];
  }

  async purgeExpiredLogs(
    nowOverride?: Date,
    actor?: RetentionPurgeActorMeta,
  ): Promise<AuditRetentionPurgeResponse> {
    const now = nowOverride ?? this.clock.now();

    return this.db.runInTransaction(async (manager) => {
      const retentionDays = await this.getRetentionDays(manager);
      const cutoff = new Date(now.getTime() - retentionDays * DAY_MS);

      const deletedOpsRaw = await this.db.query(
        `DELETE FROM abi_operation_audit_log
         WHERE occurred_at < $1
         RETURNING id`,
        [cutoff],
        manager,
      );
      const deletedAccessRaw = await this.db.query(
        `DELETE FROM abi_access_log
         WHERE occurred_at < $1
         RETURNING id`,
        [cutoff],
        manager,
      );

      const result: AuditRetentionPurgeResponse = {
        retentionDays,
        cutoff: cutoff.toISOString(),
        deletedOperations: unpackMutationRows<{ id: string }>(deletedOpsRaw).length,
        deletedAccess: unpackMutationRows<{ id: string }>(deletedAccessRaw).length,
      };

      if (actor) {
        await this.audit.recordOperation(
          {
            occurredAt: now,
            actorUserId: actor.userId,
            actorUsername: actor.username,
            action: 'audit.retention.purge',
            resourceKind: 'audit_log',
            resourceId: null,
            outcome: 'allowed',
            httpMethod: actor.httpMethod,
            httpPath: actor.httpPath,
            ipAddress: actor.ipAddress,
            userAgent: actor.userAgent,
            detail: { ...result },
          },
          manager,
        );
      }

      return result;
    });
  }
}
