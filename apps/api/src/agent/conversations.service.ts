import type {
  ConversationDetail,
  ConversationListQuery,
  ConversationListResponse,
  ConversationStatus,
  CreateConversationRequest,
  CreateConversationResponse,
  DeleteConversationResponse,
  RenameConversationRequest,
} from '@abi/shared';
import {
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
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

function extractRows<T>(result: unknown): T[] {
  if (!Array.isArray(result)) {
    return [];
  }
  // TypeORM pg driver returns [rows, affectedCount] for UPDATE ... RETURNING.
  if (result.length === 2 && Array.isArray(result[0]) && typeof result[1] === 'number') {
    return result[0] as T[];
  }
  return result as T[];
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
    const updated = extractRows<ConversationRow>(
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

        const updated = extractRows<ConversationRow>(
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

        const updated = extractRows<ConversationRow>(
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
