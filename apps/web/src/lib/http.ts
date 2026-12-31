import {
  ApiErrorEnvelopeSchema,
  AuthTokenResponseSchema,
  HealthResponseSchema,
  apiSuccessEnvelopeSchema,
  type AuthTokenResponse,
  type FieldError,
  type HealthResponse,
  type SqlErrorLocation,
} from '@abi/shared';
import type { QueryClient } from '@tanstack/react-query';
import type { z } from 'zod';
import { getActiveLocale } from '@/i18n';
import { useAuthStore } from '@/stores/auth-store';
import {
  broadcastAuthSessionRefreshed,
  runWithCrossTabRefreshLock,
} from '@/stores/auth-sync';

export class ApiClientError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly errorCode?: string,
    readonly traceId?: string,
    readonly messageKey?: string,
    readonly errors?: FieldError[],
    readonly sqlLocation?: SqlErrorLocation,
    readonly retryAfterSeconds?: number,
  ) {
    super(message);
    this.name = 'ApiClientError';
  }
}

export class StaleSessionError extends Error {
  constructor() {
    super('Response discarded because the active session changed while the request was in flight');
    this.name = 'StaleSessionError';
  }
}

export interface HttpAuthHandlers {
  readonly queryClient?: QueryClient;
  readonly onSessionExpired?: () => void;
  readonly onForbidden?: (error: ApiClientError) => void;
}

export interface FetchApiOptions {
  readonly skipAuth?: boolean;
  readonly skipAuthRefresh?: boolean;
  readonly skipForbiddenHandler?: boolean;
}

const NO_REFRESH_PATHS = new Set([
  '/api/v1/setup/status',
  '/api/v1/setup/bootstrap',
  '/api/v1/system/public',
  '/api/v1/auth/login',
  '/api/v1/auth/refresh',
  '/api/v1/auth/logout',
]);

let authHandlers: HttpAuthHandlers = {};
let inFlightRefresh: Promise<AuthTokenResponse | null> | null = null;

export function configureHttpAuthHandlers(handlers: HttpAuthHandlers): void {
  authHandlers = handlers;
}

async function readJsonBody(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    throw new ApiClientError(`Invalid JSON response (status ${response.status})`, response.status);
  }
}

