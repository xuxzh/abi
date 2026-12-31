import {
  AvailableModelCatalogResponseSchema,
  ConfirmSemanticEntriesResponseSchema,
  GenerateSemanticSuggestionsResponseSchema,
  SemanticCatalogManageResponseSchema,
  SemanticColumnEntrySchema,
  SemanticRelationEntrySchema,
  SemanticTableEntrySchema,
  SemanticTermEntrySchema,
  type AvailableModelCatalogResponse,
  type ConfirmSemanticEntriesRequest,
  type ConfirmSemanticEntriesResponse,
  type CreateSemanticRelationRequest,
  type CreateSemanticTermRequest,
  type GenerateSemanticSuggestionsRequest,
  type GenerateSemanticSuggestionsResponse,
  type SemanticCatalogManageResponse,
  type SemanticColumnEntry,
  type SemanticRelationEntry,
  type SemanticTableEntry,
  type SemanticTermEntry,
  type UpdateSemanticRelationRequest,
  type UpdateSemanticTermRequest,
  type UpsertSemanticColumnRequest,
  type UpsertSemanticTableRequest,
} from '@abi/shared';
import { z } from 'zod';
import { fetchApiData } from '@/lib/http';

export function dataSourceSemanticsQueryKey(dataSourceId: string) {
  return ['data-sources', 'semantics', dataSourceId] as const;
}

export function semanticSuggestionModelsQueryKey(dataSourceId: string) {
  return ['data-sources', 'semantics', dataSourceId, 'models'] as const;
}

export async function fetchSemanticSuggestionModels(
  dataSourceId: string,
  signal?: AbortSignal,
): Promise<AvailableModelCatalogResponse> {
  return fetchApiData(
    `/api/v1/data-sources/${dataSourceId}/semantics/models`,
    AvailableModelCatalogResponseSchema,
    { method: 'GET', signal },
  );
}

export async function generateSemanticSuggestions(
  dataSourceId: string,
  input: GenerateSemanticSuggestionsRequest,
): Promise<GenerateSemanticSuggestionsResponse> {
  return fetchApiData(
    `/api/v1/data-sources/${dataSourceId}/semantics/suggestions`,
    GenerateSemanticSuggestionsResponseSchema,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    },
  );
}

const DeleteSemanticEntryResponseSchema = z
  .object({
    id: z.string().uuid(),
    deleted: z.literal(true),
  })
  .strict();

export async function fetchManageSemantics(
  dataSourceId: string,
  signal?: AbortSignal,
): Promise<SemanticCatalogManageResponse> {
  return fetchApiData(
    `/api/v1/data-sources/${dataSourceId}/semantics`,
    SemanticCatalogManageResponseSchema,
    { method: 'GET', signal },
  );
}

export async function upsertSemanticTable(
  dataSourceId: string,
  input: UpsertSemanticTableRequest,
): Promise<SemanticTableEntry> {
  return fetchApiData(
    `/api/v1/data-sources/${dataSourceId}/semantics/tables`,
    SemanticTableEntrySchema,
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    },
  );
}

export async function deleteSemanticTable(
  dataSourceId: string,
  entryId: string,
): Promise<{ id: string; deleted: true }> {
  return fetchApiData(
    `/api/v1/data-sources/${dataSourceId}/semantics/tables/${entryId}`,
    DeleteSemanticEntryResponseSchema,
    { method: 'DELETE' },
  );
}

export async function upsertSemanticColumn(
  dataSourceId: string,
  input: UpsertSemanticColumnRequest,
): Promise<SemanticColumnEntry> {
  return fetchApiData(
    `/api/v1/data-sources/${dataSourceId}/semantics/columns`,
    SemanticColumnEntrySchema,
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    },
  );
}

export async function deleteSemanticColumn(
  dataSourceId: string,
  entryId: string,
): Promise<{ id: string; deleted: true }> {
  return fetchApiData(
    `/api/v1/data-sources/${dataSourceId}/semantics/columns/${entryId}`,
    DeleteSemanticEntryResponseSchema,
    { method: 'DELETE' },
  );
}

export async function createSemanticRelation(
  dataSourceId: string,
  input: CreateSemanticRelationRequest,
): Promise<SemanticRelationEntry> {
  return fetchApiData(
    `/api/v1/data-sources/${dataSourceId}/semantics/relations`,
    SemanticRelationEntrySchema,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    },
  );
}

export async function updateSemanticRelation(
  dataSourceId: string,
  entryId: string,
  input: UpdateSemanticRelationRequest,
): Promise<SemanticRelationEntry> {
  return fetchApiData(
    `/api/v1/data-sources/${dataSourceId}/semantics/relations/${entryId}`,
    SemanticRelationEntrySchema,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    },
  );
}

export async function deleteSemanticRelation(
  dataSourceId: string,
  entryId: string,
): Promise<{ id: string; deleted: true }> {
  return fetchApiData(
    `/api/v1/data-sources/${dataSourceId}/semantics/relations/${entryId}`,
    DeleteSemanticEntryResponseSchema,
    { method: 'DELETE' },
  );
}

export async function createSemanticTerm(
  dataSourceId: string,
  input: CreateSemanticTermRequest,
): Promise<SemanticTermEntry> {
  return fetchApiData(
    `/api/v1/data-sources/${dataSourceId}/semantics/terms`,
    SemanticTermEntrySchema,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    },
  );
}

export async function updateSemanticTerm(
  dataSourceId: string,
  entryId: string,
  input: UpdateSemanticTermRequest,
): Promise<SemanticTermEntry> {
  return fetchApiData(
    `/api/v1/data-sources/${dataSourceId}/semantics/terms/${entryId}`,
    SemanticTermEntrySchema,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    },
  );
}

export async function deleteSemanticTerm(
  dataSourceId: string,
  entryId: string,
): Promise<{ id: string; deleted: true }> {
  return fetchApiData(
    `/api/v1/data-sources/${dataSourceId}/semantics/terms/${entryId}`,
    DeleteSemanticEntryResponseSchema,
    { method: 'DELETE' },
  );
}

export async function confirmSemanticEntries(
  dataSourceId: string,
  input: ConfirmSemanticEntriesRequest,
): Promise<ConfirmSemanticEntriesResponse> {
  return fetchApiData(
    `/api/v1/data-sources/${dataSourceId}/semantics/confirm`,
    ConfirmSemanticEntriesResponseSchema,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    },
  );
}
