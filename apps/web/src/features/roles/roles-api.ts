import {
  DeleteRoleResponseSchema,
  PermissionCatalogResponseSchema,
  RoleListResponseSchema,
  RoleMembersResponseSchema,
  RoleSummarySchema,
  type CreateRoleRequest,
  type DeleteRoleResponse,
  type PermissionCatalogResponse,
  type ReplaceRoleMembersRequest,
  type ReplaceRolePermissionsRequest,
  type RoleListResponse,
  type RoleMembersResponse,
  type RoleSummary,
  type UpdateRoleRequest,
} from '@abi/shared';
import { fetchApiData } from '@/lib/http';

export const ROLES_QUERY_KEY = ['roles'] as const;
export const PERMISSIONS_CATALOG_QUERY_KEY = ['permissions', 'catalog'] as const;

export function roleMembersQueryKey(roleId: string) {
  return ['roles', roleId, 'members'] as const;
}

export async function fetchPermissionsCatalog(
  signal?: AbortSignal,
): Promise<PermissionCatalogResponse> {
  return fetchApiData('/api/v1/permissions', PermissionCatalogResponseSchema, {
    method: 'GET',
    signal,
  });
}

export async function fetchRoles(signal?: AbortSignal): Promise<RoleListResponse> {
  return fetchApiData('/api/v1/roles', RoleListResponseSchema, {
    method: 'GET',
    signal,
  });
}

export async function createRole(input: CreateRoleRequest): Promise<RoleSummary> {
  return fetchApiData('/api/v1/roles', RoleSummarySchema, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
}

export async function updateRole(roleId: string, input: UpdateRoleRequest): Promise<RoleSummary> {
  return fetchApiData(`/api/v1/roles/${roleId}`, RoleSummarySchema, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
}

export async function deleteRole(roleId: string): Promise<DeleteRoleResponse> {
  return fetchApiData(`/api/v1/roles/${roleId}`, DeleteRoleResponseSchema, {
    method: 'DELETE',
  });
}

export async function replaceRolePermissions(
  roleId: string,
  input: ReplaceRolePermissionsRequest,
): Promise<RoleSummary> {
  return fetchApiData(`/api/v1/roles/${roleId}/permissions`, RoleSummarySchema, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
}

export async function fetchRoleMembers(
  roleId: string,
  signal?: AbortSignal,
): Promise<RoleMembersResponse> {
  return fetchApiData(`/api/v1/roles/${roleId}/members`, RoleMembersResponseSchema, {
    method: 'GET',
    signal,
  });
}

export async function replaceRoleMembers(
  roleId: string,
  input: ReplaceRoleMembersRequest,
): Promise<RoleMembersResponse> {
  return fetchApiData(`/api/v1/roles/${roleId}/members`, RoleMembersResponseSchema, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
}
