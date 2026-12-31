import { ConflictException, NotFoundException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import type { PlatformDatabaseService } from '../core/database/platform-database.service.js';
import type { MutationAuditMeta } from '../core/http/mutation-meta.js';
import type { AuthContext } from '../identity/index.js';
import type { AuditWriteService } from '../system/audit/audit-write.service.js';
import { ConversationsService } from './conversations.service.js';

const USER_A: AuthContext = {
  userId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  sessionId: '10000000-0000-4000-8000-000000000001',
  tokenFamilyId: '20000000-0000-4000-8000-000000000001',
  username: 'alice',
  displayName: 'Alice',
  email: null,
  status: 'active',
  locale: 'zh-CN',
  roles: [],
  permissions: ['chat.use'],
};

const USER_B: AuthContext = {
  userId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  sessionId: '10000000-0000-4000-8000-000000000002',
  tokenFamilyId: '20000000-0000-4000-8000-000000000002',
  username: 'bob',
  displayName: 'Bob',
  email: null,
  status: 'active',
  locale: 'en',
  roles: [],
  permissions: ['chat.use', 'model.manage', 'audit.read'],
};

const META: MutationAuditMeta = {
  httpMethod: 'GET',
  httpPath: '/api/v1/conversations/conv-1',
  ipAddress: '127.0.0.1',
  userAgent: 'vitest',
};

function makeRow(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    owner_user_id: USER_A.userId,
    client_creation_id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    title: 'Q4 Analysis',
    status: 'active',
    last_activity_at: new Date('2026-12-31T08:00:00.000Z'),
    created_at: new Date('2026-12-31T08:00:00.000Z'),
    updated_at: new Date('2026-12-31T08:00:00.000Z'),
    ...overrides,
  };
}

function createHarness(queryImpl: (sql: string, params?: unknown[]) => Promise<unknown[]>) {
  const manager = { query: vi.fn(queryImpl) };
  const db = {
    query: vi.fn(queryImpl),
    runInTransaction: vi.fn(async <T>(fn: (m: typeof manager) => Promise<T>) => fn(manager)),
  } as unknown as PlatformDatabaseService;
  const audit = {
    recordOperation: vi.fn(async () => undefined),
    recordOperationBestEffort: vi.fn(async () => undefined),
  } as unknown as AuditWriteService;
  const service = new ConversationsService(db, audit);
  return { service, db, manager, audit };
}

