import {
  BUILTIN_ROLE_PERMISSIONS,
  projectNavigationCapabilities,
  type AuthTokenResponse,
  type AuthUser,
  type CreateInvitationResponse,
  type InvitationPreviewResponse,
  type InvitationSummary,
  type UserSummary,
} from '@abi/shared';
import { QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider } from '@tanstack/react-router';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '@/app/App';
import { createAppQueryClient } from '@/app/query-client';
import { createAppRouter } from '@/app/router';
import { ThemeProvider } from '@/app/theme-provider';
import { setAppLocale } from '@/i18n';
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

function errorEnvelope(status: number, errorCode: string, message: string) {
  return new Response(
    JSON.stringify({
      success: false,
      errorCode,
      message,
      timestamp: '2026-12-31T10:00:00.000Z',
    }),
    { status, headers: { 'Content-Type': 'application/json' } },
  );
}

const ADMIN_ROLE_ID = 'a1b00000-0000-4000-8000-000000000001';
const CREATOR_ROLE_ID = 'a1b00000-0000-4000-8000-000000000002';
const VIEWER_ROLE_ID = 'a1b00000-0000-4000-8000-000000000003';

const ROLES = [
  { id: ADMIN_ROLE_ID, code: 'admin', name: 'Admin', isBuiltin: true },
  { id: CREATOR_ROLE_ID, code: 'creator', name: 'Creator', isBuiltin: true },
  { id: VIEWER_ROLE_ID, code: 'viewer', name: 'Viewer', isBuiltin: true },
];

const ADMIN_USER: AuthUser = {
  id: '11111111-1111-4111-8111-111111111111',
  username: 'admin',
  displayName: 'Platform Admin',
  email: 'admin@example.com',
  status: 'active',
  locale: 'zh-CN',
  roles: [ROLES[0]!],
  permissions: [...BUILTIN_ROLE_PERMISSIONS.admin],
};

function makeTokenResponse(user: AuthUser, token = 'access-token-admin'): AuthTokenResponse {
  return {
    accessToken: token,
    expiresIn: 900,
    sessionId: '99999999-9999-4999-8999-999999999999',
    user,
  };
}

function renderApp(initialPath: string) {
  return render(
    <ThemeProvider defaultTheme="light">
      <App initialPath={initialPath} />
    </ThemeProvider>,
  );
}

