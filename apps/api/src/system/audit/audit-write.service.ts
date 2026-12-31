import type { AccessAuditOutcome, OperationAuditOutcome } from '@abi/shared';
import { Inject, Injectable } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { CLOCK, type Clock } from '../../core/clock/clock.js';
import { AccessLogEntity } from '../../core/database/entities/access-log.entity.js';
import { OperationAuditLogEntity } from '../../core/database/entities/operation-audit-log.entity.js';
import { PlatformDatabaseService } from '../../core/database/platform-database.service.js';
import { currentTraceId } from '../../core/http/request-context.js';
import { emitStructuredLog } from '../../core/logging/structured-logger.js';
import { redactAuditDetail, redactSensitiveText } from '../../core/security/redact.js';

export interface RecordOperationAuditInput {
  readonly occurredAt?: Date;
  readonly traceId?: string | null;
  readonly actorUserId?: string | null;
  readonly actorUsername?: string | null;
  readonly action: string;
  readonly resourceKind?: string | null;
  readonly resourceId?: string | null;
  readonly outcome: OperationAuditOutcome;
  readonly httpMethod?: string | null;
  readonly httpPath?: string | null;
  readonly ipAddress?: string | null;
  readonly userAgent?: string | null;
  readonly detail?: Record<string, unknown> | null;
}

export interface RecordAccessAuditInput {
  readonly occurredAt?: Date;
  readonly traceId?: string | null;
  readonly eventType: string;
  readonly userId?: string | null;
  readonly usernameAttempted?: string | null;
  readonly sessionId?: string | null;
  readonly outcome: AccessAuditOutcome;
  readonly reasonCode?: string | null;
  readonly ipAddress?: string | null;
  readonly userAgent?: string | null;
}

function sanitizeOptionalText(
  value: string | null | undefined,
  maxLength?: number,
): string | null {
  if (value === null || value === undefined) return null;
  const redacted = redactSensitiveText(value);
  if (maxLength && redacted.length > maxLength) {
    return redacted.slice(0, maxLength);
  }
  return redacted;
}

@Injectable()
export class AuditWriteService {
  constructor(
    @Inject(PlatformDatabaseService) private readonly db: PlatformDatabaseService,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async recordOperation(
    input: RecordOperationAuditInput,
    manager?: EntityManager,
  ): Promise<OperationAuditLogEntity> {
    const repo = manager
      ? manager.getRepository(OperationAuditLogEntity)
      : this.db.getRepository(OperationAuditLogEntity);

    const entity = repo.create({
      occurredAt: input.occurredAt ?? this.clock.now(),
      traceId: input.traceId !== undefined ? input.traceId : (currentTraceId() ?? null),
      actorUserId: input.actorUserId ?? null,
      actorUsername: sanitizeOptionalText(input.actorUsername, 64),
      action: input.action.slice(0, 128),
      resourceKind: input.resourceKind ?? null,
      resourceId: input.resourceId ?? null,
      outcome: input.outcome,
      httpMethod: input.httpMethod ? input.httpMethod.slice(0, 16) : null,
      httpPath: sanitizeOptionalText(input.httpPath, 255),
      ipAddress: input.ipAddress ? input.ipAddress.slice(0, 64) : null,
      userAgent: sanitizeOptionalText(input.userAgent),
      detail: redactAuditDetail(input.detail),
    });

    return repo.save(entity);
  }

  async recordOperationBestEffort(input: RecordOperationAuditInput): Promise<void> {
    try {
      await this.recordOperation(input);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown operation audit write error';
      emitStructuredLog('error', AuditWriteService.name, `Failed to write operation audit: ${message}`, {
        action: input.action,
        outcome: input.outcome,
        traceId: input.traceId ?? currentTraceId() ?? null,
      });
    }
  }

  async recordAccess(
    input: RecordAccessAuditInput,
    manager?: EntityManager,
  ): Promise<AccessLogEntity> {
    const repo = manager
      ? manager.getRepository(AccessLogEntity)
      : this.db.getRepository(AccessLogEntity);

    const entity = repo.create({
      occurredAt: input.occurredAt ?? this.clock.now(),
      traceId: input.traceId !== undefined ? input.traceId : (currentTraceId() ?? null),
      eventType: input.eventType.slice(0, 64),
      userId: input.userId ?? null,
      usernameAttempted: sanitizeOptionalText(input.usernameAttempted, 128),
      sessionId: input.sessionId ?? null,
      outcome: input.outcome,
      reasonCode: input.reasonCode ? input.reasonCode.slice(0, 64) : null,
      ipAddress: input.ipAddress ? input.ipAddress.slice(0, 64) : null,
      userAgent: sanitizeOptionalText(input.userAgent),
    });

    return repo.save(entity);
  }

  async recordAccessBestEffort(input: RecordAccessAuditInput): Promise<void> {
    try {
      await this.recordAccess(input);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown access audit write error';
      emitStructuredLog('error', AuditWriteService.name, `Failed to write access audit: ${message}`, {
        eventType: input.eventType,
        outcome: input.outcome,
        traceId: input.traceId ?? currentTraceId() ?? null,
      });
    }
  }
}
