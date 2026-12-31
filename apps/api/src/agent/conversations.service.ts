import type {
  ConversationDetail,
  ConversationListQuery,
  ConversationListResponse,
  ConversationStatus,
  CreateConversationRequest,
  CreateConversationResponse,
  RenameConversationRequest,
} from '@abi/shared';
import { Inject, Injectable, NotFoundException } from '@nestjs/common';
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

    const countRows = (await this.db.query(
      `SELECT COUNT(*)::int AS total
       FROM abi_agent_conversation
       WHERE owner_user_id = $1`,
      [auth.userId],
    )) as Array<{ total: number | string }>;

    const total = Number(countRows[0]?.total ?? 0);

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
       WHERE owner_user_id = $1
       ORDER BY last_activity_at DESC, created_at DESC, id DESC
       LIMIT $2 OFFSET $3`,
      [auth.userId, query.pageSize, offset],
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

  private async auditCrossUserDenied(
    auth: AuthContext,
    conversationId: string,
    attemptedAction: 'conversation.read' | 'conversation.rename',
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
