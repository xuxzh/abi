import {
  BUILTIN_ROLE_PERMISSIONS,
  projectNavigationCapabilities,
  type AuthTokenResponse,
  type AuthUser,
  type ResourceGrantItem,
  type ResourceGrantSubjectsResponse,
} from '@abi/shared';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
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
      timestamp: '2026-12-31T12:00:00.000Z',
    }),
    { status, headers: { 'Content-Type': 'application/json' } },
  );
}

function errorEnvelope(status: number, errorCode: string, message: string, messageKey?: string) {
  return new Response(
    JSON.stringify({
      success: false,
      errorCode,
      ...(messageKey ? { messageKey } : {}),
      message,
      timestamp: '2026-12-31T12:00:00.000Z',
    }),
    { status, headers: { 'Content-Type': 'application/json' } },
  );
}

const ADMIN_ROLE_ID = 'a1b00000-0000-4000-8000-000000000001';
const CREATOR_ROLE_ID = 'a1b00000-0000-4000-8000-000000000002';
const VIEWER_ROLE_ID = 'a1b00000-0000-4000-8000-000000000003';
const ADMIN_USER_ID = '11111111-1111-4111-8111-111111111111';
const VIEWER_USER_ID = '22222222-2222-4222-8222-222222222222';
const GRANT_1_ID = '33333333-3333-4333-8333-333333333333';
const GRANT_2_ID = '44444444-4444-4444-8444-444444444444';

const ADMIN_USER: AuthUser = {
  id: ADMIN_USER_ID,
  username: 'admin',
  displayName: 'Platform Admin',
  email: 'admin@example.com',
  status: 'active',
  locale: 'zh-CN',
  roles: [{ id: ADMIN_ROLE_ID, code: 'admin', name: 'Admin', isBuiltin: true }],
  permissions: [...BUILTIN_ROLE_PERMISSIONS.admin],
};

const ADMIN_SESSION: AuthTokenResponse = {
  accessToken: 'admin-access-token',
  expiresIn: 900,
  sessionId: '55555555-5555-4555-8555-555555555555',
  user: ADMIN_USER,
};

const SUBJECTS: ResourceGrantSubjectsResponse = {
  roles: [
    { id: ADMIN_ROLE_ID, code: 'admin', name: 'Admin', isBuiltin: true },
    { id: CREATOR_ROLE_ID, code: 'creator', name: 'Creator', isBuiltin: true },
    { id: VIEWER_ROLE_ID, code: 'viewer', name: 'Viewer', isBuiltin: true },
  ],
  users: [
    { id: ADMIN_USER_ID, username: 'admin', displayName: 'Platform Admin', status: 'active' },
    { id: VIEWER_USER_ID, username: 'alice', displayName: 'Alice Viewer', status: 'active' },
  ],
};

function makeGrant(overrides: Partial<ResourceGrantItem> = {}): ResourceGrantItem {
  return {
    id: GRANT_1_ID,
    subjectType: 'role',
    subjectId: CREATOR_ROLE_ID,
    subjectLabel: 'Creator',
    subjectCode: 'creator',
    resourceKind: 'data_source',
    resourceId: 'ds_orders',
    action: 'use',
    status: 'active',
    createdBy: ADMIN_USER_ID,
    createdAt: '2026-12-31T10:00:00.000Z',
    revokedAt: null,
    revokedBy: null,
    revokeReason: null,
    ...overrides,
  };
}

