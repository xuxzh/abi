import {
  AuthMeResponseSchema,
  AuthSessionsResponseSchema,
  AuthTokenResponseSchema,
  RevokeSessionResponseSchema,
  type AuthMeResponse,
  type AuthSessionsResponse,
  type AuthTokenResponse,
  type ChangePasswordRequest,
  type RevokeSessionResponse,
  type UpdateProfileRequest,
} from '@abi/shared';
import { fetchApiData } from '@/lib/http';

export const PROFILE_SESSIONS_QUERY_KEY = ['auth', 'sessions'] as const;

export async function updateMyProfile(input: UpdateProfileRequest): Promise<AuthMeResponse> {
  return fetchApiData('/api/v1/auth/me', AuthMeResponseSchema, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
}

export async function changeMyPassword(input: ChangePasswordRequest): Promise<AuthTokenResponse> {
  return fetchApiData('/api/v1/auth/password', AuthTokenResponseSchema, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
}

export async function fetchMySessions(signal?: AbortSignal): Promise<AuthSessionsResponse> {
  return fetchApiData('/api/v1/auth/sessions', AuthSessionsResponseSchema, {
    method: 'GET',
    signal,
  });
}

export async function revokeMySession(sessionId: string): Promise<RevokeSessionResponse> {
  return fetchApiData(
    `/api/v1/auth/sessions/${encodeURIComponent(sessionId)}`,
    RevokeSessionResponseSchema,
    { method: 'DELETE' },
  );
}