describe('M1-6 Users, Invitations & Accept Invite UI (fetch boundary)', () => {
  beforeEach(async () => {
    configureHttpAuthHandlers({});
    useAuthStore.setState({
      status: 'booting',
      accessToken: null,
      user: null,
      sessionId: null,
      sessionGeneration: 0,
      sessionExpiredNotice: false,
      capabilities: null,
      capabilitiesLoaded: false,
      forbiddenNotice: null,
    });
    useUiStore.setState({ locale: 'zh-CN', sidebarCollapsed: false });
    await setAppLocale('zh-CN');
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('lists, creates, edits, disables, and resets password for users', async () => {
    const user = userEvent.setup();
    const usersState: UserSummary[] = [
      {
        id: ADMIN_USER.id,
        username: 'admin',
        displayName: 'Platform Admin',
        email: 'admin@example.com',
        status: 'active',
        locale: 'zh-CN',
        roles: [ROLES[0]!],
        createdAt: '2026-12-31T09:00:00.000Z',
        updatedAt: '2026-12-31T09:00:00.000Z',
      },
    ];

    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input.toString(), 'http://localhost');
      const method = init?.method ?? 'GET';

      if (url.pathname === '/api/v1/setup/status') {
        return jsonEnvelope({ initialized: true });
      }
      if (url.pathname === '/api/v1/auth/refresh') {
        return jsonEnvelope(makeTokenResponse(ADMIN_USER));
      }
      if (url.pathname === '/api/v1/nav/capabilities') {
        return jsonEnvelope(projectNavigationCapabilities(ADMIN_USER.permissions));
      }
      if (url.pathname === '/api/v1/users/assignable-roles' && method === 'GET') {
        return jsonEnvelope({ items: ROLES });
      }
      if (url.pathname === '/api/v1/users' && method === 'GET') {
        const keyword = url.searchParams.get('keyword')?.toLowerCase();
        const filtered = keyword
          ? usersState.filter(
              (u) =>
                u.username.toLowerCase().includes(keyword) ||
                u.displayName.toLowerCase().includes(keyword),
            )
          : usersState;
        return jsonEnvelope({ items: filtered, total: filtered.length, page: 1, pageSize: 20 });
      }
      if (url.pathname === '/api/v1/users' && method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          username: string;
          displayName: string;
          email?: string | null;
          roleIds: string[];
        };
        const created: UserSummary = {
          id: '22222222-2222-4222-8222-222222222222',
          username: body.username,
          displayName: body.displayName,
          email: body.email ?? null,
          status: 'active',
          locale: null,
          roles: ROLES.filter((r) => body.roleIds.includes(r.id)),
          createdAt: '2026-12-31T10:00:00.000Z',
          updatedAt: '2026-12-31T10:00:00.000Z',
        };
        usersState.push(created);
        return jsonEnvelope(created, 201);
      }
      if (url.pathname === '/api/v1/users/22222222-2222-4222-8222-222222222222/status' && method === 'PATCH') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { status: 'active' | 'disabled' };
        const target = usersState.find((u) => u.id === '22222222-2222-4222-8222-222222222222')!;
        target.status = body.status;
        return jsonEnvelope(target);
      }
      if (
        url.pathname === '/api/v1/users/22222222-2222-4222-8222-222222222222/reset-password' &&
        method === 'POST'
      ) {
        return jsonEnvelope({
          reset: true,
          userId: '22222222-2222-4222-8222-222222222222',
          revokedSessionCount: 2,
        });
      }
      if (url.pathname === '/api/v1/invitations' && method === 'GET') {
        return jsonEnvelope({ items: [], total: 0, page: 1, pageSize: 20 });
      }
      return errorEnvelope(404, 'NOT_FOUND', `Unhandled ${method} ${url.pathname}`);
    });

    renderApp('/settings/users');

    expect(await screen.findByText('Platform Admin', { selector: 'td *' })).toBeInTheDocument();

    // Open Create User form and create a user
    await user.click(screen.getByRole('button', { name: '新建用户' }));
    const createForm = screen.getByTestId('create-user-form');
    await user.type(within(createForm).getByLabelText('用户名'), 'alice');
    await user.type(within(createForm).getByLabelText('显示名'), 'Alice Wang');
    await user.type(within(createForm).getByLabelText('初始密码'), 'StrongPass#2026');
    await user.click(within(createForm).getByRole('checkbox', { name: /Creator/i }));
    await user.click(within(createForm).getByRole('button', { name: '确认' }));

    expect(await screen.findByText('Alice Wang')).toBeInTheDocument();

    // Disable Alice
    const aliceRow = screen.getByText('Alice Wang').closest('tr')!;
    await user.click(within(aliceRow).getByRole('button', { name: '停用' }));
    expect(await screen.findByText('用户已停用，其全部活跃会话已撤销')).toBeInTheDocument();

    // Reset password for Alice
    const updatedAliceRow = screen.getByText('Alice Wang').closest('tr')!;
    await user.click(within(updatedAliceRow).getByRole('button', { name: '重置密码' }));
    const resetForm = screen.getByTestId('reset-password-form');
    await user.type(within(resetForm).getByLabelText('新密码'), 'NewStrong#2027');
    await user.type(within(resetForm).getByLabelText('确认新密码'), 'NewStrong#2027');
    await user.click(within(resetForm).getByRole('button', { name: '确认' }));

    expect(await screen.findByText('密码已重置，已撤销 2 个活跃会话')).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalled();
  });

  it('creates an invitation showing a one-time link alert that disappears on dismiss, and revokes pending invitations', async () => {
    const user = userEvent.setup();
    const invitationsState: InvitationSummary[] = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input.toString(), 'http://localhost');
      const method = init?.method ?? 'GET';

      if (url.pathname === '/api/v1/setup/status') {
        return jsonEnvelope({ initialized: true });
      }
      if (url.pathname === '/api/v1/auth/refresh') {
        return jsonEnvelope(makeTokenResponse(ADMIN_USER));
      }
      if (url.pathname === '/api/v1/nav/capabilities') {
        return jsonEnvelope(projectNavigationCapabilities(ADMIN_USER.permissions));
      }
      if (url.pathname === '/api/v1/users/assignable-roles') {
        return jsonEnvelope({ items: ROLES });
      }
      if (url.pathname === '/api/v1/users' && method === 'GET') {
        return jsonEnvelope({ items: [], total: 0, page: 1, pageSize: 20 });
      }
      if (url.pathname === '/api/v1/invitations' && method === 'GET') {
        return jsonEnvelope({
          items: invitationsState,
          total: invitationsState.length,
          page: 1,
          pageSize: 20,
        });
      }
      if (url.pathname === '/api/v1/invitations' && method === 'POST') {
        const created: InvitationSummary = {
          id: '33333333-3333-4333-8333-333333333333',
          status: 'pending',
          roles: [ROLES[1]!],
          suggestedUsername: 'carol',
          email: 'carol@example.com',
          note: 'Welcome aboard',
          expiresAt: '2027-01-03T10:00:00.000Z',
          usedAt: null,
          usedByUserId: null,
          usedByUsername: null,
          revokedAt: null,
          revokedBy: null,
          createdBy: ADMIN_USER.id,
          createdByUsername: 'admin',
          createdAt: '2026-12-31T10:00:00.000Z',
        };
        invitationsState.push(created);
        const payload: CreateInvitationResponse = {
          invitation: created,
          inviteToken: 'ONE_TIME_SECRET_TOKEN_XYZ',
          inviteUrl: '/invite/ONE_TIME_SECRET_TOKEN_XYZ',
        };
        return jsonEnvelope(payload, 201);
      }
      if (
        url.pathname === '/api/v1/invitations/33333333-3333-4333-8333-333333333333/revoke' &&
        method === 'POST'
      ) {
        const target = invitationsState[0]!;
        const updated: InvitationSummary = {
          ...target,
          status: 'revoked',
          revokedAt: '2026-12-31T10:05:00.000Z',
          revokedBy: ADMIN_USER.id,
        };
        invitationsState[0] = updated;
        return jsonEnvelope(updated);
      }
      return errorEnvelope(404, 'NOT_FOUND', `Unhandled ${method} ${url.pathname}`);
    });

    renderApp('/settings/users');

    // Switch to Invitations tab
    await user.click(await screen.findByRole('button', { name: '邀请链接' }));
    await user.click(screen.getByRole('button', { name: '生成邀请链接' }));

    const invForm = screen.getByTestId('create-invitation-form');
    await user.click(within(invForm).getByRole('checkbox', { name: /Creator/i }));
    await user.type(within(invForm).getByLabelText('建议用户名（可选）'), 'carol');
    await user.click(within(invForm).getByRole('button', { name: '确认' }));

    const alert = await screen.findByTestId('one-time-invite-alert');
    expect(within(alert).getByText(/ONE_TIME_SECRET_TOKEN_XYZ/)).toBeInTheDocument();

    // Dismissing hides the one-time link permanently
    await user.click(within(alert).getByRole('button', { name: '关闭提示' }));
    await waitFor(() => {
      expect(screen.queryByText(/ONE_TIME_SECRET_TOKEN_XYZ/)).not.toBeInTheDocument();
    });

    // Revoke pending invitation
    const invRow = screen.getByText('carol').closest('tr')!;
    await user.click(within(invRow).getByRole('button', { name: '撤销' }));
    expect(await screen.findByText('邀请链接已撤销')).toBeInTheDocument();
  });

  it('allows an unauthenticated invitee to preview and accept an invitation and auto-login', async () => {
    const user = userEvent.setup();
    const invitedUser: AuthUser = {
      id: '44444444-4444-4444-8444-444444444444',
      username: 'carol',
      displayName: 'Carol Xu',
      email: 'carol@example.com',
      status: 'active',
      locale: null,
      roles: [ROLES[1]!],
      permissions: [...BUILTIN_ROLE_PERMISSIONS.creator],
    };

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input.toString(), 'http://localhost');
      const method = init?.method ?? 'GET';

      if (url.pathname === '/api/v1/setup/status') {
        return jsonEnvelope({ initialized: true });
      }
      if (url.pathname === '/api/v1/auth/refresh') {
        return errorEnvelope(401, 'UNAUTHORIZED', 'Not authenticated');
      }
      if (url.pathname === '/api/v1/auth/invitations/valid-token-123' && method === 'GET') {
        const preview: InvitationPreviewResponse = {
          valid: true,
          status: 'pending',
          suggestedUsername: 'carol',
          email: 'carol@example.com',
          note: 'Welcome to ABI',
          roles: [ROLES[1]!],
          expiresAt: '2027-01-03T10:00:00.000Z',
        };
        return jsonEnvelope(preview);
      }
      if (url.pathname === '/api/v1/auth/invitations/valid-token-123/accept' && method === 'POST') {
        return jsonEnvelope(makeTokenResponse(invitedUser, 'carol-token'), 201);
      }
      if (url.pathname === '/api/v1/nav/capabilities') {
        return jsonEnvelope(projectNavigationCapabilities(invitedUser.permissions));
      }
      return errorEnvelope(404, 'NOT_FOUND', `Unhandled ${method} ${url.pathname}`);
    });

    renderApp('/invite/valid-token-123');

    // Stays on invite page, shows note & prefilled suggested username
    expect(await screen.findByText('Welcome to ABI')).toBeInTheDocument();
    const usernameInput = screen.getByLabelText('用户名') as HTMLInputElement;
    expect(usernameInput.value).toBe('carol');

    await user.type(screen.getByLabelText('显示名'), 'Carol Xu');
    await user.type(screen.getByLabelText('密码'), 'TeamPass#2026');
    await user.type(screen.getByLabelText('确认密码'), 'TeamPass#2026');
    await user.click(screen.getByRole('button', { name: '激活并登录' }));

    // Auto-logged in and routed to workspace workbench
    expect(await screen.findByRole('button', { name: '开始对话' })).toBeInTheDocument();
    expect(useAuthStore.getState().status).toBe('authenticated');
    expect(useAuthStore.getState().user?.username).toBe('carol');
  });

  it('shows a clear unavailable message for expired or invalid invitations', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(typeof input === 'string' ? input : input.toString(), 'http://localhost');
      if (url.pathname === '/api/v1/setup/status') {
        return jsonEnvelope({ initialized: true });
      }
      if (url.pathname === '/api/v1/auth/refresh') {
        return errorEnvelope(401, 'UNAUTHORIZED', 'Not authenticated');
      }
      if (url.pathname === '/api/v1/auth/invitations/expired-token') {
        const preview: InvitationPreviewResponse = {
          valid: false,
          status: 'expired',
          suggestedUsername: null,
          email: null,
          note: null,
          roles: [],
          expiresAt: '2026-12-30T10:00:00.000Z',
        };
        return jsonEnvelope(preview);
      }
      return errorEnvelope(404, 'NOT_FOUND', 'Not found');
    });

    renderApp('/invite/expired-token');

    expect(await screen.findByText('邀请链接不可用')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '前往登录' })).toBeInTheDocument();
  });

  it('validates password policy client-side on AcceptInvitePage before calling accept API', async () => {
    const user = userEvent.setup();
    let acceptCalled = false;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input.toString(), 'http://localhost');
      if (url.pathname === '/api/v1/setup/status') {
        return jsonEnvelope({ initialized: true });
      }
      if (url.pathname === '/api/v1/system/public') {
        return jsonEnvelope({
          instanceName: 'ABI',
          defaultLocale: 'zh-CN',
          passwordPolicy: { minLength: 12, requireCharClasses: 3, forbiddenUsername: true },
        });
      }
      if (url.pathname === '/api/v1/auth/refresh') {
        return errorEnvelope(401, 'UNAUTHORIZED', 'Not authenticated');
      }
      if (url.pathname === '/api/v1/auth/invitations/policy-token' && (init?.method ?? 'GET') === 'GET') {
        return jsonEnvelope({
          valid: true,
          status: 'pending',
          suggestedUsername: 'carol',
          email: null,
          note: 'Policy check',
          roles: [ROLES[2]!],
          expiresAt: '2027-01-03T10:00:00.000Z',
        });
      }
      if (url.pathname.endsWith('/accept')) {
        acceptCalled = true;
        return errorEnvelope(400, 'VALIDATION_ERROR', 'Should not be called');
      }
      return errorEnvelope(404, 'NOT_FOUND', 'Not found');
    });

    renderApp('/invite/policy-token');

    expect(await screen.findByText('Policy check')).toBeInTheDocument();
    await user.type(screen.getByLabelText('显示名'), 'Carol');
    await user.type(screen.getByLabelText('密码'), 'carolshort');
    await user.type(screen.getByLabelText('确认密码'), 'carolshort');
    await user.click(screen.getByRole('button', { name: '激活并登录' }));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('密码长度不能少于 12 位');
    expect(alert).toHaveTextContent('密码不能包含用户名');
    expect(acceptCalled).toBe(false);
  });

  it('resets prefilled suggestedUsername and fields when invite token route param changes', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(typeof input === 'string' ? input : input.toString(), 'http://localhost');
      if (url.pathname === '/api/v1/setup/status') return jsonEnvelope({ initialized: true });
      if (url.pathname === '/api/v1/system/public') {
        return jsonEnvelope({
          instanceName: 'ABI',
          defaultLocale: 'zh-CN',
          passwordPolicy: { minLength: 8, requireCharClasses: 0, forbiddenUsername: true },
        });
      }
      if (url.pathname === '/api/v1/auth/refresh') {
        return errorEnvelope(401, 'UNAUTHORIZED', 'Not authenticated');
      }
      if (url.pathname === '/api/v1/auth/invitations/token-a') {
        return jsonEnvelope({
          valid: true,
          status: 'pending',
          suggestedUsername: 'alice_a',
          email: null,
          note: 'Invite A',
          roles: [ROLES[2]!],
          expiresAt: '2027-01-03T10:00:00.000Z',
        });
      }
      if (url.pathname === '/api/v1/auth/invitations/token-b') {
        return jsonEnvelope({
          valid: true,
          status: 'pending',
          suggestedUsername: 'bob_b',
          email: null,
          note: 'Invite B',
          roles: [ROLES[1]!],
          expiresAt: '2027-01-03T10:00:00.000Z',
        });
      }
      return errorEnvelope(404, 'NOT_FOUND', 'Not found');
    });

    const queryClient = createAppQueryClient();
    const router = createAppRouter('/invite/token-a');
    render(
      <ThemeProvider defaultTheme="light">
        <QueryClientProvider client={queryClient}>
          <RouterProvider router={router} />
        </QueryClientProvider>
      </ThemeProvider>,
    );

    expect(await screen.findByText('Invite A')).toBeInTheDocument();
    expect(screen.getByLabelText('用户名')).toHaveValue('alice_a');

    await router.navigate({ to: '/invite/$token', params: { token: 'token-b' } });

    expect(await screen.findByText('Invite B')).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByLabelText('用户名')).toHaveValue('bob_b');
    });
  });
});
