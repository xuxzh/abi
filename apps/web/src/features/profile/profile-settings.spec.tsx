import {
  projectNavigationCapabilities,
  type AuthTokenResponse,
  type AuthUser,
  type UserSessionSummary,
} from '@abi/shared';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '@/app/App';
import { ThemeProvider } from '@/app/theme-provider';
import { fetchCurrentAuth } from '@/features/auth/auth-api';
import { LOCALE_STORAGE_KEY, i18n, setAppLocale } from '@/i18n';
import { configureHttpAuthHandlers } from '@/lib/http';
import { useAuthStore } from '@/stores/auth-store';
import { useUiStore } from '@/stores/ui-store';

function jsonEnvelope<T>(data: T, status = 200) {
  return new Response(
    JSON.stringify({
      success: true,
      code: 0,
      data,
      timestamp: '2026-12-31T10:00:00.000Z',
    }),
    { status, headers: { 'Content-Type': 'application/json' } },
  );
}

function errorEnvelope(
  status: number,
  errorCode: string,
  message: string,
  options?: {
    readonly messageKey?: string;
    readonly errors?: Array<{ field: string; message: string; code?: string }>;
  },
) {
  return new Response(
    JSON.stringify({
      success: false,
      errorCode,
      ...(options?.messageKey ? { messageKey: options.messageKey } : {}),
      message,
      ...(options?.errors ? { errors: options.errors } : {}),
      timestamp: '2026-12-31T10:00:00.000Z',
    }),
    { status, headers: { 'Content-Type': 'application/json' } },
  );
}

const SESSION_CURRENT_ID = '33333333-3333-4333-8333-333333333331';
const SESSION_OTHER_ID = '33333333-3333-4333-8333-333333333332';
const SESSION_ROTATED_ID = '33333333-3333-4333-8333-333333333333';

function makeUser(overrides: Partial<AuthUser> = {}): AuthUser {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    username: 'alice',
    displayName: 'Alice Initial',
    email: 'alice@example.com',
    status: 'active',
    locale: 'zh-CN',
    roles: [
      {
        id: 'a1b00000-0000-4000-8000-000000000001',
        code: 'admin',
        name: 'Admin',
        isBuiltin: true,
      },
    ],
    permissions: ['user.manage', 'chat.use', 'page.view'],
    ...overrides,
  };
}

function makeAuthPayload(
  user: AuthUser,
  accessToken: string,
  sessionId = SESSION_CURRENT_ID,
): AuthTokenResponse {
  return {
    accessToken,
    expiresIn: 900,
    sessionId,
    user,
  };
}

const INITIAL_SESSIONS: UserSessionSummary[] = [
  {
    id: SESSION_CURRENT_ID,
    isCurrent: true,
    ipAddress: '127.0.0.1',
    userAgent: 'Mozilla/5.0 Desktop Chrome',
    createdAt: '2026-12-31T08:00:00.000Z',
    lastUsedAt: '2026-12-31T09:55:00.000Z',
    expiresAt: '2027-01-07T08:00:00.000Z',
  },
  {
    id: SESSION_OTHER_ID,
    isCurrent: false,
    ipAddress: '10.0.0.42',
    userAgent: 'MobileSafari/18.0 iPhone',
    createdAt: '2026-12-31T09:00:00.000Z',
    lastUsedAt: '2026-12-31T09:30:00.000Z',
    expiresAt: '2027-01-07T09:00:00.000Z',
  },
];

