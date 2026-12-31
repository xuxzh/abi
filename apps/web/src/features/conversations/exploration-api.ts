import {
  ClearConfirmedContextResponseSchema,
  ConfirmedContextResponseSchema,
  ConversationExplorationSummarySchema,
  DataSourceListResponseSchema,
  ExplorationClarificationSchema,
  ExplorationQueryResultReadResponseSchema,
  type ClearConfirmedContextResponse,
  type ConfirmedContextResponse,
  type ConversationExplorationSummary,
  type DataSourceSummary,
  type ExplorationClarification,
  type ExplorationQueryResultReadResponse,
} from '@abi/shared';
import { fetchApiData } from '@/lib/http';

export const EXPLORATION_SOURCES_QUERY_KEY = ['exploration', 'data-sources'] as const;

export function explorationSummaryQueryKey(conversationId: string) {
  return ['conversations', 'exploration', conversationId] as const;
}

export function explorationResultQueryKey(resultId: string) {
  return ['exploration', 'result', resultId] as const;
}

export function confirmedContextQueryKey(conversationId: string) {
  return ['conversations', 'exploration', 'confirmed-context', conversationId] as const;
}

export async function fetchAuthorizedExplorationSources(
  signal?: AbortSignal,
): Promise<DataSourceSummary[]> {
  const res = await fetchApiData(
    '/api/v1/data-sources?status=active&pageSize=200',
    DataSourceListResponseSchema,
    { method: 'GET', signal },
  );
  return res.items.filter((ds) => ds.canUse && ds.status === 'active');
}

export async function fetchConversationExploration(
  conversationId: string,
  signal?: AbortSignal,
): Promise<ConversationExplorationSummary> {
  return fetchApiData(
    `/api/v1/conversations/${encodeURIComponent(conversationId)}/exploration`,
    ConversationExplorationSummarySchema,
    { method: 'GET', signal },
  );
}

export async function fetchExplorationResult(
  resultId: string,
  signal?: AbortSignal,
): Promise<ExplorationQueryResultReadResponse> {
  return fetchApiData(
    `/api/v1/exploration/results/${encodeURIComponent(resultId)}`,
    ExplorationQueryResultReadResponseSchema,
    { method: 'GET', signal },
  );
}

export async function fetchConfirmedContext(
  conversationId: string,
  signal?: AbortSignal,
): Promise<ConfirmedContextResponse> {
  return fetchApiData(
    `/api/v1/conversations/${encodeURIComponent(conversationId)}/exploration/confirmed-context`,
    ConfirmedContextResponseSchema,
    { method: 'GET', signal },
  );
}

export async function clearConfirmedContext(
  conversationId: string,
): Promise<ClearConfirmedContextResponse> {
  return fetchApiData(
    `/api/v1/conversations/${encodeURIComponent(conversationId)}/exploration/confirmed-context`,
    ClearConfirmedContextResponseSchema,
    { method: 'DELETE' },
  );
}

export async function dismissClarification(
  conversationId: string,
  clarificationId: string,
): Promise<ExplorationClarification> {
  return fetchApiData(
    `/api/v1/conversations/${encodeURIComponent(conversationId)}/exploration/clarifications/${encodeURIComponent(clarificationId)}/dismiss`,
    ExplorationClarificationSchema,
    { method: 'POST' },
  );
}
