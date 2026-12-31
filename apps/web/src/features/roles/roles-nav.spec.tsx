import {
  BUILTIN_ROLE_PERMISSIONS,
  FUNCTION_PERMISSIONS,
  buildLocalizedPermissionCatalog,
  projectNavigationCapabilities,
  type AuthTokenResponse,
  type AuthUser,
  type RoleMembersResponse,
  type RoleSummary,
} from '@abi/shared';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '@/app/App';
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
      timestamp: '2026-12-31T10:00:00.000Z',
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

const ADMIN_ROLE_ID = 'a1b00000-0000-4000-8000-000000000001';
const CREATOR_ROLE_ID = 'a1b00000-0000-4000-8000-000000000002';
const VIEWER_ROLE_ID = 'a1b00000-0000-4000-8000-000000000003';
const CUSTOM_ROLE_ID = 'c1c00000-0000-4000-8000-000000000099';

const ADMIN_USER: AuthUser = {
  id: '11111111-1111-4111-8111-111111111111',
  username: 'admin',
  displayName: 'Platform Admin',
  email: 'admin@example.com',
  status: 'active',
  locale: 'zh-CN',
  roles: [{ id: ADMIN_ROLE_ID, code: 'admin', name: 'Admin', isBuiltin: true }],
  permissions: [...BUILTIN_ROLE_PERMISSIONS.admin],
};

const CREATOR_USER: AuthUser = {
  id: '22222222-2222-4222-8222-222222222222',
  username: 'creator',
  displayName: 'Creator Alice',
  email: null,
  status: 'active',
  locale: 'zh-CN',
  roles: [{ id: CREATOR_ROLE_ID, code: 'creator', name: 'Creator', isBuiltin: true }],
  permissions: [...BUILTIN_ROLE_PERMISSIONS.creator],
};

const VIEWER_USER: AuthUser = {
  id: '33333333-3333-4333-8333-333333333333',
  username: 'viewer',
  displayName: 'Viewer Bob',
  email: null,
  status: 'active',
  locale: 'zh-CN',
  roles: [{ id: VIEWER_ROLE_ID, code: 'viewer', name: 'Viewer', isBuiltin: true }],
  permissions: [...BUILTIN_ROLE_PERMISSIONS.viewer],
};

function makeAuthPayload(user: AuthUser, token = 'tok-nav'): AuthTokenResponse {
  return {
    accessToken: token,
    expiresIn: 900,
    sessionId: '44444444-4444-4444-8444-444444444444',
    user,
  };
}

function makeBuiltinRoles(): RoleSummary[] {
  const now = '2026-12-31T00:00:00.000Z';
  return [
    {
      id: ADMIN_ROLE_ID,
      code: 'admin',
      name: 'Admin',
      description: 'Built-in administrator role',
      isBuiltin: true,
      permissions: [...FUNCTION_PERMISSIONS],
      memberCount: 1,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: CREATOR_ROLE_ID,
      code: 'creator',
      name: 'Creator',
      description: 'Built-in creator role',
      isBuiltin: true,
      permissions: [...BUILTIN_ROLE_PERMISSIONS.creator],
      memberCount: 1,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: VIEWER_ROLE_ID,
      code: 'viewer',
      name: 'Viewer',
      description: 'Built-in viewer role',
      isBuiltin: true,
      permissions: [...BUILTIN_ROLE_PERMISSIONS.viewer],
      memberCount: 1,
      createdAt: now,
      updatedAt: now,
    },
  ];
}