function parseRetryAfterSeconds(response: Response): number | undefined {
  const raw = response.headers.get('Retry-After');
  if (!raw) return undefined;
  const parsed = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function buildApiError(response: Response, body: unknown): ApiClientError {
  const retryAfterSeconds = parseRetryAfterSeconds(response);
  const err = ApiErrorEnvelopeSchema.safeParse(body);
  if (err.success) {
    return new ApiClientError(
      err.data.message,
      response.status,
      err.data.errorCode,
      err.data.traceId,
      err.data.messageKey,
      err.data.errors,
      err.data.sqlLocation,
      retryAfterSeconds,
    );
  }
  return new ApiClientError(
    `Request failed with status ${response.status}`,
    response.status,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    retryAfterSeconds,
  );
}

export async function refreshSessionSingleFlight(options?: {
  readonly silent?: boolean;
}): Promise<AuthTokenResponse | null> {
  if (inFlightRefresh) {
    return inFlightRefresh;
  }

  const startGeneration = useAuthStore.getState().sessionGeneration;
  const run = (async (): Promise<AuthTokenResponse | null> => {
    try {
      return await runWithCrossTabRefreshLock(async () => {
        // Another tab may have logged out or switched identities while waiting for the lock.
        if (useAuthStore.getState().sessionGeneration !== startGeneration) {
          return null;
        }

        const response = await fetch('/api/v1/auth/refresh', {
          method: 'POST',
          credentials: 'include',
          headers: {
            Accept: 'application/json',
            'Accept-Language': getActiveLocale(),
          },
        });

        if (!response.ok) {
          if (!options?.silent && useAuthStore.getState().sessionGeneration === startGeneration) {
            authHandlers.onSessionExpired?.();
          }
          return null;
        }

        const body = await readJsonBody(response);
        const envelope = apiSuccessEnvelopeSchema(AuthTokenResponseSchema).safeParse(body);
        if (!envelope.success) {
          if (!options?.silent && useAuthStore.getState().sessionGeneration === startGeneration) {
            authHandlers.onSessionExpired?.();
          }
          return null;
        }

        // Discard refresh result if the user logged out or switched accounts while refresh was in flight.
        if (useAuthStore.getState().sessionGeneration !== startGeneration) {
          return null;
        }

        const payload = (envelope.data as { data: AuthTokenResponse }).data;
        useAuthStore.getState().applyAuthSession(payload, authHandlers.queryClient);
        broadcastAuthSessionRefreshed(payload.user.id, payload.sessionId);
        return payload;
      });
    } catch {
      if (!options?.silent && useAuthStore.getState().sessionGeneration === startGeneration) {
        authHandlers.onSessionExpired?.();
      }
      return null;
    } finally {
      inFlightRefresh = null;
    }
  })();

  inFlightRefresh = run;
  return run;
}

export async function fetchHealth(signal?: AbortSignal): Promise<HealthResponse> {
  const response = await fetch('/health', {
    method: 'GET',
    headers: {
      Accept: 'application/json',
      'Accept-Language': getActiveLocale(),
    },
    signal,
  });
  const body = await readJsonBody(response);
  const parsed = HealthResponseSchema.safeParse(body);
  if (!parsed.success) {
    throw new ApiClientError('Invalid health response payload', response.status);
  }
  return parsed.data;
}

function buildHeaders(init: RequestInit | undefined, accessToken: string | null): Headers {
  const headers = new Headers(init?.headers);
  if (!headers.has('Accept')) {
    headers.set('Accept', 'application/json');
  }
  if (!headers.has('Accept-Language')) {
    headers.set('Accept-Language', getActiveLocale());
  }
  if (accessToken && !headers.has('Authorization')) {
    headers.set('Authorization', `Bearer ${accessToken}`);
  }
  return headers;
}

export function jsonRequestInit(
  method: 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  body: unknown,
  init?: Omit<RequestInit, 'method' | 'body'>,
): RequestInit {
  const headers = new Headers(init?.headers);
  if (!headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  return {
    ...init,
    method,
    headers,
    body: JSON.stringify(body),
  };
}

async function fetchWithAuthRefresh(
  path: string,
  init: RequestInit | undefined,
  options: FetchApiOptions | undefined,
): Promise<{ readonly response: Response; readonly requestGeneration: number }> {
  const requestGeneration = useAuthStore.getState().sessionGeneration;
  const initialToken = options?.skipAuth ? null : useAuthStore.getState().accessToken;

  let response = await fetch(path, {
    ...init,
    credentials: init?.credentials ?? 'include',
    headers: buildHeaders(init, initialToken),
  });

  if (useAuthStore.getState().sessionGeneration !== requestGeneration) {
    throw new StaleSessionError();
  }

  const canAttemptRefresh =
    response.status === 401 && !options?.skipAuthRefresh && !NO_REFRESH_PATHS.has(path);

  if (canAttemptRefresh) {
    const refreshed = await refreshSessionSingleFlight({ silent: false });
    if (useAuthStore.getState().sessionGeneration !== requestGeneration) {
      if (!refreshed) {
        const body = await readJsonBody(response).catch(() => null);
        throw buildApiError(response, body);
      }
      throw new StaleSessionError();
    }

    if (refreshed) {
      const retryHeaders = new Headers(init?.headers);
      retryHeaders.delete('Authorization');
      response = await fetch(path, {
        ...init,
        credentials: init?.credentials ?? 'include',
        headers: buildHeaders({ ...init, headers: retryHeaders }, refreshed.accessToken),
      });

      if (useAuthStore.getState().sessionGeneration !== requestGeneration) {
        throw new StaleSessionError();
      }
    }
  }

  return { response, requestGeneration };
}

export async function fetchApiData<T extends z.ZodTypeAny>(
  path: string,
  dataSchema: T,
  init?: RequestInit,
  options?: FetchApiOptions,
): Promise<z.infer<T>> {
  const { response, requestGeneration } = await fetchWithAuthRefresh(path, init, options);

  const body = await readJsonBody(response);

  if (useAuthStore.getState().sessionGeneration !== requestGeneration) {
    throw new StaleSessionError();
  }

  if (!response.ok) {
    const apiErr = buildApiError(response, body);
    if (response.status === 403 && !options?.skipForbiddenHandler) {
      authHandlers.onForbidden?.(apiErr);
    }
    throw apiErr;
  }

  const envelope = apiSuccessEnvelopeSchema(dataSchema).safeParse(body);
  if (!envelope.success) {
    throw new ApiClientError('Invalid API response envelope', response.status);
  }
  return (envelope.data as { data: z.infer<T> }).data;
}

export interface ExportDownloadMeta {
  readonly rowCount: number | null;
  readonly byteSize: number | null;
  readonly truncated: boolean;
  readonly formulaGuardCount: number | null;
}

export interface ApiDownloadResult {
  readonly blob: Blob;
  readonly filename: string;
  readonly contentType: string;
  readonly exportMeta: ExportDownloadMeta;
}

function parseContentDispositionFilename(header: string | null): string {
  if (!header) return 'download';
  const utf8Match = /filename\*\s*=\s*UTF-8''([^;]+)/i.exec(header);
  if (utf8Match?.[1]) {
    try {
      return decodeURIComponent(utf8Match[1].trim().replace(/^"|"$/g, ''));
    } catch {
      // fall through to plain filename
    }
  }
  const plainMatch = /filename\s*=\s*"?([^";]+)"?/i.exec(header);
  return plainMatch?.[1]?.trim() || 'download';
}

