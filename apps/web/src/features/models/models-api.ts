import {
  ArchiveModelProviderResponseSchema,
  ModelListResponseSchema,
  ModelProviderListResponseSchema,
  ModelProviderSummarySchema,
  ModelSummarySchema,
  TestModelProviderConnectionResponseSchema,
  type ArchiveModelProviderResponse,
  type CreateModelProviderRequest,
  type CreateModelRequest,
  type ModelListResponse,
  type ModelProviderListResponse,
  type ModelProviderSummary,
  type ModelSummary,
  type TestModelProviderConnectionRequest,
  type TestModelProviderConnectionResponse,
  type UpdateModelProviderRequest,
  type UpdateModelRequest,
} from '@abi/shared';
import { fetchApiData } from '@/lib/http';

export const MODEL_PROVIDERS_QUERY_KEY = ['model-providers'] as const;
export const MODELS_QUERY_KEY = ['models'] as const;

export function fetchModelProviders(
  includeArchived = false,
  signal?: AbortSignal,
): Promise<ModelProviderListResponse> {
  const qs = includeArchived ? '?includeArchived=true' : '';
  return fetchApiData(`/api/v1/model-providers${qs}`, ModelProviderListResponseSchema, { signal });
}

export function createModelProvider(
  input: CreateModelProviderRequest,
): Promise<ModelProviderSummary> {
  return fetchApiData('/api/v1/model-providers', ModelProviderSummarySchema, {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export function updateModelProvider(
  id: string,
  input: UpdateModelProviderRequest,
): Promise<ModelProviderSummary> {
  return fetchApiData(`/api/v1/model-providers/${id}`, ModelProviderSummarySchema, {
    method: 'PATCH',
    body: JSON.stringify(input),
  });
}

export function testModelProviderConnection(
  id: string,
  input: TestModelProviderConnectionRequest = {},
): Promise<TestModelProviderConnectionResponse> {
  return fetchApiData(
    `/api/v1/model-providers/${id}/test`,
    TestModelProviderConnectionResponseSchema,
    {
      method: 'POST',
      body: JSON.stringify(input),
    },
  );
}

export function disableModelProvider(id: string): Promise<ModelProviderSummary> {
  return fetchApiData(`/api/v1/model-providers/${id}/disable`, ModelProviderSummarySchema, {
    method: 'POST',
  });
}

export function enableModelProvider(id: string): Promise<ModelProviderSummary> {
  return fetchApiData(`/api/v1/model-providers/${id}/enable`, ModelProviderSummarySchema, {
    method: 'POST',
  });
}

export function archiveModelProvider(id: string): Promise<ArchiveModelProviderResponse> {
  return fetchApiData(
    `/api/v1/model-providers/${id}/archive`,
    ArchiveModelProviderResponseSchema,
    {
      method: 'POST',
    },
  );
}

export function fetchProviderModels(
  providerId: string,
  includeArchived = false,
  signal?: AbortSignal,
): Promise<ModelListResponse> {
  const qs = includeArchived ? '?includeArchived=true' : '';
  return fetchApiData(`/api/v1/model-providers/${providerId}/models${qs}`, ModelListResponseSchema, {
    signal,
  });
}

export function createModel(
  providerId: string,
  input: CreateModelRequest,
): Promise<ModelSummary> {
  return fetchApiData(`/api/v1/model-providers/${providerId}/models`, ModelSummarySchema, {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export function updateModel(id: string, input: UpdateModelRequest): Promise<ModelSummary> {
  return fetchApiData(`/api/v1/models/${id}`, ModelSummarySchema, {
    method: 'PATCH',
    body: JSON.stringify(input),
  });
}

export function disableModel(id: string): Promise<ModelSummary> {
  return fetchApiData(`/api/v1/models/${id}/disable`, ModelSummarySchema, {
    method: 'POST',
  });
}

export function enableModel(id: string): Promise<ModelSummary> {
  return fetchApiData(`/api/v1/models/${id}/enable`, ModelSummarySchema, {
    method: 'POST',
  });
}

export function archiveModel(id: string): Promise<ModelSummary> {
  return fetchApiData(`/api/v1/models/${id}/archive`, ModelSummarySchema, {
    method: 'POST',
  });
}
