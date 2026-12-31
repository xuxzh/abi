import {
  ResourceGrantItemSchema,
  ResourceGrantListResponseSchema,
  ResourceGrantSubjectsResponseSchema,
  type CreateResourceGrantRequest,
  type ResourceGrantItem,
  type ResourceGrantListQuery,
  type ResourceGrantListResponse,
  type ResourceGrantSubjectsResponse,
  type RevokeResourceGrantRequest,
} from '@abi/shared';
import { fetchApiData } from '@/lib/http';

export const RESOURCE_GRANTS_QUERY_KEY = ['resource-grants'] as const;
export const RESOURCE_GRANT_SUBJECTS_QUERY_KEY = ['resource-grants', 'subjects'] as const;

export function resourceGrantsListQueryKey(filters: Partial<ResourceGrantListQuery>) {
  return ['resource-grants', 'list', filters] as const;
}

export async function fetchResourceGrantSubjects(
  signal?: AbortSignal,
): Promise<ResourceGrantSubjectsResponse> {
  return fetchApiData(
    '/api/v1/resource-grants/subjects',
    ResourceGrantSubjectsResponseSchema,
    { method: 'GET', signal },
  );
}

export async function fetchResourceGrants(
  filters: Partial<ResourceGrantListQuery>,
  signal?: AbortSignal,
): Promise<ResourceGrantListResponse> {
  const params = new URLSearchParams();
  if (filters.subjectType) params.set('subjectType', filters.subjectType);
  if (filters.subjectId) params.set('subjectId', filters.subjectId);
  if (filters.resourceKind) params.set('resourceKind', filters.resourceKind);
  if (filters.resourceId) params.set('resourceId', filters.resourceId);
  if (filters.status) params.set('status', filters.status);
  if (filters.page) params.set('page', String(filters.page));
  if (filters.pageSize) params.set('pageSize', String(filters.pageSize));
  const qs = params.toString();
  return fetchApiData(
    `/api/v1/resource-grants${qs ? `?${qs}` : ''}`,
    ResourceGrantListResponseSchema,
    { method: 'GET', signal },
  );
}

export async function createResourceGrant(
  input: CreateResourceGrantRequest,
): Promise<ResourceGrantItem> {
  return fetchApiData('/api/v1/resource-grants', ResourceGrantItemSchema, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
}

export async function revokeResourceGrant(
  grantId: string,
  input: RevokeResourceGrantRequest,
): Promise<ResourceGrantItem> {
  return fetchApiData(`/api/v1/resource-grants/${grantId}/revoke`, ResourceGrantItemSchema, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
}
