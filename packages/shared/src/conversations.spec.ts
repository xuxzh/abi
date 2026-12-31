import { describe, expect, it } from 'vitest';
import {
  CONVERSATION_TITLE_MAX_LENGTH,
  ConversationListQuerySchema,
  CreateConversationRequestSchema,
  CreateConversationResponseSchema,
  DeleteConversationResponseSchema,
  RenameConversationRequestSchema,
} from './conversations.js';

describe('conversations shared contracts', () => {
  it('accepts valid create request with UUID and optional trimmed title', () => {
    const parsed = CreateConversationRequestSchema.parse({
      clientCreationId: '11111111-1111-4111-8111-111111111111',
      title: '  Sales Q4  ',
    });
    expect(parsed).toEqual({
      clientCreationId: '11111111-1111-4111-8111-111111111111',
      title: 'Sales Q4',
    });
  });

  it('rejects non-UUID clientCreationId and unknown properties', () => {
    expect(
      CreateConversationRequestSchema.safeParse({ clientCreationId: 'not-a-uuid' }).success,
    ).toBe(false);
    expect(
      CreateConversationRequestSchema.safeParse({
        clientCreationId: '11111111-1111-4111-8111-111111111111',
        extra: true,
      }).success,
    ).toBe(false);
  });

  it('trims rename title and rejects empty or overlong values', () => {
    expect(RenameConversationRequestSchema.parse({ title: '  Renamed  ' })).toEqual({
      title: 'Renamed',
    });
    expect(RenameConversationRequestSchema.safeParse({ title: '   ' }).success).toBe(false);
    expect(
      RenameConversationRequestSchema.safeParse({
        title: 'a'.repeat(CONVERSATION_TITLE_MAX_LENGTH + 1),
      }).success,
    ).toBe(false);
  });

  it('validates create response and pagination defaults', () => {
    const response = CreateConversationResponseSchema.parse({
      conversation: {
        id: '22222222-2222-4222-8222-222222222222',
        clientCreationId: '11111111-1111-4111-8111-111111111111',
        title: '',
        status: 'active',
        lastActivityAt: '2026-12-31T08:00:00.000Z',
        createdAt: '2026-12-31T08:00:00.000Z',
        updatedAt: '2026-12-31T08:00:00.000Z',
      },
      created: true,
    });
    expect(response.created).toBe(true);
    expect(ConversationListQuerySchema.parse({})).toEqual({ page: 1, pageSize: 20 });
    expect(ConversationListQuerySchema.parse({ status: 'archived', page: '2' })).toEqual({
      page: 2,
      pageSize: 20,
      status: 'archived',
    });
    expect(ConversationListQuerySchema.safeParse({ status: 'deleted' }).success).toBe(false);
    expect(
      DeleteConversationResponseSchema.parse({
        deleted: true,
        conversationId: '22222222-2222-4222-8222-222222222222',
        deletedTasks: 2,
        deletedMessages: 4,
        deletedEvents: 6,
        deletedSeals: 1,
      }).deleted,
    ).toBe(true);
  });
});
