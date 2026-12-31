import {
  projectNavigationCapabilities,
  type AuthTokenResponse,
  type AuthUser,
} from '@abi/shared';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { App } from '@/app/App';
import { createAppQueryClient } from '@/app/query-client';
import { ThemeProvider } from '@/app/theme-provider';
import { setAppLocale } from '@/i18n';
import { ApiClientError, StaleSessionError, configureHttpAuthHandlers, fetchApiData } from '@/lib/http';
import { clearSessionAndCaches, useAuthStore } from '@/stores/auth-store';
import { useUiStore } from '@/stores/ui-store';

function jsonEnvelope<T>(data: T, status = 200) {
  return new Response(
    JSON.stringify({
      success: true,
      code: 0,
      data,
      timestamp: '2026-12-31T00:00:00.000Z',
    }),
    { status, headers: { 'Content-Type': 'application/json' } },
  );
}

function errorEnvelope(
  status: number,
  errorCode: string,
  message: string,
  messageKey?: string,
) {
  return new Response(
    JSON.stringify({
      success: false,
      errorCode,
      ...(messageKey ? { messageKey } : {}),
      message,
      timestamp: '2026-12-31T00:00:00.000Z',
    }),
    { status, headers: { 'Content-Type': 'application/json' } },
  );
}