describe('M1-3 ProfileSettingsPage, locale preference sync & self-service session management', () => {
  beforeEach(async () => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    document.documentElement.lang = 'zh-CN';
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

  it('syncs user.locale on session restore & GET /auth/me, and updates displayName + locale including null fallback', async () => {
    let serverUser = makeUser({ locale: 'en' });

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? 'GET';

      if (url.endsWith('/api/v1/setup/status')) {
        return jsonEnvelope({ initialized: true });
      }
      if (url.endsWith('/api/v1/auth/refresh') && method === 'POST') {
        return jsonEnvelope(makeAuthPayload(serverUser, 'tok-restore-en'));
      }
      if (url.endsWith('/api/v1/auth/me') && method === 'GET') {
        return jsonEnvelope({ user: serverUser, sessionId: SESSION_CURRENT_ID });
      }
      if (url.endsWith('/api/v1/auth/me') && method === 'PATCH') {
        const body = JSON.parse(String(init?.body)) as {
          displayName?: string;
          locale?: 'zh-CN' | 'en' | null;
        };
        serverUser = {
          ...serverUser,
          ...(body.displayName !== undefined ? { displayName: body.displayName } : {}),
          ...(body.locale !== undefined ? { locale: body.locale } : {}),
        };
        return jsonEnvelope({ user: serverUser, sessionId: SESSION_CURRENT_ID });
      }
      if (url.endsWith('/api/v1/auth/sessions') && method === 'GET') {
        return jsonEnvelope({ sessions: INITIAL_SESSIONS });
      }
      if (url.endsWith('/api/v1/nav/capabilities') && method === 'GET') {
        return jsonEnvelope(projectNavigationCapabilities(serverUser.permissions));
      }
      return errorEnvelope(404, 'NOT_FOUND', 'Not found');
    });

    const user = userEvent.setup();
    render(
      <ThemeProvider defaultTheme="light">
        <App initialPath="/settings/profile" />
      </ThemeProvider>,
    );

    // Restoring session with user.locale = 'en' immediately switches UI to English
    expect(await screen.findByRole('heading', { name: 'Profile & Language' })).toBeInTheDocument();
    expect(i18n.language).toBe('en');
    expect(document.documentElement.lang).toBe('en');

    // Update displayName and switch user.locale to 'zh-CN'
    const displayNameInput = screen.getByLabelText('Display name');
    await user.clear(displayNameInput);
    await user.type(displayNameInput, 'Alice Chen');
    await user.selectOptions(screen.getByLabelText('Language preference'), 'zh-CN');
    await user.click(screen.getByRole('button', { name: 'Save profile' }));

    // UI immediately switches to zh-CN and updates header displayName
    expect(await screen.findByRole('heading', { name: '个人资料与语言' })).toBeInTheDocument();
    expect(i18n.language).toBe('zh-CN');
    expect(document.documentElement.lang).toBe('zh-CN');
    expect(screen.getByText('Alice Chen')).toBeInTheDocument();

    // Switch locale preference to null (follow browser / default)
    await user.selectOptions(screen.getByLabelText('语言偏好'), '');
    await user.click(screen.getByRole('button', { name: '保存资料' }));

    await waitFor(() => {
      expect(useAuthStore.getState().user?.locale).toBeNull();
    });
    expect(window.localStorage.getItem(LOCALE_STORAGE_KEY)).toBeNull();

    // Calling fetchCurrentAuth (GET /api/v1/auth/me) applies server user.locale immediately
    serverUser = makeUser({ displayName: 'Alice Remote', locale: 'en' });
    await fetchCurrentAuth();
    expect(useAuthStore.getState().user?.displayName).toBe('Alice Remote');
    expect(i18n.language).toBe('en');
    expect(fetchSpy).toHaveBeenCalled();
  });

  it('validates password form, surfaces localized API errors, rotates token in memory, and refreshes sessions', async () => {
    const serverUser = makeUser({ locale: 'zh-CN' });
    let activeSessions = [...INITIAL_SESSIONS];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? 'GET';

      if (url.endsWith('/api/v1/setup/status')) {
        return jsonEnvelope({ initialized: true });
      }
      if (url.endsWith('/api/v1/system/public')) {
        return jsonEnvelope({
          instanceName: 'ABI',
          defaultLocale: 'zh-CN',
          passwordPolicy: { minLength: 10, requireCharClasses: 0, forbiddenUsername: true },
        });
      }
      if (url.endsWith('/api/v1/auth/refresh') && method === 'POST') {
        return jsonEnvelope(makeAuthPayload(serverUser, 'tok-old-pw'));
      }
      if (url.endsWith('/api/v1/auth/me') && method === 'GET') {
        return jsonEnvelope({ user: serverUser, sessionId: SESSION_CURRENT_ID });
      }
      if (url.endsWith('/api/v1/auth/sessions') && method === 'GET') {
        return jsonEnvelope({ sessions: activeSessions });
      }
      if (url.endsWith('/api/v1/nav/capabilities') && method === 'GET') {
        return jsonEnvelope(projectNavigationCapabilities(serverUser.permissions));
      }
      if (url.endsWith('/api/v1/auth/password') && method === 'POST') {
        const body = JSON.parse(String(init?.body)) as {
          currentPassword: string;
          newPassword: string;
        };
        if (body.currentPassword === 'WrongOld!1') {
          return errorEnvelope(400, 'VALIDATION_ERROR', '当前密码不正确', {
            messageKey: 'auth.invalidCurrentPassword',
            errors: [
              {
                field: 'currentPassword',
                code: 'INVALID_CURRENT_PASSWORD',
                message: '当前密码不正确',
              },
            ],
          });
        }
        if (body.newPassword === 'short') {
          return errorEnvelope(400, 'VALIDATION_ERROR', '密码不符合当前安全策略要求', {
            messageKey: 'auth.passwordPolicyViolation',
            errors: [
              {
                field: 'newPassword',
                code: 'TOO_SHORT',
                message: '密码长度不能少于 10 位',
              },
            ],
          });
        }
        activeSessions = [
          {
            ...INITIAL_SESSIONS[0]!,
            id: SESSION_ROTATED_ID,
            isCurrent: true,
          },
        ];
        return jsonEnvelope(
          makeAuthPayload(serverUser, 'tok-rotated-after-pw', SESSION_ROTATED_ID),
        );
      }
      return errorEnvelope(404, 'NOT_FOUND', 'Not found');
    });

    const user = userEvent.setup();
    render(
      <ThemeProvider defaultTheme="light">
        <App initialPath="/settings/profile" />
      </ThemeProvider>,
    );

    expect(await screen.findByRole('heading', { name: '修改密码' })).toBeInTheDocument();
    expect(await screen.findByText('MobileSafari/18.0 iPhone')).toBeInTheDocument();

    // 1. Mismatch confirmation rejected locally
    await user.type(screen.getByLabelText('当前密码'), 'CurrentPass!1');
    await user.type(screen.getByLabelText('新密码'), 'NewStrong!2027');
    await user.type(screen.getByLabelText('确认新密码'), 'Different!2027');
    await user.click(screen.getByRole('button', { name: '更新密码' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('两次输入的密码不一致');

    // 2. Wrong current password surfaces API localized error
    await user.clear(screen.getByLabelText('当前密码'));
    await user.clear(screen.getByLabelText('新密码'));
    await user.clear(screen.getByLabelText('确认新密码'));
    await user.type(screen.getByLabelText('当前密码'), 'WrongOld!1');
    await user.type(screen.getByLabelText('新密码'), 'NewStrong!2027');
    await user.type(screen.getByLabelText('确认新密码'), 'NewStrong!2027');
    await user.click(screen.getByRole('button', { name: '更新密码' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('当前密码不正确');

    // 3. Policy violation surfaces localized field detail without duplicating the first message
    await user.clear(screen.getByLabelText('当前密码'));
    await user.clear(screen.getByLabelText('新密码'));
    await user.clear(screen.getByLabelText('确认新密码'));
    await user.type(screen.getByLabelText('当前密码'), 'CurrentPass!1');
    await user.type(screen.getByLabelText('新密码'), 'short');
    await user.type(screen.getByLabelText('确认新密码'), 'short');
    await user.click(screen.getByRole('button', { name: '更新密码' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/^密码长度不能少于 10 位$/);

    // 4. Valid password change rotates memory token + sessionId, clears inputs, refreshes sessions
    await user.clear(screen.getByLabelText('新密码'));
    await user.clear(screen.getByLabelText('确认新密码'));
    await user.type(screen.getByLabelText('新密码'), 'NewStrong!2027');
    await user.type(screen.getByLabelText('确认新密码'), 'NewStrong!2027');
    await user.click(screen.getByRole('button', { name: '更新密码' }));

    await waitFor(() => {
      expect(useAuthStore.getState().accessToken).toBe('tok-rotated-after-pw');
      expect(useAuthStore.getState().sessionId).toBe(SESSION_ROTATED_ID);
    });
    expect((screen.getByLabelText('当前密码') as HTMLInputElement).value).toBe('');
    expect((screen.getByLabelText('新密码') as HTMLInputElement).value).toBe('');
    expect(window.localStorage.getItem('accessToken')).toBeNull();
    expect(window.sessionStorage.getItem('accessToken')).toBeNull();

    // Sessions list refreshed -> other device removed
    await waitFor(() => {
      expect(screen.queryByText('MobileSafari/18.0 iPhone')).not.toBeInTheDocument();
    });
  });

  it('lists active sessions, revokes another device, and logs out cleanly when revoking current session', async () => {
    const serverUser = makeUser({ locale: 'zh-CN' });
    let activeSessions = [...INITIAL_SESSIONS];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? 'GET';

      if (url.endsWith('/api/v1/setup/status')) {
        return jsonEnvelope({ initialized: true });
      }
      if (url.endsWith('/api/v1/auth/refresh') && method === 'POST') {
        return jsonEnvelope(makeAuthPayload(serverUser, 'tok-sessions'));
      }
      if (url.endsWith('/api/v1/auth/me') && method === 'GET') {
        return jsonEnvelope({ user: serverUser, sessionId: SESSION_CURRENT_ID });
      }
      if (url.endsWith('/api/v1/auth/sessions') && method === 'GET') {
        return jsonEnvelope({ sessions: activeSessions });
      }
      if (url.endsWith('/api/v1/nav/capabilities') && method === 'GET') {
        return jsonEnvelope(projectNavigationCapabilities(serverUser.permissions));
      }
      if (url.endsWith(`/api/v1/auth/sessions/${SESSION_OTHER_ID}`) && method === 'DELETE') {
        activeSessions = activeSessions.filter((s) => s.id !== SESSION_OTHER_ID);
        return jsonEnvelope({ revoked: true, sessionId: SESSION_OTHER_ID, isCurrent: false });
      }
      if (url.endsWith(`/api/v1/auth/sessions/${SESSION_CURRENT_ID}`) && method === 'DELETE') {
        activeSessions = activeSessions.filter((s) => s.id !== SESSION_CURRENT_ID);
        return jsonEnvelope({ revoked: true, sessionId: SESSION_CURRENT_ID, isCurrent: true });
      }
      return errorEnvelope(404, 'NOT_FOUND', 'Not found');
    });

    const user = userEvent.setup();
    render(
      <ThemeProvider defaultTheme="light">
        <App initialPath="/settings/profile" />
      </ThemeProvider>,
    );

    expect(await screen.findByText('Mozilla/5.0 Desktop Chrome')).toBeInTheDocument();
    expect(screen.getByText('MobileSafari/18.0 iPhone')).toBeInTheDocument();
    expect(screen.getByText('当前设备')).toBeInTheDocument();

    // Revoke other device
    const otherRow = screen.getByTestId(`session-row-${SESSION_OTHER_ID}`);
    await user.click(within(otherRow).getByRole('button', { name: '注销此设备' }));

    await waitFor(() => {
      expect(screen.queryByText('MobileSafari/18.0 iPhone')).not.toBeInTheDocument();
    });
    expect(useAuthStore.getState().status).toBe('authenticated');

    // Revoke current device -> clears session and redirects to /login
    const currentRow = screen.getByTestId(`session-row-${SESSION_CURRENT_ID}`);
    await user.click(within(currentRow).getByRole('button', { name: '注销此设备' }));

    expect(await screen.findByRole('heading', { name: '登录 ABI' })).toBeInTheDocument();
    expect(useAuthStore.getState().status).toBe('unauthenticated');
    expect(useAuthStore.getState().accessToken).toBeNull();
  });
});
