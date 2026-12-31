import {
  CancelTaskResponseSchema,
  ConversationDetailSchema,
  ConversationListResponseSchema,
  ConversationMessagesResponseSchema,
  CreateConversationResponseSchema,
  SealRequestResponseSchema,
  SkillListResponseSchema,
  SubmitTaskResponseSchema,
  TaskReceiptSchema,
  TaskSnapshotResponseSchema,
  type CancelTaskResponse,
  type ConversationDetail,
  type ConversationListQuery,
  type ConversationListResponse,
  type ConversationMessagesResponse,
  type CreateConversationRequest,
  type CreateConversationResponse,
  type RenameConversationRequest,
  type SealRequestResponse,
  type SkillListResponse,
  type SubmitTaskRequest,
  type SubmitTaskResponse,
  type TaskReceipt,
  type TaskSnapshotResponse,
} from '@abi/shared';
import type { QueryClient } from '@tanstack/react-query';
import { ApiClientError, StaleSessionError, fetchApiData } from '@/lib/http';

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

export const SKILLS_QUERY_KEY = ['skills'] as const;

export async function fetchSkills(signal?: AbortSignal): Promise<SkillListResponse> {
  return fetchApiData('/api/v1/skills', SkillListResponseSchema, {
    method: 'GET',
    signal,
  });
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
    headers: { 'Content-Type': 'application/json' },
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
      headers: { 'Content-Type': 'application/json' },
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

export async function fetchTaskSnapshot(
  conversationId: string,
  taskId: string,
  signal?: AbortSignal,
): Promise<TaskSnapshotResponse> {
  return fetchApiData(
    `/api/v1/conversations/${encodeURIComponent(conversationId)}/tasks/${encodeURIComponent(taskId)}/snapshot`,
    TaskSnapshotResponseSchema,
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
      headers: { 'Content-Type': 'application/json' },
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

export type ReceiptLookupResult =
  | { readonly status: 'accepted'; readonly receipt: TaskReceipt }
  | { readonly status: 'sealed' }
  | { readonly status: 'not_found' }
  | { readonly status: 'network_error'; readonly message: string };

export async function lookupTaskReceipt(
  conversationId: string,
  clientRequestId: string,
  signal?: AbortSignal,
): Promise<ReceiptLookupResult> {
  try {
    const receipt = await fetchApiData(
      `/api/v1/conversations/${encodeURIComponent(conversationId)}/receipts/${encodeURIComponent(clientRequestId)}`,
      TaskReceiptSchema,
      {
        method: 'GET',
        signal,
      },
    );
    return { status: 'accepted', receipt };
  } catch (error) {
    if (error instanceof StaleSessionError) {
      throw error;
    }
    if (error instanceof ApiClientError) {
      if (error.status === 409 && error.messageKey === 'task.requestSealed') {
        return { status: 'sealed' };
      }
      if (error.status === 404 && error.messageKey === 'task.notFound') {
        return { status: 'not_found' };
      }
      return { status: 'network_error', message: error.message };
    }
    return {
      status: 'network_error',
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function sealTaskRequest(
  conversationId: string,
  clientRequestId: string,
  signal?: AbortSignal,
): Promise<SealRequestResponse> {
  return fetchApiData(
    `/api/v1/conversations/${encodeURIComponent(conversationId)}/requests/${encodeURIComponent(clientRequestId)}/seal`,
    SealRequestResponseSchema,
    {
      method: 'POST',
      signal,
    },
  );
}

export async function submitConversationTask(
  conversationId: string,
  request: SubmitTaskRequest,
  signal?: AbortSignal,
): Promise<SubmitTaskResponse> {
  return fetchApiData(
    `/api/v1/conversations/${encodeURIComponent(conversationId)}/tasks`,
    SubmitTaskResponseSchema,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(request),
      signal,
    },
  );
}

export async function cancelConversationTask(
  conversationId: string,
  taskId: string,
  signal?: AbortSignal,
): Promise<CancelTaskResponse> {
  return fetchApiData(
    `/api/v1/conversations/${encodeURIComponent(conversationId)}/tasks/${encodeURIComponent(taskId)}/cancel`,
    CancelTaskResponseSchema,
    {
      method: 'POST',
      signal,
    },
  );
}
