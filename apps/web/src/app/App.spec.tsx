import { projectNavigationCapabilities } from '@abi/shared';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { LOCALE_STORAGE_KEY, i18n, setAppLocale } from '@/i18n';
import { ApiClientError, fetchApiData } from '@/lib/http';
import { useAuthStore } from '@/stores/auth-store';
import { useUiStore } from '@/stores/ui-store';
import { App } from './App';
import { THEME_STORAGE_KEY, ThemeProvider } from './theme-provider';

const AUTH_ENVELOPE = {
  success: true,
  code: 0,
  data: {
    accessToken: 'test-shell-jwt',
    expiresIn: 900,
    sessionId: '33333333-3333-4333-8333-333333333333',
    user: {
      id: '11111111-1111-4111-8111-111111111111',
      username: 'admin',
      displayName: 'Admin',
      email: null,
      status: 'active' as const,
      locale: null,
      roles: [
        {
          id: 'a1b00000-0000-4000-8000-000000000001',
          code: 'admin',
          name: 'Admin',
          isBuiltin: true,
        },
      ],
      permissions: ['user.manage', 'chat.use'] as const,
    },
  },
  timestamp: '2026-12-31T00:00:00.000Z',
};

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

describe('App M1-1 bilingual shell', () => {
  beforeEach(async () => {
    window.localStorage.clear();
    document.documentElement.classList.remove('light', 'dark');
    document.documentElement.lang = 'zh-CN';
    await setAppLocale('zh-CN');
    useUiStore.setState({ locale: 'zh-CN', sidebarCollapsed: false });
    useAuthStore.setState({
      status: 'authenticated',
      accessToken: AUTH_ENVELOPE.data.accessToken,
      user: {
        ...AUTH_ENVELOPE.data.user,
        roles: [...AUTH_ENVELOPE.data.user.roles],
        permissions: [...AUTH_ENVELOPE.data.user.permissions],
      },
      sessionId: AUTH_ENVELOPE.data.sessionId,
      capabilities: null,
      capabilitiesLoaded: false,
      forbiddenNotice: null,
      sessionGeneration: 0,
      sessionExpiredNotice: false,
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('renders workbench in zh-CN, switches live to English and back, and toggles theme', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/api/v1/nav/capabilities')) {
        return new Response(
          JSON.stringify({
            success: true,
            code: 0,
            data: projectNavigationCapabilities(AUTH_ENVELOPE.data.user.permissions),
            timestamp: '2026-12-31T00:00:00.000Z',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/api/v1/conversations')) {
        return new Response(
          JSON.stringify({
            success: true,
            code: 0,
            data: { items: [], total: 0, page: 1, pageSize: 50 },
            timestamp: '2026-12-31T00:00:00.000Z',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return okHealthResponse();
    });

    const user = userEvent.setup();
    render(
      <ThemeProvider defaultTheme="light">
        <App initialPath="/" />
      </ThemeProvider>,
    );

    expect(await screen.findByRole('button', { name: '开始对话' })).toBeInTheDocument();
    expect(await screen.findByText('暂无对话记录。')).toBeInTheDocument();
    expect(document.documentElement.lang).toBe('zh-CN');

    // Toggle theme in zh-CN
    await user.click(screen.getByRole('button', { name: '切换深色' }));
    expect(document.documentElement).toHaveClass('dark');
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe('dark');

    // Switch live to English
    await user.click(screen.getByRole('button', { name: 'English' }));
    expect(await screen.findByRole('button', { name: 'Start conversation' })).toBeInTheDocument();
    expect(screen.getByText('No conversations yet.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Switch to light' })).toBeInTheDocument();
    expect(document.documentElement.lang).toBe('en');
    expect(window.localStorage.getItem(LOCALE_STORAGE_KEY)).toBe('en');
    expect(i18n.language).toBe('en');

    // Switch live back to zh-CN
    await user.click(screen.getByRole('button', { name: '简体中文' }));
    expect(await screen.findByRole('button', { name: '开始对话' })).toBeInTheDocument();
    expect(document.documentElement.lang).toBe('zh-CN');
  });

  it('shows error state on non-JSON response and toggles system dark mode on first click', async () => {
    const originalMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn().mockReturnValue({ matches: true }) as unknown as typeof window.matchMedia;
    const getItemSpy = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('storage blocked');
    });
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/api/v1/nav/capabilities')) {
        return new Response(
          JSON.stringify({
            success: true,
            code: 0,
            data: projectNavigationCapabilities(AUTH_ENVELOPE.data.user.permissions),
            timestamp: '2026-12-31T00:00:00.000Z',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('<html>502 Bad Gateway</html>', { status: 502 });
    });

    try {
      const user = userEvent.setup();
      render(
        <ThemeProvider defaultTheme="system">
          <App initialPath="/" />
        </ThemeProvider>,
      );

      expect(await screen.findByRole('alert')).toHaveTextContent('Invalid JSON response');
      expect(document.documentElement).toHaveClass('dark');

      await user.click(screen.getByRole('button', { name: '切换浅色' }));
      expect(document.documentElement).toHaveClass('light');
    } finally {
      getItemSpy.mockRestore();
      window.matchMedia = originalMatchMedia;
    }
  });

  it('sends active Accept-Language header and surfaces messageKey from API error envelopes', async () => {
    await setAppLocale('en');
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          success: false,
          errorCode: 'FORBIDDEN',
          messageKey: 'error.FORBIDDEN',
          message: 'Permission denied',
          traceId: 'trace-web-1',
          timestamp: '2026-12-31T00:00:00.000Z',
        }),
        { status: 403, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    let caught: unknown;
    try {
      await fetchApiData('/api/v1/protected', z.object({ ok: z.boolean() }));
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(ApiClientError);
    const apiErr = caught as ApiClientError;
    expect(apiErr.status).toBe(403);
    expect(apiErr.errorCode).toBe('FORBIDDEN');
    expect(apiErr.messageKey).toBe('error.FORBIDDEN');
    expect(apiErr.traceId).toBe('trace-web-1');

    const [, init] = fetchSpy.mock.calls[0]!;
    const headers = new Headers(init?.headers);
    expect(headers.get('Accept-Language')).toBe('en');
  });
});
