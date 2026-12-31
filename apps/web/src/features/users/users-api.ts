import {
  AssignableRolesResponseSchema,
  AuthTokenResponseSchema,
  CreateInvitationResponseSchema,
  InvitationListResponseSchema,
  InvitationPreviewResponseSchema,
  InvitationSummarySchema,
  ResetUserPasswordResponseSchema,
  UserListResponseSchema,
  UserSummarySchema,
  type AcceptInvitationRequest,
  type AssignableRolesResponse,
  type AuthTokenResponse,
  type CreateInvitationRequest,
  type CreateInvitationResponse,
  type CreateUserRequest,
  type InvitationListResponse,
  type InvitationPreviewResponse,
  type InvitationStatus,
  type InvitationSummary,
  type ResetUserPasswordResponse,
  type UpdateUserRequest,
  type UserListResponse,
  type UserStatus,
  type UserSummary,
} from '@abi/shared';
import { fetchApiData } from '@/lib/http';

export const USERS_QUERY_KEY = ['users'] as const;
export const ASSIGNABLE_ROLES_QUERY_KEY = ['users', 'assignable-roles'] as const;
export const INVITATIONS_QUERY_KEY = ['invitations'] as const;

export interface FetchUsersParams {
  readonly keyword?: string;
  readonly status?: UserStatus | '';
  readonly roleId?: string;
  readonly page?: number;
  readonly pageSize?: number;
}

export interface FetchInvitationsParams {
  readonly status?: InvitationStatus | '';
  readonly page?: number;
  readonly pageSize?: number;
}

export async function fetchAssignableRoles(
  signal?: AbortSignal,
): Promise<AssignableRolesResponse> {
  return fetchApiData('/api/v1/users/assignable-roles', AssignableRolesResponseSchema, {
    method: 'GET',
    signal,
  });
}

export async function fetchUsers(
  params: FetchUsersParams,
  signal?: AbortSignal,
): Promise<UserListResponse> {
  const qs = new URLSearchParams();
  if (params.keyword?.trim()) qs.set('keyword', params.keyword.trim());
  if (params.status) qs.set('status', params.status);
  if (params.roleId) qs.set('roleId', params.roleId);
  if (params.page) qs.set('page', String(params.page));
  if (params.pageSize) qs.set('pageSize', String(params.pageSize));
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  return fetchApiData(`/api/v1/users${suffix}`, UserListResponseSchema, {
    method: 'GET',
    signal,
  });
}

export async function createUser(input: CreateUserRequest): Promise<UserSummary> {
  return fetchApiData('/api/v1/users', UserSummarySchema, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
}

export async function updateUser(userId: string, input: UpdateUserRequest): Promise<UserSummary> {
  return fetchApiData(`/api/v1/users/${userId}`, UserSummarySchema, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
}

export async function updateUserStatus(
  userId: string,
  status: UserStatus,
): Promise<UserSummary> {
  return fetchApiData(`/api/v1/users/${userId}/status`, UserSummarySchema, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ status }),
  });
}

export async function resetUserPassword(
  userId: string,
  newPassword: string,
): Promise<ResetUserPasswordResponse> {
  return fetchApiData(`/api/v1/users/${userId}/reset-password`, ResetUserPasswordResponseSchema, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ newPassword }),
  });
}

export async function fetchInvitations(
  params: FetchInvitationsParams,
  signal?: AbortSignal,
): Promise<InvitationListResponse> {
  const qs = new URLSearchParams();
  if (params.status) qs.set('status', params.status);
  if (params.page) qs.set('page', String(params.page));
  if (params.pageSize) qs.set('pageSize', String(params.pageSize));
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  return fetchApiData(`/api/v1/invitations${suffix}`, InvitationListResponseSchema, {
    method: 'GET',
    signal,
  });
}

export async function createInvitation(
  input: CreateInvitationRequest,
): Promise<CreateInvitationResponse> {
  return fetchApiData('/api/v1/invitations', CreateInvitationResponseSchema, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
}

export async function revokeInvitation(invitationId: string): Promise<InvitationSummary> {
  return fetchApiData(`/api/v1/invitations/${invitationId}/revoke`, InvitationSummarySchema, {
    method: 'POST',
  });
}

export async function previewInvitation(
  token: string,
  signal?: AbortSignal,
): Promise<InvitationPreviewResponse> {
  return fetchApiData(
    `/api/v1/auth/invitations/${encodeURIComponent(token)}`,
    InvitationPreviewResponseSchema,
    { method: 'GET', signal },
    { skipAuth: true, skipAuthRefresh: true, skipForbiddenHandler: true },
  );
}

export async function acceptInvitation(
  token: string,
  input: AcceptInvitationRequest,
): Promise<AuthTokenResponse> {
  return fetchApiData(
    `/api/v1/auth/invitations/${encodeURIComponent(token)}/accept`,
    AuthTokenResponseSchema,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    },
    { skipAuth: true, skipAuthRefresh: true, skipForbiddenHandler: true },
  );
}
