import type {
  ConversationDetail,
  ConversationListQuery,
  ConversationListResponse,
  ConversationMessagesResponse,
  ConversationStatus,
  CreateConversationRequest,
  CreateConversationResponse,
  DeleteConversationResponse,
  ModelCurrency,
  ModelProviderProtocol,
  ModelRecipient,
  RenameConversationRequest,
  TaskAction,
  TaskMessageItem,
  TaskMessageRole,
  TaskMessageStatus,
  TaskStatus,
  TaskSummaryItem,
  TaskTerminationCategory,
} from '@abi/shared';
import {
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { unpackMutationRows } from '../core/database/pg-helpers.js';
import { PlatformDatabaseService } from '../core/database/platform-database.service.js';
import type { MutationAuditMeta } from '../core/http/mutation-meta.js';
import type { AuthContext } from '../identity/index.js';
import { AuditWriteService } from '../system/audit/audit-write.service.js';

interface ConversationRow {
  id: string;
  owner_user_id: string;
  client_creation_id: string;
  title: string;
  status: ConversationStatus;
  last_activity_at: Date | string;
  created_at: Date | string;
  updated_at: Date | string;
}

function toIsoString(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function toConversationDetail(row: ConversationRow): ConversationDetail {
  return {
    id: row.id,
    clientCreationId: row.client_creation_id,
    title: row.title,
    status: row.status,
    lastActivityAt: toIsoString(row.last_activity_at),
    createdAt: toIsoString(row.created_at),
    updatedAt: toIsoString(row.updated_at),
  };
}

class CrossUserDeniedError extends Error {
  constructor(
    readonly conversationId: string,
    readonly attemptedAction:
      | 'conversation.read'
      | 'conversation.rename'
      | 'conversation.archive'
      | 'conversation.restore'
      | 'conversation.delete',
  ) {
    super('Cross-user conversation access denied');
  }
}

interface ConversationMessageRow {
  id: string;
  task_id: string;
  role: TaskMessageRole;
  status: TaskMessageStatus;
  content: string;
  covered_event_seq: number | string;
  termination_category: TaskTerminationCategory | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface ConversationTaskSummaryRow {
  id: string;
  client_request_id: string;
  action: TaskAction;
  related_task_id: string | null;
  status: TaskStatus;
  reason_code: string | null;
  termination_category: TaskTerminationCategory | null;
  model_id: string | null;
  provider_id: string | null;
  config_snapshot: {
    providerId?: string;
    providerName?: string;
    protocol?: ModelProviderProtocol;
    providerConfigVersion?: number;
    displayName?: string;
    currency?: ModelCurrency;
  } | null;
  model_calls_used: number;
  last_error_code: string | null;
  last_error_message_key: string | null;
  accepted_at: Date | string;
  started_at: Date | string | null;
  finished_at: Date | string | null;
  usage_available: boolean | null;
  usage_all_available: boolean | null;
  usage_row_count: number | string | null;
  input_tokens: number | string | null;
  output_tokens: number | string | null;
  cache_read_tokens: number | string | null;
  cache_write_tokens: number | string | null;
  estimated_cost: string | null;
  usage_currency: ModelCurrency | null;
}

function toNullableInt(value: number | string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : null;
}

function toNullableIso(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return toIsoString(value);
}

@Injectable()
export class ConversationsService {
  constructor(
    @Inject(PlatformDatabaseService) private readonly db: PlatformDatabaseService,
    @Inject(AuditWriteService) private readonly audit: AuditWriteService,
  ) {}

  async createOrGetConversation(
    auth: AuthContext,
    input: CreateConversationRequest,
  ): Promise<CreateConversationResponse> {
    const initialTitle = input.title ?? '';

    const inserted = (await this.db.query(
      `INSERT INTO abi_agent_conversation (
         owner_user_id,
         client_creation_id,
         title,
         status,
         last_activity_at,
         created_at,
         updated_at
       )
       VALUES ($1, $2, $3, 'active', now(), now(), now())
       ON CONFLICT (owner_user_id, client_creation_id) DO NOTHING
       RETURNING
         id,
         owner_user_id,
         client_creation_id,
         title,
         status,
         last_activity_at,
         created_at,
         updated_at`,
      [auth.userId, input.clientCreationId, initialTitle],
    )) as ConversationRow[];

    if (inserted[0]) {
      return {
        conversation: toConversationDetail(inserted[0]),
        created: true,
      };
    }

    const existing = (await this.db.query(
      `SELECT
         id,
         owner_user_id,
         client_creation_id,
         title,
         status,
         last_activity_at,
         created_at,
         updated_at
       FROM abi_agent_conversation
       WHERE owner_user_id = $1 AND client_creation_id = $2
       LIMIT 1`,
      [auth.userId, input.clientCreationId],
    )) as ConversationRow[];

    if (!existing[0]) {
      throw new NotFoundException({
        errorCode: 'NOT_FOUND',
        messageKey: 'conversation.notFound',
      });
    }

    return {
      conversation: toConversationDetail(existing[0]),
      created: false,
    };
  }

  async listConversations(
    auth: AuthContext,
    query: ConversationListQuery,
  ): Promise<ConversationListResponse> {
    const offset = (query.page - 1) * query.pageSize;
    const filterStatus = query.status;

    const countRows = (await this.db.query(
      filterStatus
        ? `SELECT COUNT(*)::int AS total
           FROM abi_agent_conversation
           WHERE owner_user_id = $1 AND status = $2`
        : `SELECT COUNT(*)::int AS total
           FROM abi_agent_conversation
           WHERE owner_user_id = $1`,
      filterStatus ? [auth.userId, filterStatus] : [auth.userId],
    )) as Array<{ total: number | string }>;

    const total = Number(countRows[0]?.total ?? 0);

    const rows = (await this.db.query(
      filterStatus
        ? `SELECT
             id,
             owner_user_id,
             client_creation_id,
             title,
             status,
             last_activity_at,
             created_at,
             updated_at
           FROM abi_agent_conversation
           WHERE owner_user_id = $1 AND status = $2
           ORDER BY last_activity_at DESC, created_at DESC, id DESC
           LIMIT $3 OFFSET $4`
        : `SELECT
             id,
             owner_user_id,
             client_creation_id,
             title,
             status,
             last_activity_at,
             created_at,
             updated_at
           FROM abi_agent_conversation
           WHERE owner_user_id = $1
           ORDER BY last_activity_at DESC, created_at DESC, id DESC
           LIMIT $2 OFFSET $3`,
      filterStatus
        ? [auth.userId, filterStatus, query.pageSize, offset]
        : [auth.userId, query.pageSize, offset],
    )) as ConversationRow[];

    return {
      items: rows.map(toConversationDetail),
      total,
      page: query.page,
      pageSize: query.pageSize,
    };
  }

  async getConversation(
    auth: AuthContext,
    conversationId: string,
    meta: MutationAuditMeta,
  ): Promise<ConversationDetail> {
    const rows = (await this.db.query(
      `SELECT
         id,
         owner_user_id,
         client_creation_id,
         title,
         status,
         last_activity_at,
         created_at,
         updated_at
       FROM abi_agent_conversation
       WHERE id = $1
       LIMIT 1`,
      [conversationId],
    )) as ConversationRow[];

    const row = rows[0];
    if (!row) {
      throw new NotFoundException({
        errorCode: 'NOT_FOUND',
        messageKey: 'conversation.notFound',
      });
    }

    if (row.owner_user_id !== auth.userId) {
      await this.auditCrossUserDenied(auth, conversationId, 'conversation.read', meta);
      throw new NotFoundException({
        errorCode: 'NOT_FOUND',
        messageKey: 'conversation.notFound',
      });
    }

    return toConversationDetail(row);
  }

  async renameConversation(
    auth: AuthContext,
    conversationId: string,
    input: RenameConversationRequest,
    meta: MutationAuditMeta,
  ): Promise<ConversationDetail> {
    const updated = unpackMutationRows<ConversationRow>(
      await this.db.query(
        `UPDATE abi_agent_conversation
         SET title = $1, updated_at = now()
         WHERE id = $2 AND owner_user_id = $3
         RETURNING
           id,
           owner_user_id,
           client_creation_id,
           title,
           status,
           last_activity_at,
           created_at,
           updated_at`,
        [input.title, conversationId, auth.userId],
      ),
    );

    if (updated[0]) {
      return toConversationDetail(updated[0]);
    }

    const exists = (await this.db.query(
      `SELECT owner_user_id
       FROM abi_agent_conversation
       WHERE id = $1
       LIMIT 1`,
      [conversationId],
    )) as Array<{ owner_user_id: string }>;

    if (exists[0] && exists[0].owner_user_id !== auth.userId) {
      await this.auditCrossUserDenied(auth, conversationId, 'conversation.rename', meta);
    }

    throw new NotFoundException({
      errorCode: 'NOT_FOUND',
      messageKey: 'conversation.notFound',
    });
  }

  async archiveConversation(
    auth: AuthContext,
    conversationId: string,
    meta: MutationAuditMeta,
  ): Promise<ConversationDetail> {
    try {
      return await this.db.runInTransaction(async (manager) => {
        const rows = (await manager.query(
          `SELECT
             id,
             owner_user_id,
             client_creation_id,
             title,
             status,
             last_activity_at,
             created_at,
             updated_at
           FROM abi_agent_conversation
           WHERE id = $1
           FOR UPDATE`,
          [conversationId],
        )) as ConversationRow[];

        const row = rows[0];
        if (!row) {
          throw new NotFoundException({
            errorCode: 'NOT_FOUND',
            messageKey: 'conversation.notFound',
          });
        }
        if (row.owner_user_id !== auth.userId) {
          throw new CrossUserDeniedError(conversationId, 'conversation.archive');
        }
        if (row.status === 'archived') {
          return toConversationDetail(row);
        }

        const activeRows = (await manager.query(
          `SELECT 1 AS active
           FROM abi_agent_task
           WHERE conversation_id = $1
             AND status IN ('accepted', 'running', 'cancelling')
           LIMIT 1`,
          [conversationId],
        )) as Array<{ active: number }>;

        if (activeRows.length > 0) {
          throw new ConflictException({
            errorCode: 'CONFLICT',
            messageKey: 'conversation.activeTaskExists',
          });
        }

        const updated = unpackMutationRows<ConversationRow>(
          await manager.query(
            `UPDATE abi_agent_conversation
             SET status = 'archived', updated_at = now()
             WHERE id = $1
             RETURNING
               id,
               owner_user_id,
               client_creation_id,
               title,
               status,
               last_activity_at,
               created_at,
               updated_at`,
            [conversationId],
          ),
        );

        await this.audit.recordOperation(
          {
            actorUserId: auth.userId,
            actorUsername: auth.username,
            action: 'conversation.archive',
            resourceKind: 'conversation',
            resourceId: conversationId,
            outcome: 'allowed',
            httpMethod: meta.httpMethod,
            httpPath: meta.httpPath,
            ipAddress: meta.ipAddress,
            userAgent: meta.userAgent,
            detail: { previousStatus: row.status, nextStatus: 'archived' },
          },
          manager,
        );

        return toConversationDetail(updated[0]!);
      });
    } catch (error) {
      if (error instanceof CrossUserDeniedError) {
        await this.auditCrossUserDenied(auth, error.conversationId, error.attemptedAction, meta);
        throw new NotFoundException({
          errorCode: 'NOT_FOUND',
          messageKey: 'conversation.notFound',
        });
      }
      throw error;
    }
  }

  async restoreConversation(
    auth: AuthContext,
    conversationId: string,
    meta: MutationAuditMeta,
  ): Promise<ConversationDetail> {
    try {
      return await this.db.runInTransaction(async (manager) => {
        const rows = (await manager.query(
          `SELECT
             id,
             owner_user_id,
             client_creation_id,
             title,
             status,
             last_activity_at,
             created_at,
             updated_at
           FROM abi_agent_conversation
           WHERE id = $1
           FOR UPDATE`,
          [conversationId],
        )) as ConversationRow[];

        const row = rows[0];
        if (!row) {
          throw new NotFoundException({
            errorCode: 'NOT_FOUND',
            messageKey: 'conversation.notFound',
          });
        }
        if (row.owner_user_id !== auth.userId) {
          throw new CrossUserDeniedError(conversationId, 'conversation.restore');
        }
        if (row.status === 'active') {
          return toConversationDetail(row);
        }

        const updated = unpackMutationRows<ConversationRow>(
          await manager.query(
            `UPDATE abi_agent_conversation
             SET status = 'active', updated_at = now()
             WHERE id = $1
             RETURNING
               id,
               owner_user_id,
               client_creation_id,
               title,
               status,
               last_activity_at,
               created_at,
               updated_at`,
            [conversationId],
          ),
        );

        await this.audit.recordOperation(
          {
            actorUserId: auth.userId,
            actorUsername: auth.username,
            action: 'conversation.restore',
            resourceKind: 'conversation',
            resourceId: conversationId,
            outcome: 'allowed',
            httpMethod: meta.httpMethod,
            httpPath: meta.httpPath,
            ipAddress: meta.ipAddress,
            userAgent: meta.userAgent,
            detail: { previousStatus: row.status, nextStatus: 'active' },
          },
          manager,
        );

        return toConversationDetail(updated[0]!);
      });
    } catch (error) {
      if (error instanceof CrossUserDeniedError) {
        await this.auditCrossUserDenied(auth, error.conversationId, error.attemptedAction, meta);
        throw new NotFoundException({
          errorCode: 'NOT_FOUND',
          messageKey: 'conversation.notFound',
        });
      }
      throw error;
    }
  }

  /**
   * Immediately removes a conversation and cascades to tasks, messages, events, and request seals.
   * Model usage records, audit logs, and consumed rate-limit buckets are preserved independently.
   */
  async deleteConversation(
    auth: AuthContext,
    conversationId: string,
    meta: MutationAuditMeta,
  ): Promise<DeleteConversationResponse> {
    try {
      return await this.db.runInTransaction(async (manager) => {
        const rows = (await manager.query(
          `SELECT id, owner_user_id, status
           FROM abi_agent_conversation
           WHERE id = $1
           FOR UPDATE`,
          [conversationId],
        )) as Array<{ id: string; owner_user_id: string; status: ConversationStatus }>;

        const row = rows[0];
        if (!row) {
          throw new NotFoundException({
            errorCode: 'NOT_FOUND',
            messageKey: 'conversation.notFound',
          });
        }
        if (row.owner_user_id !== auth.userId) {
          throw new CrossUserDeniedError(conversationId, 'conversation.delete');
        }

        const activeRows = (await manager.query(
          `SELECT 1 AS active
           FROM abi_agent_task
           WHERE conversation_id = $1
             AND status IN ('accepted', 'running', 'cancelling')
           LIMIT 1`,
          [conversationId],
        )) as Array<{ active: number }>;

        if (activeRows.length > 0) {
          throw new ConflictException({
            errorCode: 'CONFLICT',
            messageKey: 'conversation.activeTaskExists',
          });
        }

        const countRows = (await manager.query(
          `SELECT
             (SELECT COUNT(*)::int FROM abi_agent_task WHERE conversation_id = $1) AS tasks,
             (SELECT COUNT(*)::int FROM abi_agent_message WHERE conversation_id = $1) AS messages,
             (SELECT COUNT(*)::int FROM abi_agent_task_event WHERE conversation_id = $1) AS events,
             (SELECT COUNT(*)::int FROM abi_agent_request_seal WHERE conversation_id = $1) AS seals`,
          [conversationId],
        )) as Array<{
          tasks: number | string;
          messages: number | string;
          events: number | string;
          seals: number | string;
        }>;

        const counts = countRows[0];
        const result: DeleteConversationResponse = {
          deleted: true,
          conversationId,
          deletedTasks: Number(counts?.tasks ?? 0),
          deletedMessages: Number(counts?.messages ?? 0),
          deletedEvents: Number(counts?.events ?? 0),
          deletedSeals: Number(counts?.seals ?? 0),
        };

        await manager.query(`DELETE FROM abi_agent_conversation WHERE id = $1`, [conversationId]);

        await this.audit.recordOperation(
          {
            actorUserId: auth.userId,
            actorUsername: auth.username,
            action: 'conversation.delete',
            resourceKind: 'conversation',
            resourceId: conversationId,
            outcome: 'allowed',
            httpMethod: meta.httpMethod,
            httpPath: meta.httpPath,
            ipAddress: meta.ipAddress,
            userAgent: meta.userAgent,
            detail: {
              previousStatus: row.status,
              deletedTasks: result.deletedTasks,
              deletedMessages: result.deletedMessages,
              deletedEvents: result.deletedEvents,
              deletedSeals: result.deletedSeals,
            },
          },
          manager,
        );

        return result;
      });
    } catch (error) {
      if (error instanceof CrossUserDeniedError) {
        await this.auditCrossUserDenied(auth, error.conversationId, error.attemptedAction, meta);
        throw new NotFoundException({
          errorCode: 'NOT_FOUND',
          messageKey: 'conversation.notFound',
        });
      }
      throw error;
    }
  }

  async listConversationMessages(
    auth: AuthContext,
    conversationId: string,
    meta: MutationAuditMeta,
  ): Promise<ConversationMessagesResponse> {
    // Reuses ownership check + cross-user denied audit.
    await this.getConversation(auth, conversationId, meta);

    const msgRows = (await this.db.query(
      `SELECT
         m.id,
         m.task_id,
         m.role,
         m.status,
         m.content,
         m.covered_event_seq,
         t.termination_category,
         m.created_at,
         m.updated_at
       FROM abi_agent_message m
       INNER JOIN abi_agent_task t ON t.id = m.task_id
       WHERE m.conversation_id = $1
         AND m.owner_user_id = $2
       ORDER BY m.created_at ASC, m.id ASC`,
      [conversationId, auth.userId],
    )) as ConversationMessageRow[];

    const taskRows = (await this.db.query(
      `SELECT
         t.id,
         t.client_request_id,
         t.action,
         t.related_task_id,
         t.status,
         t.reason_code,
         t.termination_category,
         t.model_id,
         t.provider_id,
         t.config_snapshot,
         t.model_calls_used,
         t.last_error_code,
         t.last_error_message_key,
         t.accepted_at,
         t.started_at,
         t.finished_at,
         BOOL_OR(u.usage_available) AS usage_available,
         BOOL_AND(u.usage_available) AS usage_all_available,
         COUNT(u.id)::int AS usage_row_count,
         CASE WHEN BOOL_OR(u.usage_available) THEN SUM(u.input_tokens) ELSE NULL END AS input_tokens,
         CASE WHEN BOOL_OR(u.usage_available) THEN SUM(u.output_tokens) ELSE NULL END AS output_tokens,
         CASE WHEN BOOL_OR(u.usage_available) THEN SUM(u.cache_read_tokens) ELSE NULL END AS cache_read_tokens,
         CASE WHEN BOOL_OR(u.usage_available) THEN SUM(u.cache_write_tokens) ELSE NULL END AS cache_write_tokens,
         CASE
           WHEN COUNT(u.id) > 0 AND BOOL_AND(u.estimated_cost IS NOT NULL)
           THEN SUM(u.estimated_cost)::text
           ELSE NULL
         END AS estimated_cost,
         MAX(u.currency) AS usage_currency
       FROM abi_agent_task t
       LEFT JOIN abi_model_usage u ON u.task_id = t.id AND u.purpose = 'chat'
       WHERE t.conversation_id = $1
         AND t.owner_user_id = $2
       GROUP BY t.id
       ORDER BY t.created_at ASC, t.id ASC`,
      [conversationId, auth.userId],
    )) as ConversationTaskSummaryRow[];

    const messages: TaskMessageItem[] = msgRows.map((row) => {
      const hiddenBySecurity =
        row.role === 'assistant' &&
        (row.status === 'hidden' || row.termination_category === 'security');
      return {
        id: row.id,
        taskId: row.task_id,
        role: row.role,
        status: hiddenBySecurity ? 'hidden' : row.status,
        content: hiddenBySecurity ? '' : row.content,
        coveredEventSeq: hiddenBySecurity ? 0 : Math.max(0, Number(row.covered_event_seq ?? 0) || 0),
        createdAt: toIsoString(row.created_at),
        updatedAt: toIsoString(row.updated_at),
      };
    });

    const tasks: TaskSummaryItem[] = taskRows.map((row) => {
      const startedIso = toNullableIso(row.started_at);
      const finishedIso = toNullableIso(row.finished_at);
      const durationMs =
        startedIso && finishedIso
          ? Math.max(0, new Date(finishedIso).getTime() - new Date(startedIso).getTime())
          : null;
      const usageAvailable = row.usage_available === true;
      const usageRowCount = Number(row.usage_row_count ?? 0);
      const usageComplete: 'complete' | 'partial' | 'unknown' =
        usageRowCount > 0 && row.usage_all_available === true
          ? 'complete'
          : usageAvailable
            ? 'partial'
            : 'unknown';
      return {
        id: row.id,
        clientRequestId: row.client_request_id,
        action: row.action,
        relatedTaskId: row.related_task_id ?? null,
        status: row.status,
        reasonCode: row.reason_code,
        terminationCategory: row.termination_category,
        modelId: row.model_id,
        modelDisplayName: row.config_snapshot?.displayName ?? null,
        providerName: row.config_snapshot?.providerName ?? null,
        modelCallsUsed: Number(row.model_calls_used ?? 0),
        durationMs,
        errorCode: row.last_error_code,
        errorMessageKey: row.last_error_message_key,
        usage: {
          usageAvailable,
          usageComplete,
          inputTokens: usageAvailable ? toNullableInt(row.input_tokens) : null,
          outputTokens: usageAvailable ? toNullableInt(row.output_tokens) : null,
          cacheReadTokens: usageAvailable ? toNullableInt(row.cache_read_tokens) : null,
          cacheWriteTokens: usageAvailable ? toNullableInt(row.cache_write_tokens) : null,
          currency: usageAvailable
            ? (row.usage_currency ?? row.config_snapshot?.currency ?? null)
            : null,
          estimatedCost: usageAvailable ? row.estimated_cost : null,
        },
        acceptedAt: toIsoString(row.accepted_at),
        startedAt: startedIso,
        finishedAt: finishedIso,
      };
    });

    const epochRows = (await this.db.query(
      `SELECT context_start_task_id
       FROM abi_agent_conversation
       WHERE id = $1 AND owner_user_id = $2
       LIMIT 1`,
      [conversationId, auth.userId],
    )) as Array<{ context_start_task_id: string | null }>;

    const latestTaskRow = taskRows[taskRows.length - 1] ?? null;
    const latestCfg = latestTaskRow?.config_snapshot;
    const lastRecipient: ModelRecipient | null =
      latestCfg?.providerId &&
      latestCfg.providerName &&
      latestCfg.protocol &&
      typeof latestCfg.providerConfigVersion === 'number'
        ? {
            providerId: latestCfg.providerId,
            providerName: latestCfg.providerName,
            protocol: latestCfg.protocol,
            providerConfigVersion: Number(latestCfg.providerConfigVersion),
          }
        : null;

    return {
      conversationId,
      messages,
      tasks,
      lastModelId: latestTaskRow?.model_id ?? null,
      lastRecipient,
      contextStartTaskId: epochRows[0]?.context_start_task_id ?? null,
    };
  }

  private async auditCrossUserDenied(
    auth: AuthContext,
    conversationId: string,
    attemptedAction:
      | 'conversation.read'
      | 'conversation.rename'
      | 'conversation.archive'
      | 'conversation.restore'
      | 'conversation.delete',
    meta: MutationAuditMeta,
  ): Promise<void> {
    await this.audit.recordOperationBestEffort({
      actorUserId: auth.userId,
      actorUsername: auth.username,
      action: 'conversation.cross_user_access_denied',
      resourceKind: 'conversation',
      resourceId: conversationId,
      outcome: 'denied',
      httpMethod: meta.httpMethod,
      httpPath: meta.httpPath,
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
      detail: {
        attemptedAction,
        reasonCode: 'NOT_OWNER',
      },
    });
  }
}