describe('ConversationsService', () => {
  it('creates a new conversation on first clientCreationId', async () => {
    const row = makeRow();
    const { service } = createHarness(async () => [row]);

    const result = await service.createOrGetConversation(USER_A, {
      clientCreationId: row.client_creation_id,
      title: row.title,
    });

    expect(result.created).toBe(true);
    expect(result.conversation.id).toBe(row.id);
    expect(result.conversation.clientCreationId).toBe(row.client_creation_id);
  });

  it('returns existing conversation with created=false when clientCreationId collides for same owner', async () => {
    const row = makeRow();
    let call = 0;
    const { service } = createHarness(async () => {
      call += 1;
      return call === 1 ? [] : [row];
    });

    const result = await service.createOrGetConversation(USER_A, {
      clientCreationId: row.client_creation_id,
      title: 'Retry Title',
    });

    expect(result.created).toBe(false);
    expect(result.conversation.id).toBe(row.id);
    expect(result.conversation.title).toBe(row.title);
  });

  it('rejects cross-user read with NotFoundException and records audit event without leaking content', async () => {
    const row = makeRow({ owner_user_id: USER_A.userId, title: 'Secret Title' });
    const { service, audit } = createHarness(async () => [row]);

    await expect(service.getConversation(USER_B, row.id, META)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(audit.recordOperationBestEffort).toHaveBeenCalledWith(
      expect.objectContaining({
        actorUserId: USER_B.userId,
        action: 'conversation.cross_user_access_denied',
        resourceKind: 'conversation',
        resourceId: row.id,
        outcome: 'denied',
      }),
    );
    const auditArg = (audit.recordOperationBestEffort as ReturnType<typeof vi.fn>).mock.calls[0]?.[0];
    expect(JSON.stringify(auditArg)).not.toContain('Secret Title');
  });

  it('rejects cross-user rename with NotFoundException and records audit event', async () => {
    let call = 0;
    const { service, audit } = createHarness(async () => {
      call += 1;
      return call === 1 ? [] : [{ owner_user_id: USER_A.userId }];
    });

    await expect(
      service.renameConversation(
        USER_B,
        'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        { title: 'Hijacked' },
        { ...META, httpMethod: 'PATCH' },
      ),
    ).rejects.toBeInstanceOf(NotFoundException);

    expect(audit.recordOperationBestEffort).toHaveBeenCalledWith(
      expect.objectContaining({
        actorUserId: USER_B.userId,
        action: 'conversation.cross_user_access_denied',
        outcome: 'denied',
      }),
    );
  });

  it('lists conversations strictly scoped to the owner with pagination metadata', async () => {
    const row = makeRow();
    const { service, db } = createHarness(async (sql) => {
      if (sql.includes('COUNT(*)')) {
        return [{ total: 1 }];
      }
      return [row];
    });

    const result = await service.listConversations(USER_A, { page: 1, pageSize: 20 });
    expect(result.total).toBe(1);
    expect(result.items).toHaveLength(1);
    expect(result.items[0]?.id).toBe(row.id);
    expect(db.query).toHaveBeenCalledWith(expect.stringContaining('WHERE owner_user_id = $1'), [
      USER_A.userId,
    ]);
  });

  it('filters conversations by status when provided', async () => {
    const row = makeRow({ status: 'archived' });
    const { service, db } = createHarness(async (sql) => {
      if (sql.includes('COUNT(*)')) {
        return [{ total: 1 }];
      }
      return [row];
    });

    const result = await service.listConversations(USER_A, {
      page: 1,
      pageSize: 20,
      status: 'archived',
    });
    expect(result.items[0]?.status).toBe('archived');
    expect(db.query).toHaveBeenCalledWith(
      expect.stringContaining('WHERE owner_user_id = $1 AND status = $2'),
      [USER_A.userId, 'archived'],
    );
  });

  it('rejects archiving when an active task exists', async () => {
    const row = makeRow({ status: 'active' });
    const { service, audit } = createHarness(async (sql) => {
      if (sql.includes('FROM abi_agent_conversation')) {
        return [row];
      }
      if (sql.includes('FROM abi_agent_task')) {
        return [{ active: 1 }];
      }
      return [];
    });

    await expect(service.archiveConversation(USER_A, row.id, META)).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(audit.recordOperation).not.toHaveBeenCalled();
  });

  it('archives an idle conversation and audits without leaking title', async () => {
    const active = makeRow({ status: 'active', title: 'Private Q4 Plan' });
    const archived = makeRow({ status: 'archived', title: 'Private Q4 Plan' });
    const { service, audit } = createHarness(async (sql) => {
      if (sql.includes('FOR UPDATE')) {
        return [active];
      }
      if (sql.includes('FROM abi_agent_task')) {
        return [];
      }
      if (sql.includes('UPDATE abi_agent_conversation')) {
        return [[archived], 1];
      }
      return [];
    });

    const result = await service.archiveConversation(USER_A, active.id, META);
    expect(result.status).toBe('archived');
    expect(audit.recordOperation).toHaveBeenCalledWith(
      expect.objectContaining({
        actorUserId: USER_A.userId,
        action: 'conversation.archive',
        resourceId: active.id,
        outcome: 'allowed',
      }),
      expect.anything(),
    );
    expect(JSON.stringify((audit.recordOperation as ReturnType<typeof vi.fn>).mock.calls[0]?.[0])).not.toContain(
      'Private Q4 Plan',
    );
  });

  it('is idempotent when archiving an already archived conversation', async () => {
    const archived = makeRow({ status: 'archived' });
    const { service, audit } = createHarness(async () => [archived]);

    const result = await service.archiveConversation(USER_A, archived.id, META);
    expect(result.status).toBe('archived');
    expect(audit.recordOperation).not.toHaveBeenCalled();
  });

  it('rejects deleting when an active task exists', async () => {
    const row = makeRow({ status: 'active' });
    const { service, audit } = createHarness(async (sql) => {
      if (sql.includes('FROM abi_agent_conversation')) {
        return [row];
      }
      if (sql.includes('FROM abi_agent_task')) {
        return [{ active: 1 }];
      }
      return [];
    });

    await expect(service.deleteConversation(USER_A, row.id, META)).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(audit.recordOperation).not.toHaveBeenCalled();
  });

  it('rejects cross-user delete with NotFoundException and audits denied access', async () => {
    const row = makeRow({ owner_user_id: USER_A.userId });
    const { service, audit } = createHarness(async () => [row]);

    await expect(service.deleteConversation(USER_B, row.id, META)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(audit.recordOperationBestEffort).toHaveBeenCalledWith(
      expect.objectContaining({
        actorUserId: USER_B.userId,
        action: 'conversation.cross_user_access_denied',
        outcome: 'denied',
      }),
    );
  });
});
