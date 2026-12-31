import {
  ControlledQueryResponseSchema,
  DataSourceCatalogResponseSchema,
  DataSourceListResponseSchema,
  type ControlledQueryRequest,
  type ControlledQueryResponse,
  type DataSourceCatalogResponse,
  type DataSourceSummary,
} from '@abi/shared';
import { fetchApiData } from '@/lib/http';

export const WORKBENCH_SOURCES_QUERY_KEY = ['sql-workbench', 'data-sources'] as const;

export function workbenchCatalogQueryKey(dataSourceId: string) {
  return ['sql-workbench', 'catalog', dataSourceId] as const;
}

export async function fetchAuthorizedWorkbenchSources(
  signal?: AbortSignal,
): Promise<DataSourceSummary[]> {
  const res = await fetchApiData(
    '/api/v1/data-sources?status=active&pageSize=200',
    DataSourceListResponseSchema,
    { method: 'GET', signal },
  );
  return res.items.filter((ds) => ds.canUse && ds.status === 'active');
}

export async function fetchDataSourceCatalog(
  dataSourceId: string,
  signal?: AbortSignal,
): Promise<DataSourceCatalogResponse> {
  return fetchApiData(
    `/api/v1/data-sources/${dataSourceId}/catalog`,
    DataSourceCatalogResponseSchema,
    { method: 'GET', signal },
  );
}

export async function executeControlledQuery(
  dataSourceId: string,
  request: ControlledQueryRequest,
  signal?: AbortSignal,
): Promise<ControlledQueryResponse> {
  return fetchApiData(
    `/api/v1/data-sources/${dataSourceId}/query`,
    ControlledQueryResponseSchema,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(request),
      signal,
    },
  );
}
