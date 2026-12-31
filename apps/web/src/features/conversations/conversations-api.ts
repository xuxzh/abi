import {
  ConversationDetailSchema,
  ConversationListResponseSchema,
  ConversationMessagesResponseSchema,
  CreateConversationResponseSchema,
  SubmitTaskResponseSchema,
  type ConversationDetail,
  type ConversationListQuery,
  type ConversationListResponse,
  type ConversationMessagesResponse,
  type CreateConversationRequest,
  type CreateConversationResponse,
  type RenameConversationRequest,
  type SubmitTaskRequest,
  type SubmitTaskResponse,
} from '@abi/shared';
import type { QueryClient } from '@tanstack/react-query';
import { fetchApiData } from '@/lib/http';

export const CONVERSATIONS_QUERY_KEY = ['conversations'] as const;

export const DEFAULT_RECENT_CONVERSATIONS_QUERY: ConversationListQuery = {
  page: 1,
  pageSize: 50,
};

export function conversationsListQueryKey(query: ConversationListQuery = DEFAULT_RECENT_CONVERSATIONS_QUERY) {
  return [...CONVERSATIONS_QUERY_KEY, 'list', query.page, query.pageSize] as const;
}

export function conversationDetailQueryKey(conversationId: string) {
  return [...CONVERSATIONS_QUERY_KEY, 'detail', conversationId] as const;
}

export function conversationMessagesQueryKey(conversationId: string) {
  return [...CONVERSATIONS_QUERY_KEY, 'messages', conversationId] as const;
}

export async function fetchConversations(
  query: ConversationListQuery = DEFAULT_RECENT_CONVERSATIONS_QUERY,
  signal?: AbortSignal,
): Promise<ConversationListResponse> {
  const params = new URLSearchParams({
    page: String(query.page),
    pageSize: String(query.pageSize),
  });
  return fetchApiData(`/api/v1/conversations?${params.toString()}`, ConversationListResponseSchema, {
    method: 'GET',
    signal,
  });
}

export async function fetchConversationDetail(
  conversationId: string,
  signal?: AbortSignal,
): Promise<ConversationDetail> {
  return fetchApiData(
    `/api/v1/conversations/${encodeURIComponent(conversationId)}`,
    ConversationDetailSchema,
    {
      method: 'GET',
      signal,
    },
  );
}

export async function createConversation(
  request: CreateConversationRequest,
  signal?: AbortSignal,
): Promise<CreateConversationResponse> {
  return fetchApiData('/api/v1/conversations', CreateConversationResponseSchema, {
    method: 'POST',
    body: JSON.stringify(request),
    signal,
  });
}

export async function renameConversation(
  conversationId: string,
  request: RenameConversationRequest,
): Promise<ConversationDetail> {
  return fetchApiData(
    `/api/v1/conversations/${encodeURIComponent(conversationId)}`,
    ConversationDetailSchema,
    {
      method: 'PATCH',
      body: JSON.stringify(request),
    },
  );
}

export async function fetchConversationMessages(
  conversationId: string,
  signal?: AbortSignal,
): Promise<ConversationMessagesResponse> {
  return fetchApiData(
    `/api/v1/conversations/${encodeURIComponent(conversationId)}/messages`,
    ConversationMessagesResponseSchema,
    {
      method: 'GET',
      signal,
    },
  );
}

export async function submitTask(
  conversationId: string,
  request: SubmitTaskRequest,
  signal?: AbortSignal,
): Promise<SubmitTaskResponse> {
  return fetchApiData(
    `/api/v1/conversations/${encodeURIComponent(conversationId)}/tasks`,
    SubmitTaskResponseSchema,
    {
      method: 'POST',
      body: JSON.stringify(request),
      signal,
    },
  );
}

export function syncConversationIntoCaches(
  queryClient: QueryClient,
  conversation: ConversationDetail,
): void {
  queryClient.setQueryData<ConversationDetail>(
    conversationDetailQueryKey(conversation.id),
    conversation,
  );
  queryClient.setQueriesData<ConversationListResponse>(
    { queryKey: [...CONVERSATIONS_QUERY_KEY, 'list'] },
    (existing) => {
      if (!existing) return existing;
      const index = existing.items.findIndex((item) => item.id === conversation.id);
      if (index === -1) {
        return {
          ...existing,
          total: existing.total + 1,
          items: [conversation, ...existing.items],
        };
      }
      const nextItems = [...existing.items];
      nextItems[index] = conversation;
      return {
        ...existing,
        items: nextItems,
      };
    },
  );
}
