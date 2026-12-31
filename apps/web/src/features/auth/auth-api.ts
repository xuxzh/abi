import {
  AuthMeResponseSchema,
  AuthTokenResponseSchema,
  LogoutResponseSchema,
  NavigationCapabilitiesSchema,
  SetupStatusResponseSchema,
  type AuthMeResponse,
  type AuthTokenResponse,
  type BootstrapRequest,
  type LoginRequest,
  type LogoutResponse,
  type NavigationCapabilities,
  type SetupStatusResponse,
} from '@abi/shared';
import type { QueryClient } from '@tanstack/react-query';
import { fetchApiData, refreshSessionSingleFlight } from '@/lib/http';
import { clearSessionAndCaches, useAuthStore } from '@/stores/auth-store';
import { broadcastAuthLogout } from '@/stores/auth-sync';
import { useUiStore } from '@/stores/ui-store';

export const NAV_CAPABILITIES_QUERY_KEY = ['nav', 'capabilities'] as const;

export async function fetchSetupStatus(signal?: AbortSignal): Promise<SetupStatusResponse> {
  return fetchApiData(
    '/api/v1/setup/status',
    SetupStatusResponseSchema,
    { method: 'GET', signal },
    { skipAuth: true, skipAuthRefresh: true },
  );
}

export async function submitBootstrap(input: BootstrapRequest): Promise<AuthTokenResponse> {
  return fetchApiData(
    '/api/v1/setup/bootstrap',
    AuthTokenResponseSchema,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    },
    { skipAuth: true, skipAuthRefresh: true },
  );
}

export async function submitLogin(input: LoginRequest): Promise<AuthTokenResponse> {
  return fetchApiData(
    '/api/v1/auth/login',
    AuthTokenResponseSchema,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    },
    { skipAuth: true, skipAuthRefresh: true },
  );
}

export async function submitLogout(): Promise<LogoutResponse> {
  return fetchApiData(
    '/api/v1/auth/logout',
    LogoutResponseSchema,
    { method: 'POST' },
    { skipAuthRefresh: true },
  );
}

export async function fetchCurrentAuth(signal?: AbortSignal): Promise<AuthMeResponse> {
  const startGeneration = useAuthStore.getState().sessionGeneration;
  const result = await fetchApiData(
    '/api/v1/auth/me',
    AuthMeResponseSchema,
    { method: 'GET', signal },
    { skipForbiddenHandler: true },
  );
  if (useAuthStore.getState().sessionGeneration === startGeneration) {
    useAuthStore.getState().updateUser(result.user);
  }
  return result;
}

export async function fetchNavigationCapabilities(
  signal?: AbortSignal,
): Promise<NavigationCapabilities> {
  return fetchApiData(
    '/api/v1/nav/capabilities',
    NavigationCapabilitiesSchema,
    { method: 'GET', signal },
    { skipForbiddenHandler: true },
  );
}

export async function syncAuthAndCapabilities(queryClient?: QueryClient): Promise<void> {
  const startGeneration = useAuthStore.getState().sessionGeneration;
  if (useAuthStore.getState().status !== 'authenticated') {
    return;
  }

  void queryClient?.invalidateQueries({ queryKey: NAV_CAPABILITIES_QUERY_KEY });

  const [capsResult, meResult] = await Promise.allSettled([
    fetchNavigationCapabilities(),
    fetchCurrentAuth(),
  ]);

  if (useAuthStore.getState().sessionGeneration !== startGeneration) {
    return;
  }

  if (capsResult.status === 'fulfilled') {
    useAuthStore.getState().setCapabilities(capsResult.value);
    queryClient?.setQueryData(NAV_CAPABILITIES_QUERY_KEY, capsResult.value);
  }
  if (meResult.status === 'fulfilled') {
    useAuthStore.getState().updateUser(meResult.value.user);
  }
}

export async function initializeAuthSession(queryClient?: QueryClient): Promise<void> {
  try {
    const setup = await fetchSetupStatus();
    if (!setup.initialized) {
      useAuthStore.getState().setNeedsSetup();
      return;
    }

    const restored = await refreshSessionSingleFlight({ silent: true });
    if (!restored) {
      useAuthStore.getState().setUnauthenticated();
      return;
    }

    // Ensure session is bound to active queryClient if user switched unexpectedly
    useAuthStore.getState().applyAuthSession(restored, queryClient);
  } catch {
    useAuthStore.getState().setUnauthenticated();
  }
}

export async function performLogout(queryClient?: QueryClient): Promise<void> {
  try {
    await submitLogout();
  } catch {
    // Always clear client session and caches even if the server session was already revoked.
  } finally {
    clearSessionAndCaches(queryClient, { nextStatus: 'unauthenticated', expiredNotice: false });
    broadcastAuthLogout();
    await useUiStore.getState().resetLocaleToDefault();
  }
}