describe('M1-4 Fixed navigation projection, role landing, 403 handling & RolesManagementPage', () => {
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

  it('lands Viewer on /pages with restricted sidebar, supports collapse toggle, and renders 403 on unauthorized deep links without logging out', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/api/v1/setup/status')) {
        return jsonEnvelope({ initialized: true });
      }
      if (url.endsWith('/api/v1/auth/refresh')) {
        return jsonEnvelope(makeAuthPayload(VIEWER_USER, 'viewer-tok'));
      }
      if (url.endsWith('/api/v1/nav/capabilities')) {
        return jsonEnvelope(projectNavigationCapabilities(VIEWER_USER.permissions));
      }
      return errorEnvelope(404, 'NOT_FOUND', 'Not found');
    });

    const user = userEvent.setup();
    render(
      <ThemeProvider defaultTheme="light">
        <App initialPath="/" />
      </ThemeProvider>,
    );

    // Lands on /pages placeholder
    expect(await screen.findByRole('heading', { name: '分析页面' })).toBeInTheDocument();

    const sidebar = screen.getByRole('complementary', { name: '主导航' });
    expect(within(sidebar).getByRole('link', { name: '页面' })).toBeInTheDocument();
    expect(within(sidebar).getByRole('link', { name: '设置' })).toBeInTheDocument();
    expect(within(sidebar).queryByRole('link', { name: '新建对话' })).not.toBeInTheDocument();
    expect(within(sidebar).queryByRole('link', { name: '数据源' })).not.toBeInTheDocument();
    expect(within(sidebar).queryByRole('link', { name: 'SQL 工作台' })).not.toBeInTheDocument();
    expect(within(sidebar).queryByRole('link', { name: '最近对话' })).not.toBeInTheDocument();

    // Collapse and re-expand sidebar
    expect(sidebar).toHaveAttribute('data-collapsed', 'false');
    await user.click(within(sidebar).getByRole('button', { name: '折叠导航栏' }));
    expect(sidebar).toHaveAttribute('data-collapsed', 'true');
    await user.click(within(sidebar).getByRole('button', { name: '展开导航栏' }));
    expect(sidebar).toHaveAttribute('data-collapsed', 'false');

    // Deep link to /settings/roles shows 403 ForbiddenPage and stays authenticated
    cleanup();
    render(
      <ThemeProvider defaultTheme="light">
        <App initialPath="/settings/roles" />
      </ThemeProvider>,
    );
    expect(await screen.findByRole('heading', { name: '无权访问' })).toBeInTheDocument();
    expect(useAuthStore.getState().status).toBe('authenticated');
    expect(useAuthStore.getState().accessToken).toBe('viewer-tok');
  });

  it('lands Creator on /workspace with creator-only sidebar entries', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/api/v1/setup/status')) {
        return jsonEnvelope({ initialized: true });
      }
      if (url.endsWith('/api/v1/auth/refresh')) {
        return jsonEnvelope(makeAuthPayload(CREATOR_USER, 'creator-tok'));
      }
      if (url.endsWith('/api/v1/nav/capabilities')) {
        return jsonEnvelope(projectNavigationCapabilities(CREATOR_USER.permissions));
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

    expect(await screen.findByRole('heading', { name: '对话工作台' })).toBeInTheDocument();
    const sidebar = screen.getByRole('complementary', { name: '主导航' });
    expect(within(sidebar).getByRole('link', { name: '新建对话' })).toBeInTheDocument();
    expect(within(sidebar).getByRole('link', { name: '页面' })).toBeInTheDocument();
    expect(within(sidebar).getByRole('link', { name: '最近对话' })).toBeInTheDocument();
    expect(within(sidebar).getByRole('link', { name: '设置' })).toBeInTheDocument();
    expect(within(sidebar).queryByRole('link', { name: '数据源' })).not.toBeInTheDocument();
    expect(within(sidebar).queryByRole('link', { name: 'SQL 工作台' })).not.toBeInTheDocument();
  });

  it('does NOT log out on 403 API response, displays forbidden banner, and immediately refreshes nav capabilities & user', async () => {
    let roleManageRevoked = false;
    let meCalls = 0;

    const currentUser = (): AuthUser => ({
      ...ADMIN_USER,
      permissions: roleManageRevoked
        ? ['page.view']
        : ['page.view', 'chat.use', 'role.manage'],
    });

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/api/v1/setup/status')) {
        return jsonEnvelope({ initialized: true });
      }
      if (url.endsWith('/api/v1/auth/refresh')) {
        return jsonEnvelope(makeAuthPayload(currentUser(), 'tok-live-revoke'));
      }
      if (url.endsWith('/api/v1/auth/me')) {
        meCalls += 1;
        return jsonEnvelope({
          user: currentUser(),
          sessionId: '44444444-4444-4444-8444-444444444444',
        });
      }
      if (url.endsWith('/api/v1/nav/capabilities')) {
        return jsonEnvelope(projectNavigationCapabilities(currentUser().permissions));
      }
      if (url.endsWith('/api/v1/permissions')) {
        return jsonEnvelope({ items: buildLocalizedPermissionCatalog('zh-CN') });
      }
      if (url.endsWith('/api/v1/roles')) {
        roleManageRevoked = true;
        return errorEnvelope(403, 'FORBIDDEN', '无权执行此操作', 'error.FORBIDDEN');
      }
      return errorEnvelope(404, 'NOT_FOUND', 'Not found');
    });

    render(
      <ThemeProvider defaultTheme="light">
        <App initialPath="/settings/roles" />
      </ThemeProvider>,
    );

    // 403 triggers banner + capability refresh -> user stays authenticated and loses chat/roles access live
    expect(await screen.findByText(/权限不足：无权执行此操作/)).toBeInTheDocument();
    expect(useAuthStore.getState().status).toBe('authenticated');
    expect(useAuthStore.getState().accessToken).toBe('tok-live-revoke');

    await waitFor(() => {
      expect(meCalls).toBeGreaterThanOrEqual(1);
      expect(useAuthStore.getState().capabilities?.settings.roles).toBe(false);
    });

    const sidebar = screen.getByRole('complementary', { name: '主导航' });
    expect(within(sidebar).queryByRole('link', { name: '新建对话' })).not.toBeInTheDocument();
    expect(await screen.findByRole('heading', { name: '无权访问' })).toBeInTheDocument();
  });

  it('manages builtin immutability and custom role CRUD (create, edit, permissions, members, delete) in RolesManagementPage', async () => {
    let roles = makeBuiltinRoles();
    const membersByRole = new Map<string, RoleMembersResponse>([
      [
        ADMIN_ROLE_ID,
        {
          roleId: ADMIN_ROLE_ID,
          roleCode: 'admin',
          isBuiltin: true,
          members: [
            {
              userId: ADMIN_USER.id,
              username: ADMIN_USER.username,
              displayName: ADMIN_USER.displayName,
              email: ADMIN_USER.email,
              status: 'active',
              assignedAt: '2026-12-31T00:00:00.000Z',
            },
          ],
          assignableUsers: [
            {
              userId: ADMIN_USER.id,
              username: ADMIN_USER.username,
              displayName: ADMIN_USER.displayName,
              status: 'active',
            },
            {
              userId: VIEWER_USER.id,
              username: VIEWER_USER.username,
              displayName: VIEWER_USER.displayName,
              status: 'active',
            },
          ],
        },
      ],
    ]);

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? 'GET';

      if (url.endsWith('/api/v1/setup/status')) {
        return jsonEnvelope({ initialized: true });
      }
      if (url.endsWith('/api/v1/auth/refresh')) {
        return jsonEnvelope(makeAuthPayload(ADMIN_USER, 'admin-tok'));
      }
      if (url.endsWith('/api/v1/auth/me')) {
        return jsonEnvelope({
          user: ADMIN_USER,
          sessionId: '44444444-4444-4444-8444-444444444444',
        });
      }
      if (url.endsWith('/api/v1/nav/capabilities')) {
        return jsonEnvelope(projectNavigationCapabilities(ADMIN_USER.permissions));
      }
      if (url.endsWith('/api/v1/permissions')) {
        return jsonEnvelope({ items: buildLocalizedPermissionCatalog('zh-CN') });
      }
      if (url.endsWith('/api/v1/roles') && method === 'GET') {
        return jsonEnvelope({ items: roles });
      }
      if (url.endsWith('/api/v1/roles') && method === 'POST') {
        const body = JSON.parse(String(init?.body)) as {
          code: string;
          name: string;
          description?: string;
          permissions?: string[];
        };
        const created: RoleSummary = {
          id: CUSTOM_ROLE_ID,
          code: body.code,
          name: body.name,
          description: body.description ?? '',
          isBuiltin: false,
          permissions: (body.permissions ?? []) as RoleSummary['permissions'],
          memberCount: 0,
          createdAt: '2026-12-31T10:00:00.000Z',
          updatedAt: '2026-12-31T10:00:00.000Z',
        };
        roles = [...roles, created];
        membersByRole.set(CUSTOM_ROLE_ID, {
          roleId: CUSTOM_ROLE_ID,
          roleCode: created.code,
          isBuiltin: false,
          members: [],
          assignableUsers: [
            {
              userId: ADMIN_USER.id,
              username: ADMIN_USER.username,
              displayName: ADMIN_USER.displayName,
              status: 'active',
            },
            {
              userId: VIEWER_USER.id,
              username: VIEWER_USER.username,
              displayName: VIEWER_USER.displayName,
              status: 'active',
            },
          ],
        });
        return jsonEnvelope(created, 201);
      }
      if (url.endsWith(`/api/v1/roles/${CUSTOM_ROLE_ID}/members`) && method === 'GET') {
        return jsonEnvelope(membersByRole.get(CUSTOM_ROLE_ID));
      }
      if (url.endsWith(`/api/v1/roles/${ADMIN_ROLE_ID}/members`) && method === 'GET') {
        return jsonEnvelope(membersByRole.get(ADMIN_ROLE_ID));
      }
      if (url.endsWith(`/api/v1/roles/${CUSTOM_ROLE_ID}/members`) && method === 'PUT') {
        const body = JSON.parse(String(init?.body)) as { userIds: string[] };
        const existing = membersByRole.get(CUSTOM_ROLE_ID)!;
        const nextMembers = existing.assignableUsers
          .filter((u) => body.userIds.includes(u.userId))
          .map((u) => ({
            ...u,
            email: null,
            assignedAt: '2026-12-31T10:05:00.000Z',
          }));
        const updated: RoleMembersResponse = { ...existing, members: nextMembers };
        membersByRole.set(CUSTOM_ROLE_ID, updated);
        roles = roles.map((r) =>
          r.id === CUSTOM_ROLE_ID ? { ...r, memberCount: nextMembers.length } : r,
        );
        return jsonEnvelope(updated);
      }
      if (url.endsWith(`/api/v1/roles/${CUSTOM_ROLE_ID}`) && method === 'PATCH') {
        const body = JSON.parse(String(init?.body)) as { name?: string; description?: string };
        roles = roles.map((r) =>
          r.id === CUSTOM_ROLE_ID
            ? {
                ...r,
                ...(body.name !== undefined ? { name: body.name } : {}),
                ...(body.description !== undefined ? { description: body.description } : {}),
              }
            : r,
        );
        return jsonEnvelope(roles.find((r) => r.id === CUSTOM_ROLE_ID));
      }
      if (url.endsWith(`/api/v1/roles/${CUSTOM_ROLE_ID}`) && method === 'DELETE') {
        roles = roles.filter((r) => r.id !== CUSTOM_ROLE_ID);
        return jsonEnvelope({ deleted: true, id: CUSTOM_ROLE_ID });
      }
      return errorEnvelope(404, 'NOT_FOUND', 'Not found');
    });

    const user = userEvent.setup();
    render(
      <ThemeProvider defaultTheme="light">
        <App initialPath="/settings/roles" />
      </ThemeProvider>,
    );

    // Built-in admin role is selected by default: metadata locked & no delete button
    expect(await screen.findByRole('heading', { name: '角色与权限管理' })).toBeInTheDocument();
    expect(
      await screen.findByText('内置角色的元数据与功能权限集受系统保护，不可修改或删除；可在此调整角色成员。'),
    ).toBeInTheDocument();
    expect(screen.getByLabelText('角色名称')).toBeDisabled();
    expect(screen.queryByRole('button', { name: '删除角色' })).not.toBeInTheDocument();

    // Create custom role
    await user.click(screen.getByRole('button', { name: '新建自定义角色' }));
    await user.type(screen.getByLabelText('角色编码'), 'sql_analyst');
    await user.type(screen.getByLabelText('角色名称'), 'SQL 分析师');
    await user.click(screen.getByLabelText(/使用 SQL 工作台/));
    await user.click(screen.getByRole('button', { name: '新建' }));

    expect(await screen.findByText('自定义角色已创建')).toBeInTheDocument();
    expect(screen.getByLabelText('角色名称')).toHaveValue('SQL 分析师');

    // Assign Viewer Bob to custom role
    await user.click(await screen.findByLabelText(/Viewer Bob/));
    await user.click(screen.getByRole('button', { name: '保存成员分配' }));
    expect(await screen.findByText('角色成员已更新')).toBeInTheDocument();

    // Update role details
    const nameInput = screen.getByLabelText('角色名称');
    await user.clear(nameInput);
    await user.type(nameInput, '高级 SQL 分析师');
    await user.click(screen.getByRole('button', { name: '保存基础信息' }));
    expect(await screen.findByText('角色信息已更新')).toBeInTheDocument();

    // Delete custom role with confirmation
    await user.click(screen.getByRole('button', { name: '删除角色' }));
    await user.click(screen.getByRole('button', { name: '确认' }));
    expect(await screen.findByText('自定义角色已删除')).toBeInTheDocument();
  });
});