function parseOptionalIntHeader(header: string | null): number | null {
  if (!header) return null;
  const parsed = Number.parseInt(header.trim(), 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

/**
 * Downloads a binary or text attachment response while preserving 401 token refresh,
 * `sessionGeneration` staleness checks, and structured JSON error parsing.
 */
export async function fetchApiDownload(
  path: string,
  init?: RequestInit,
  options?: FetchApiOptions,
): Promise<ApiDownloadResult> {
  const headers = new Headers(init?.headers);
  if (!headers.has('Accept')) {
    headers.set('Accept', '*/*');
  }
  const { response, requestGeneration } = await fetchWithAuthRefresh(
    path,
    { ...init, headers },
    options,
  );

  if (!response.ok) {
    const body = await readJsonBody(response).catch(() => null);
    if (useAuthStore.getState().sessionGeneration !== requestGeneration) {
      throw new StaleSessionError();
    }
    const apiErr = buildApiError(response, body);
    if (response.status === 403 && !options?.skipForbiddenHandler) {
      authHandlers.onForbidden?.(apiErr);
    }
    throw apiErr;
  }

  const blob = await response.blob();
  if (useAuthStore.getState().sessionGeneration !== requestGeneration) {
    throw new StaleSessionError();
  }

  return {
    blob,
    filename: parseContentDispositionFilename(response.headers.get('Content-Disposition')),
    contentType: response.headers.get('Content-Type') ?? 'application/octet-stream',
    exportMeta: {
      rowCount: parseOptionalIntHeader(response.headers.get('X-ABI-Export-Row-Count')),
      byteSize: parseOptionalIntHeader(response.headers.get('X-ABI-Export-Byte-Size')),
      truncated: response.headers.get('X-ABI-Export-Truncated') === 'true',
      formulaGuardCount: parseOptionalIntHeader(
        response.headers.get('X-ABI-Export-Formula-Guard-Count'),
      ),
    },
  };
}