describe('ResourceGrantsManagementPage (fetch boundary)', () => {
  beforeEach(async () => {
    vi.restoreAllMocks();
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
    useUiStore.getState().resetLocaleToDefault();
    await setAppLocale('zh-CN');
    configureHttpAuthHandlers({});
  });

  afterEach(() => {
    cleanup();
  });

  it('filters grants, switches valid actions dynamically by resourceKind, creates a grant, handles 409 conflict, and revokes with reason', async () => {
    const grants: ResourceGrantItem[] = [
      makeGrant(),
      makeGrant({
        id: GRANT_2_ID,
        subjectType: 'user',
        subjectId: VIEWER_USER_ID,
        subjectLabel: 'Alice Viewer',
        subjectCode: 'alice',
        resourceKind: 'page',
        resourceId: null,
        action: 'view',
        status: 'revoked',
        revokedAt: '2026-12-31T11:00:00.000Z',
        revokedBy: ADMIN_USER_ID,
        revokeReason: 'Expired access',
      }),
    ];

    const createdPayloads: Array<Record<string, unknown>> = [];
    const revokePayloads: Array<{ id: string; body: Record<string, unknown> }> = [];
    const listUrls: string[] = [];

    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const parsed = new URL(url, 'http://localhost');
      const method = (init?.method ?? 'GET').toUpperCase();

      if (parsed.pathname === '/api/v1/setup/status' && method === 'GET') {
        return jsonEnvelope({ initialized: true });
      }
      if (parsed.pathname === '/api/v1/auth/refresh' && method === 'POST') {
        return jsonEnvelope(ADMIN_SESSION);
      }
      if (parsed.pathname === '/api/v1/nav/capabilities' && method === 'GET') {
        return jsonEnvelope(projectNavigationCapabilities(BUILTIN_ROLE_PERMISSIONS.admin));
      }
      if (parsed.pathname === '/api/v1/resource-grants/subjects' && method === 'GET') {
        return jsonEnvelope(SUBJECTS);
      }
      if (parsed.pathname === '/api/v1/resource-grants' && method === 'GET') {
        listUrls.push(parsed.search);
        const subjectType = parsed.searchParams.get('subjectType');
        const resourceKind = parsed.searchParams.get('resourceKind');
        const status = parsed.searchParams.get('status') ?? 'active';

        const filtered = grants.filter((item) => {
          if (subjectType && item.subjectType !== subjectType) return false;
          if (resourceKind && item.resourceKind !== resourceKind) return false;
          if (status !== 'all' && item.status !== status) return false;
          return true;
        });

        return jsonEnvelope({
          items: filtered,
          total: filtered.length,
          page: 1,
          pageSize: 50,
        });
      }
      if (parsed.pathname === '/api/v1/resource-grants' && method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        createdPayloads.push(body);

        const exists = grants.some(
          (g) =>
            g.status === 'active' &&
            g.subjectType === body.subjectType &&
            g.subjectId === body.subjectId &&
            g.resourceKind === body.resourceKind &&
            g.resourceId === (body.resourceId ?? null) &&
            g.action === body.action,
        );
        if (exists) {
          return errorEnvelope(
            409,
            'CONFLICT',
            '已存在相同的有效资源授权',
            'authz.resourceGrantExists',
          );
        }

        const newGrant = makeGrant({
          id: '66666666-6666-4666-8666-666666666666',
          subjectType: body.subjectType as 'role' | 'user',
          subjectId: String(body.subjectId),
          subjectLabel: body.subjectType === 'user' ? 'Alice Viewer' : 'Creator',
          subjectCode: body.subjectType === 'user' ? 'alice' : 'creator',
          resourceKind: body.resourceKind as 'data_source' | 'page',
          resourceId: (body.resourceId as string | null) ?? null,
          action: body.action as ResourceGrantItem['action'],
          status: 'active',
        });
        grants.unshift(newGrant);
        return jsonEnvelope(newGrant, 201);
      }
      if (parsed.pathname.match(/^\/api\/v1\/resource-grants\/[^/]+\/revoke$/) && method === 'POST') {
        const id = parsed.pathname.split('/')[4]!;
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        revokePayloads.push({ id, body });
        const target = grants.find((g) => g.id === id);
        if (!target) {
          return errorEnvelope(404, 'NOT_FOUND', '资源授权记录不存在');
        }
        target.status = 'revoked';
        target.revokedAt = '2026-12-31T12:30:00.000Z';
        target.revokedBy = ADMIN_USER_ID;
        target.revokeReason = typeof body.reason === 'string' && body.reason ? body.reason : null;
        return jsonEnvelope(target);
      }

      return jsonEnvelope({});
    });

    const user = userEvent.setup();
    render(
      <ThemeProvider defaultTheme="light">
        <App initialPath="/settings/resource-grants" />
      </ThemeProvider>,
    );

    // Wait for initial active list
    await waitFor(() => {
      expect(screen.getByText('ds_orders')).toBeInTheDocument();
    });
    expect(screen.queryByText('Expired access')).not.toBeInTheDocument();

    // Switch resource kind to 'page' -> action dropdown should update to view/edit/publish/delete
    const kindSelect = screen.getByLabelText('资源类型', { selector: '#grant-create-kind' });
    await user.selectOptions(kindSelect, 'page');
    const actionSelect = screen.getByLabelText('允许动作', { selector: '#grant-create-action' });
    const actionValues = Array.from((actionSelect as HTMLSelectElement).options).map(
      (opt) => opt.value,
    );
    expect(actionValues).toEqual(['view', 'edit', 'publish', 'delete']);

    // Switch subject type to 'user', select Alice, specific resourceId, action 'publish'
    const subjectTypeSelect = screen.getByLabelText('主体类型', {
      selector: '#grant-create-subject-type',
    });
    await user.selectOptions(subjectTypeSelect, 'user');
    const subjectSelect = screen.getByLabelText('授权主体', {
      selector: '#grant-create-subject-id',
    });
    await user.selectOptions(subjectSelect, VIEWER_USER_ID);
    await user.selectOptions(actionSelect, 'publish');

    const allToggle = screen.getByLabelText('授权该类型全部资源');
    await user.click(allToggle);
    const resourceIdInput = screen.getByLabelText('资源标识');
    await user.type(resourceIdInput, 'page_exec_q4');

    await user.click(screen.getByRole('button', { name: '创建授权' }));
    await waitFor(() => {
      expect(screen.getByText('page_exec_q4')).toBeInTheDocument();
    });
    expect(createdPayloads[0]).toEqual({
      subjectType: 'user',
      subjectId: VIEWER_USER_ID,
      resourceKind: 'page',
      resourceId: 'page_exec_q4',
      action: 'publish',
    });

    // Submitting identical active grant surfaces 409 conflict error
    await user.click(screen.getByRole('button', { name: '创建授权' }));
    await waitFor(() => {
      expect(screen.getByText('已存在相同的有效资源授权')).toBeInTheDocument();
    });

    // Revoke the first grant with a reason
    const revokeButtons = screen.getAllByRole('button', { name: '撤销' });
    await user.click(revokeButtons[0]!);
    const reasonInput = screen.getByPlaceholderText('填写撤销原因（可选）');
    await user.type(reasonInput, 'Role rotation');
    await user.click(screen.getByRole('button', { name: '确认撤销' }));

    await waitFor(() => {
      expect(revokePayloads).toHaveLength(1);
    });
    expect(revokePayloads[0]!.body).toEqual({ reason: 'Role rotation' });

    // Switch status filter to 'revoked' -> shows revoked items & reasons
    const statusFilter = screen.getByLabelText('状态筛选');
    await user.selectOptions(statusFilter, 'revoked');
    await waitFor(() => {
      expect(screen.getByText('Expired access')).toBeInTheDocument();
      expect(screen.getByText('Role rotation')).toBeInTheDocument();
    });

    expect(listUrls.some((s) => s.includes('status=revoked'))).toBe(true);
    expect(fetchMock).toHaveBeenCalled();
  });
});