function okHealthResponse() {
  return new Response(
    JSON.stringify({
      status: 'ok',
      service: 'abi-api',
      checks: {
        api: { status: 'ok' },
        database: { status: 'ok', type: 'postgres', majorVersion: 18 },
        storage: { status: 'ok' },
        sandbox: { status: 'placeholder' },
        model: { status: 'not_configured' },
      },
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
}

const ADMIN_USER: AuthUser = {
  id: '11111111-1111-4111-8111-111111111111',
  username: 'admin',
  displayName: 'Platform Admin',
  email: 'admin@example.com',
  status: 'active',
  locale: null,
  roles: [
    {
      id: 'a1b00000-0000-4000-8000-000000000001',
      code: 'admin',
      name: 'Admin',
      isBuiltin: true,
    },
  ],
  permissions: ['user.manage', 'chat.use', 'page.view'],
};

const SECOND_USER: AuthUser = {
  id: '22222222-2222-4222-8222-222222222222',
  username: 'viewer',
  displayName: 'Viewer User',
  email: null,
  status: 'active',
  locale: null,
  roles: [
    {
      id: 'a1b00000-0000-4000-8000-000000000003',
      code: 'viewer',
      name: 'Viewer',
      isBuiltin: true,
    },
  ],
  permissions: ['page.view'],
};

function makeAuthPayload(user: AuthUser, token: string): AuthTokenResponse {
  return {
    accessToken: token,
    expiresIn: 900,
    sessionId: '33333333-3333-4333-8333-333333333333',
    user,
  };
}

describe('M1-2 Frontend Auth, Bootstrap, Single-Flight 401 Refresh & Cache Isolation', () => {
  beforeEach(async () => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    await setAppLocale('zh-CN');
    useUiStore.setState({ locale: 'zh-CN', sidebarCollapsed: false });
    useAuthStore.setState({
      status: 'booting',
      accessToken: null,
      user: null,
      sessionId: null,
      capabilities: null,
      capabilitiesLoaded: false,
      forbiddenNotice: null,
      sessionGeneration: 0,
      sessionExpiredNotice: false,
    });
    configureHttpAuthHandlers({});
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('redirects uninitialized instance to /setup, submits bootstrap, and keeps access token in memory only', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/api/v1/setup/status')) {
        return jsonEnvelope({ initialized: false });
      }
      if (url.endsWith('/api/v1/setup/bootstrap')) {
        return jsonEnvelope(makeAuthPayload(ADMIN_USER, 'mem-only-bootstrap-jwt'), 201);
      }
      if (url.endsWith('/api/v1/nav/capabilities')) {
        return jsonEnvelope(projectNavigationCapabilities(ADMIN_USER.permissions));
      }
      if (url.includes('/api/v1/conversations')) {
        return jsonEnvelope({ items: [], total: 0, page: 1, pageSize: 50 });
      }
      if (url.endsWith('/health')) {
        return okHealthResponse();
      }
      return errorEnvelope(404, 'NOT_FOUND', 'Not found');
    });

    const user = userEvent.setup();
    render(
      <ThemeProvider defaultTheme="light">
        <App initialPath="/" />
      </ThemeProvider>,
    );

    expect(await screen.findByRole('heading', { name: '首次实例初始化' })).toBeInTheDocument();

    await user.type(screen.getByLabelText('初始化令牌'), 'bootstrap-token-secret-value');
    await user.type(screen.getByLabelText('用户名'), 'admin');
    await user.type(screen.getByLabelText('显示名'), 'Platform Admin');
    await user.type(screen.getByLabelText('密码'), 'StrongPass!99');
    await user.type(screen.getByLabelText('确认密码'), 'StrongPass!99');
    await user.click(screen.getByRole('button', { name: '完成初始化' }));

    expect(await screen.findByRole('button', { name: '开始对话' })).toBeInTheDocument();
    expect(screen.getByText('Platform Admin')).toBeInTheDocument();

    // Access token lives in memory store ONLY — never in localStorage or sessionStorage
    expect(useAuthStore.getState().accessToken).toBe('mem-only-bootstrap-jwt');
    expect(JSON.stringify(window.localStorage)).not.toContain('mem-only-bootstrap-jwt');
    expect(JSON.stringify(window.sessionStorage)).not.toContain('mem-only-bootstrap-jwt');
    expect(fetchSpy).toHaveBeenCalled();
  });

  it('redirects initialized unauthenticated user to /login, logs in, and clears caches on logout', async () => {
    let loggedIn = false;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/api/v1/setup/status')) {
        return jsonEnvelope({ initialized: true });
      }
      if (url.endsWith('/api/v1/auth/refresh')) {
        return loggedIn
          ? jsonEnvelope(makeAuthPayload(ADMIN_USER, 'refreshed-jwt'))
          : errorEnvelope(401, 'UNAUTHORIZED', 'Unauthorized');
      }
      if (url.endsWith('/api/v1/auth/login')) {
        loggedIn = true;
        return jsonEnvelope(makeAuthPayload(ADMIN_USER, 'login-jwt-1'));
      }
      if (url.endsWith('/api/v1/auth/logout')) {
        loggedIn = false;
        return jsonEnvelope({ loggedOut: true });
      }
      if (url.endsWith('/api/v1/nav/capabilities')) {
        return jsonEnvelope(projectNavigationCapabilities(ADMIN_USER.permissions));
      }
      if (url.endsWith('/health')) {
        return okHealthResponse();
      }
      return errorEnvelope(404, 'NOT_FOUND', 'Not found');
    });

    const user = userEvent.setup();
    render(
      <ThemeProvider defaultTheme="light">
        <App initialPath="/" />
      </ThemeProvider>,
    );

    expect(await screen.findByRole('heading', { name: '登录 ABI' })).toBeInTheDocument();

    await user.type(screen.getByLabelText('用户名'), 'admin');
    await user.type(screen.getByLabelText('密码'), 'StrongPass!99');
    await user.click(screen.getByRole('button', { name: '登录' }));

    expect(await screen.findByRole('button', { name: '开始对话' })).toBeInTheDocument();
    const genBeforeLogout = useAuthStore.getState().sessionGeneration;
    useUiStore.getState().setSidebarCollapsed(true);

    const originalLanguage = window.navigator.language;
    Object.defineProperty(window.navigator, 'language', {
      value: 'zh-CN',
      configurable: true,
    });
    try {
      await user.click(screen.getByRole('button', { name: '退出登录' }));
      expect(await screen.findByRole('heading', { name: '登录 ABI' })).toBeInTheDocument();
      expect(useAuthStore.getState().accessToken).toBeNull();
      expect(useAuthStore.getState().user).toBeNull();
      expect(useAuthStore.getState().sessionGeneration).toBeGreaterThan(genBeforeLogout);
      expect(useUiStore.getState().sidebarCollapsed).toBe(false);
      expect(window.localStorage.getItem('abi-locale')).toBeNull();
    } finally {
      Object.defineProperty(window.navigator, 'language', {
        value: originalLanguage,
        configurable: true,
      });
    }
  });

  it('clears stale abi-locale when switching from an en user to a user with null locale', async () => {
    const originalLanguage = window.navigator.language;
    Object.defineProperty(window.navigator, 'language', {
      value: 'fr-FR',
      configurable: true,
    });
    try {
      useUiStore.getState().setInstanceDefaultLocale('zh-CN');
      useAuthStore.getState().applyAuthSession(
        makeAuthPayload({ ...ADMIN_USER, locale: 'en' }, 'tok-en-user'),
      );
      await waitFor(() => {
        expect(window.localStorage.getItem('abi-locale')).toBe('en');
        expect(useUiStore.getState().locale).toBe('en');
      });

      // Switch to a different user whose personal locale is null -> falls back to instanceDefaultLocale ('zh-CN')
      useAuthStore.getState().applyAuthSession(
        makeAuthPayload({ ...SECOND_USER, locale: null }, 'tok-null-locale-user'),
      );
      await waitFor(() => {
        expect(window.localStorage.getItem('abi-locale')).toBeNull();
        expect(useUiStore.getState().locale).toBe('zh-CN');
      });
    } finally {
      Object.defineProperty(window.navigator, 'language', {
        value: originalLanguage,
        configurable: true,
      });
    }
  });

  it('auto-restores session on page reload via HttpOnly refresh cookie without showing login page', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/api/v1/setup/status')) {
        return jsonEnvelope({ initialized: true });
      }
      if (url.endsWith('/api/v1/auth/refresh')) {
        return jsonEnvelope(makeAuthPayload(ADMIN_USER, 'restored-jwt-1'));
      }
      if (url.endsWith('/api/v1/nav/capabilities')) {
        return jsonEnvelope(projectNavigationCapabilities(ADMIN_USER.permissions));
      }
      if (url.endsWith('/health')) {
        return okHealthResponse();
      }
      return errorEnvelope(404, 'NOT_FOUND', 'Not found');
    });

    render(
      <ThemeProvider defaultTheme="light">
        <App initialPath="/" />
      </ThemeProvider>,
    );

    expect(await screen.findByText('Platform Admin')).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: '开始对话' })).toBeInTheDocument();
    expect(useAuthStore.getState().accessToken).toBe('restored-jwt-1');
  });

  it('coalesces concurrent 401 responses into a single refresh call and retries all callers seamlessly', async () => {
    const queryClient = createAppQueryClient();
    useAuthStore.getState().applyAuthSession(makeAuthPayload(ADMIN_USER, 'expired-jwt'), queryClient);

    let refreshCount = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const authHeader = new Headers(init?.headers).get('Authorization');

      if (url.endsWith('/api/v1/auth/refresh')) {
        refreshCount += 1;
        await new Promise((resolve) => setTimeout(resolve, 20));
        return jsonEnvelope(makeAuthPayload(ADMIN_USER, 'fresh-jwt-after-refresh'));
      }

      if (url.startsWith('/api/v1/resource-')) {
        if (authHeader !== 'Bearer fresh-jwt-after-refresh') {
          return errorEnvelope(401, 'UNAUTHORIZED', 'Expired token');
        }
        return jsonEnvelope({ path: url });
      }

      return errorEnvelope(404, 'NOT_FOUND', 'Not found');
    });

    const schema = z.object({ path: z.string() });
    const [r1, r2, r3] = await Promise.all([
      fetchApiData('/api/v1/resource-1', schema),
      fetchApiData('/api/v1/resource-2', schema),
      fetchApiData('/api/v1/resource-3', schema),
    ]);

    expect(refreshCount).toBe(1);
    expect(r1.path).toBe('/api/v1/resource-1');
    expect(r2.path).toBe('/api/v1/resource-2');
    expect(r3.path).toBe('/api/v1/resource-3');
    expect(useAuthStore.getState().accessToken).toBe('fresh-jwt-after-refresh');
  });

  it('clears query cache and bumps sessionGeneration on refresh failure, and does NOT log out on 403', async () => {
    const queryClient = createAppQueryClient();
    queryClient.setQueryData(['user', 'secret-data'], { owner: 'admin' });
    useAuthStore.getState().applyAuthSession(makeAuthPayload(ADMIN_USER, 'valid-jwt'), queryClient);

    let forbiddenTriggered = false;
    configureHttpAuthHandlers({
      onSessionExpired: () => {
        clearSessionAndCaches(queryClient, {
          nextStatus: 'unauthenticated',
          expiredNotice: true,
        });
      },
      onForbidden: () => {
        forbiddenTriggered = true;
      },
    });

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/api/v1/forbidden-endpoint')) {
        return errorEnvelope(403, 'FORBIDDEN', 'Permission denied', 'error.FORBIDDEN');
      }
      if (url.endsWith('/api/v1/protected-endpoint')) {
        return errorEnvelope(401, 'UNAUTHORIZED', 'Unauthorized');
      }
      if (url.endsWith('/api/v1/auth/refresh')) {
        return errorEnvelope(401, 'UNAUTHORIZED', 'Session revoked');
      }
      return errorEnvelope(404, 'NOT_FOUND', 'Not found');
    });

    // 403 does NOT log out or clear cache
    await expect(
      fetchApiData('/api/v1/forbidden-endpoint', z.object({ ok: z.boolean() })),
    ).rejects.toBeInstanceOf(ApiClientError);
    expect(forbiddenTriggered).toBe(true);
    expect(useAuthStore.getState().status).toBe('authenticated');
    expect(queryClient.getQueryData(['user', 'secret-data'])).toEqual({ owner: 'admin' });

    // 401 + refresh failure clears queryClient and logs out
    const genBefore = useAuthStore.getState().sessionGeneration;
    await expect(
      fetchApiData('/api/v1/protected-endpoint', z.object({ ok: z.boolean() })),
    ).rejects.toBeInstanceOf(ApiClientError);

    expect(useAuthStore.getState().status).toBe('unauthenticated');
    expect(useAuthStore.getState().accessToken).toBeNull();
    expect(useAuthStore.getState().sessionGeneration).toBeGreaterThan(genBefore);
    expect(useAuthStore.getState().sessionExpiredNotice).toBe(true);
    expect(queryClient.getQueryData(['user', 'secret-data'])).toBeUndefined();
  });

  it('discards stale in-flight responses and clears caches when switching to a different user', async () => {
    const queryClient = createAppQueryClient();
    queryClient.setQueryData(['user-a', 'profile'], { secret: 'user-a-only' });
    useAuthStore.getState().applyAuthSession(makeAuthPayload(ADMIN_USER, 'user-a-jwt'), queryClient);

    let resolveSlowRequest!: (value: Response) => void;
    const slowRequestPromise = new Promise<Response>((resolve) => {
      resolveSlowRequest = resolve;
    });

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/api/v1/slow-user-a-data')) {
        return slowRequestPromise;
      }
      return errorEnvelope(404, 'NOT_FOUND', 'Not found');
    });

    // Start in-flight request while logged in as User A
    const inFlight = fetchApiData('/api/v1/slow-user-a-data', z.object({ owner: z.string() }));

    // Switch to User B BEFORE User A's in-flight request resolves
    const genBeforeSwitch = useAuthStore.getState().sessionGeneration;
    useAuthStore.getState().applyAuthSession(makeAuthPayload(SECOND_USER, 'user-b-jwt'), queryClient);

    expect(useAuthStore.getState().sessionGeneration).toBeGreaterThan(genBeforeSwitch);
    expect(useAuthStore.getState().user?.username).toBe('viewer');
    expect(queryClient.getQueryData(['user-a', 'profile'])).toBeUndefined();

    // Now resolve User A's old response — it MUST be discarded as stale
    resolveSlowRequest(jsonEnvelope({ owner: 'admin-stale-data' }));

    await expect(inFlight).rejects.toBeInstanceOf(StaleSessionError);
    await waitFor(() => {
      expect(useAuthStore.getState().user?.username).toBe('viewer');
    });
  });
});
