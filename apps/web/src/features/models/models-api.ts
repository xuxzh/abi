import {
  ArchiveModelProviderResponseSchema,
  AvailableModelCatalogResponseSchema,
  DefaultModelSettingResponseSchema,
  ModelListResponseSchema,
  ModelProviderListResponseSchema,
  ModelProviderSummarySchema,
  ModelSummarySchema,
  ResourceGrantItemSchema,
  ResourceGrantListResponseSchema,
  TestModelProviderConnectionResponseSchema,
  type ArchiveModelProviderResponse,
  type AvailableModelCatalogResponse,
  type CreateModelProviderRequest,
  type CreateModelRequest,
  type DefaultModelSettingResponse,
  type ModelListResponse,
  type ModelProviderListResponse,
  type ModelProviderSummary,
  type ModelSummary,
  type ResourceGrantItem,
  type ResourceGrantListResponse,
  type TestModelProviderConnectionRequest,
  type TestModelProviderConnectionResponse,
  type UpdateModelProviderRequest,
  type UpdateModelRequest,
} from '@abi/shared';
import { fetchApiData } from '@/lib/http';

export const MODEL_PROVIDERS_QUERY_KEY = ['model-providers'] as const;
export const MODELS_QUERY_KEY = ['models'] as const;
export const DEFAULT_MODEL_QUERY_KEY = ['models', 'default'] as const;
export const AVAILABLE_MODELS_QUERY_KEY = ['models', 'available'] as const;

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
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
}

export function updateModelProvider(
  id: string,
  input: UpdateModelProviderRequest,
): Promise<ModelProviderSummary> {
  return fetchApiData(`/api/v1/model-providers/${id}`, ModelProviderSummarySchema, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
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
      headers: { 'Content-Type': 'application/json' },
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
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
}

export function updateModel(id: string, input: UpdateModelRequest): Promise<ModelSummary> {
  return fetchApiData(`/api/v1/models/${id}`, ModelSummarySchema, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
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

export function fetchAvailableModels(
  signal?: AbortSignal,
): Promise<AvailableModelCatalogResponse> {
  return fetchApiData('/api/v1/models/available', AvailableModelCatalogResponseSchema, {
    signal,
  });
}

export function fetchDefaultModel(signal?: AbortSignal): Promise<DefaultModelSettingResponse> {
  return fetchApiData('/api/v1/models/default', DefaultModelSettingResponseSchema, {
    signal,
  });
}

export function updateDefaultModel(
  modelId: string | null,
  version: number,
): Promise<DefaultModelSettingResponse> {
  return fetchApiData('/api/v1/models/default', DefaultModelSettingResponseSchema, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ modelId, version }),
  });
}

export function fetchModelGrants(
  modelId: string,
  signal?: AbortSignal,
): Promise<ResourceGrantListResponse> {
  return fetchApiData(`/api/v1/models/${modelId}/grants`, ResourceGrantListResponseSchema, {
    signal,
  });
}

export function createModelRoleGrant(
  modelId: string,
  roleId: string,
): Promise<ResourceGrantItem> {
  return fetchApiData(`/api/v1/models/${modelId}/grants`, ResourceGrantItemSchema, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ roleId }),
  });
}

export function revokeModelRoleGrant(
  modelId: string,
  grantId: string,
  reason = '',
): Promise<ResourceGrantItem> {
  return fetchApiData(
    `/api/v1/models/${modelId}/grants/${grantId}/revoke`,
    ResourceGrantItemSchema,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason }),
    },
  );
}
