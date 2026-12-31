import { NotFoundException } from '@nestjs/common';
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
  const db = { query: vi.fn(queryImpl) } as unknown as PlatformDatabaseService;
  const audit = {
    recordOperationBestEffort: vi.fn(async () => undefined),
  } as unknown as AuditWriteService;
  const service = new ConversationsService(db, audit);
  return { service, db, audit };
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
});
