import type {
  AccessAuditItem,
  AccessAuditListResponse,
  AccessAuditOutcome,
  AccessAuditQuery,
  OperationAuditItem,
  OperationAuditListResponse,
  OperationAuditOutcome,
  OperationAuditQuery,
} from '@abi/shared';
import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import { PlatformDatabaseService } from '../../core/database/platform-database.service.js';
import { redactAuditDetail, redactSensitiveText } from '../../core/security/redact.js';

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function escapeLikePattern(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_');
}

function toIsoString(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function assertValidTimeRange(from?: string, to?: string): void {
  if (from && to && Date.parse(from) > Date.parse(to)) {
    throw new BadRequestException({
      errorCode: 'VALIDATION_ERROR',
      messageKey: 'system.invalidTimeRange',
    });
  }
}

interface OperationAuditRow {
  id: string;
  occurred_at: Date | string;
  trace_id: string | null;
  actor_user_id: string | null;
  actor_username: string | null;
  action: string;
  resource_kind: string | null;
  resource_id: string | null;
  outcome: OperationAuditOutcome;
  http_method: string | null;
  http_path: string | null;
  ip_address: string | null;
  user_agent: string | null;
  detail: Record<string, unknown> | null;
}

interface AccessAuditRow {
  id: string;
  occurred_at: Date | string;
  trace_id: string | null;
  event_type: string;
  user_id: string | null;
  username_attempted: string | null;
  session_id: string | null;
  outcome: AccessAuditOutcome;
  reason_code: string | null;
  ip_address: string | null;
  user_agent: string | null;
}

@Injectable()
export class AuditQueryService {
  constructor(
    @Inject(PlatformDatabaseService) private readonly db: PlatformDatabaseService,
  ) {}

  async queryOperationLogs(query: OperationAuditQuery): Promise<OperationAuditListResponse> {
    assertValidTimeRange(query.from, query.to);

    const conditions: string[] = [];
    const params: unknown[] = [];

    if (query.from) {
      params.push(new Date(query.from));
      conditions.push(`occurred_at >= $${params.length}`);
    }
    if (query.to) {
      params.push(new Date(query.to));
      conditions.push(`occurred_at <= $${params.length}`);
    }
    if (query.actor) {
      const likeParam = `%${escapeLikePattern(query.actor)}%`;
      if (UUID_REGEX.test(query.actor)) {
        params.push(query.actor);
        const idIdx = params.length;
        params.push(likeParam);
        const nameIdx = params.length;
        conditions.push(
          `(actor_user_id = $${idIdx} OR LOWER(actor_username) LIKE LOWER($${nameIdx}) ESCAPE '\\')`,
        );
      } else {
        params.push(likeParam);
        conditions.push(`LOWER(actor_username) LIKE LOWER($${params.length}) ESCAPE '\\'`);
      }
    }
    if (query.action) {
      params.push(`%${escapeLikePattern(query.action)}%`);
      conditions.push(`LOWER(action) LIKE LOWER($${params.length}) ESCAPE '\\'`);
    }
    if (query.outcome) {
      params.push(query.outcome);
      conditions.push(`outcome = $${params.length}`);
    }
    if (query.traceId) {
      params.push(query.traceId);
      conditions.push(`trace_id = $${params.length}`);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const countRows = await this.db.query<{ total: string }>(
      `SELECT COUNT(*)::text AS total FROM abi_operation_audit_log ${whereClause}`,
      params,
    );
    const total = Number.parseInt(countRows[0]?.total ?? '0', 10);

    const offset = (query.page - 1) * query.pageSize;
    const listParams = [...params, query.pageSize, offset];
    const rows = await this.db.query<OperationAuditRow>(
      `SELECT id, occurred_at, trace_id, actor_user_id, actor_username, action,
              resource_kind, resource_id, outcome, http_method, http_path,
              ip_address, user_agent, detail
       FROM abi_operation_audit_log
       ${whereClause}
       ORDER BY occurred_at DESC, id DESC
       LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
      listParams,
    );

    const items: OperationAuditItem[] = rows.map((row) => ({
      id: row.id,
      occurredAt: toIsoString(row.occurred_at),
      traceId: row.trace_id,
      actorUserId: row.actor_user_id,
      actorUsername: row.actor_username ? redactSensitiveText(row.actor_username) : null,
      action: row.action,
      resourceKind: row.resource_kind,
      resourceId: row.resource_id,
      outcome: row.outcome,
      httpMethod: row.http_method,
      httpPath: row.http_path ? redactSensitiveText(row.http_path) : null,
      ipAddress: row.ip_address,
      userAgent: row.user_agent ? redactSensitiveText(row.user_agent) : null,
      detail: redactAuditDetail(row.detail),
    }));

    return {
      items,
      total,
      page: query.page,
      pageSize: query.pageSize,
    };
  }

  async queryAccessLogs(query: AccessAuditQuery): Promise<AccessAuditListResponse> {
    assertValidTimeRange(query.from, query.to);

    const conditions: string[] = [];
    const params: unknown[] = [];

    if (query.from) {
      params.push(new Date(query.from));
      conditions.push(`occurred_at >= $${params.length}`);
    }
    if (query.to) {
      params.push(new Date(query.to));
      conditions.push(`occurred_at <= $${params.length}`);
    }
    if (query.username) {
      params.push(`%${escapeLikePattern(query.username)}%`);
      conditions.push(`LOWER(username_attempted) LIKE LOWER($${params.length}) ESCAPE '\\'`);
    }
    if (query.eventType) {
      params.push(`%${escapeLikePattern(query.eventType)}%`);
      conditions.push(`LOWER(event_type) LIKE LOWER($${params.length}) ESCAPE '\\'`);
    }
    if (query.outcome) {
      params.push(query.outcome);
      conditions.push(`outcome = $${params.length}`);
    }
    if (query.traceId) {
      params.push(query.traceId);
      conditions.push(`trace_id = $${params.length}`);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const countRows = await this.db.query<{ total: string }>(
      `SELECT COUNT(*)::text AS total FROM abi_access_log ${whereClause}`,
      params,
    );
    const total = Number.parseInt(countRows[0]?.total ?? '0', 10);

    const offset = (query.page - 1) * query.pageSize;
    const listParams = [...params, query.pageSize, offset];
    const rows = await this.db.query<AccessAuditRow>(
      `SELECT id, occurred_at, trace_id, event_type, user_id, username_attempted,
              session_id, outcome, reason_code, ip_address, user_agent
       FROM abi_access_log
       ${whereClause}
       ORDER BY occurred_at DESC, id DESC
       LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
      listParams,
    );

    const items: AccessAuditItem[] = rows.map((row) => ({
      id: row.id,
      occurredAt: toIsoString(row.occurred_at),
      traceId: row.trace_id,
      eventType: row.event_type,
      userId: row.user_id,
      usernameAttempted: row.username_attempted
        ? redactSensitiveText(row.username_attempted)
        : null,
      sessionId: row.session_id,
      outcome: row.outcome,
      reasonCode: row.reason_code,
      ipAddress: row.ip_address,
      userAgent: row.user_agent ? redactSensitiveText(row.user_agent) : null,
    }));

    return {
      items,
      total,
      page: query.page,
      pageSize: query.pageSize,
    };
  }
}
