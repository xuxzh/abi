import {
  ApprovedScopeResponseSchema,
  DataSourceListResponseSchema,
  DataSourceSummarySchema,
  DemoSourceProvisionResponseSchema,
  DemoSourceRemoveResponseSchema,
  DialectListResponseSchema,
  RawSchemaWithScopeResponseSchema,
  SchemaSnapshotSchema,
  TestDataSourceConnectionResponseSchema,
  type ApprovedScopeColumnUpdate,
  type ApprovedScopeResponse,
  type CreateDataSourceRequest,
  type DataSourceListQuery,
  type DataSourceListResponse,
  type DataSourceSummary,
  type DemoSourceProvisionResponse,
  type DemoSourceRemoveResponse,
  type DialectCapabilities,
  type RawSchemaWithScopeResponse,
  type SchemaSnapshot,
  type TestDataSourceConnectionRequest,
  type TestDataSourceConnectionResponse,
  type UpdateDataSourceRequest,
} from '@abi/shared';
import { z } from 'zod';
import { fetchApiData } from '@/lib/http';

export const DATA_SOURCES_QUERY_KEY = ['data-sources'] as const;
export const DATA_SOURCE_DIALECTS_QUERY_KEY = ['data-sources', 'dialects'] as const;

export function dataSourcesListQueryKey(filters: Partial<DataSourceListQuery>) {
  return ['data-sources', 'list', filters] as const;
}

export function dataSourceRawSchemaQueryKey(dataSourceId: string) {
  return ['data-sources', 'schema-raw', dataSourceId] as const;
}

const DeleteDataSourceResponseSchema = z
  .object({
    id: z.string().uuid(),
    deleted: z.literal(true),
    revokedGrantCount: z.number().int().min(0),
  })
  .strict();

export type DeleteDataSourceResponse = z.infer<typeof DeleteDataSourceResponseSchema>;

export async function fetchDialects(signal?: AbortSignal): Promise<DialectCapabilities[]> {
  const res = await fetchApiData('/api/v1/data-sources/dialects', DialectListResponseSchema, {
    method: 'GET',
    signal,
  });
  return res.dialects;
}

export async function fetchDataSources(
  filters: Partial<DataSourceListQuery>,
  signal?: AbortSignal,
): Promise<DataSourceListResponse> {
  const params = new URLSearchParams();
  if (filters.dialect) params.set('dialect', filters.dialect);
  if (filters.status) params.set('status', filters.status);
  if (filters.isDemo !== undefined) params.set('isDemo', String(filters.isDemo));
  if (filters.search) params.set('search', filters.search);
  if (filters.page) params.set('page', String(filters.page));
  if (filters.pageSize) params.set('pageSize', String(filters.pageSize));
  const qs = params.toString();
  return fetchApiData(
    `/api/v1/data-sources${qs ? `?${qs}` : ''}`,
    DataSourceListResponseSchema,
    { method: 'GET', signal },
  );
}

export async function fetchDataSource(
  id: string,
  signal?: AbortSignal,
): Promise<DataSourceSummary> {
  return fetchApiData(`/api/v1/data-sources/${id}`, DataSourceSummarySchema, {
    method: 'GET',
    signal,
  });
}

export async function createDataSource(
  input: CreateDataSourceRequest,
): Promise<DataSourceSummary> {
  return fetchApiData('/api/v1/data-sources', DataSourceSummarySchema, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
}

export async function updateDataSource(
  id: string,
  input: UpdateDataSourceRequest,
): Promise<DataSourceSummary> {
  return fetchApiData(`/api/v1/data-sources/${id}`, DataSourceSummarySchema, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
}

export async function enableDataSource(id: string): Promise<DataSourceSummary> {
  return fetchApiData(`/api/v1/data-sources/${id}/enable`, DataSourceSummarySchema, {
    method: 'POST',
  });
}

export async function disableDataSource(id: string): Promise<DataSourceSummary> {
  return fetchApiData(`/api/v1/data-sources/${id}/disable`, DataSourceSummarySchema, {
    method: 'POST',
  });
}

export async function deleteDataSource(id: string): Promise<DeleteDataSourceResponse> {
  return fetchApiData(`/api/v1/data-sources/${id}`, DeleteDataSourceResponseSchema, {
    method: 'DELETE',
  });
}

export async function testDataSourceConnection(
  input: TestDataSourceConnectionRequest,
  signal?: AbortSignal,
): Promise<TestDataSourceConnectionResponse> {
  return fetchApiData(
    '/api/v1/data-sources/test-connection',
    TestDataSourceConnectionResponseSchema,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
      signal,
    },
  );
}

export async function syncDataSourceSchema(
  id: string,
  signal?: AbortSignal,
): Promise<SchemaSnapshot> {
  return fetchApiData(`/api/v1/data-sources/${id}/sync-schema`, SchemaSnapshotSchema, {
    method: 'POST',
    signal,
  });
}

export async function fetchRawSchemaWithScope(
  id: string,
  signal?: AbortSignal,
): Promise<RawSchemaWithScopeResponse> {
  return fetchApiData(`/api/v1/data-sources/${id}/schema/raw`, RawSchemaWithScopeResponseSchema, {
    method: 'GET',
    signal,
  });
}

export async function updateApprovedScope(
  id: string,
  columns: ApprovedScopeColumnUpdate[],
): Promise<ApprovedScopeResponse> {
  return fetchApiData(`/api/v1/data-sources/${id}/approved-scope`, ApprovedScopeResponseSchema, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ columns }),
  });
}

export async function provisionDemoSource(
  signal?: AbortSignal,
): Promise<DemoSourceProvisionResponse> {
  return fetchApiData('/api/v1/data-sources/demo/provision', DemoSourceProvisionResponseSchema, {
    method: 'POST',
    signal,
  });
}

export async function removeDemoSource(): Promise<DemoSourceRemoveResponse> {
  return fetchApiData('/api/v1/data-sources/demo', DemoSourceRemoveResponseSchema, {
    method: 'DELETE',
  });
}
