import {
  BUILTIN_ROLE_PERMISSIONS,
  projectNavigationCapabilities,
  type AccessAuditListResponse,
  type AuthTokenResponse,
  type AuthUser,
  type OperationAuditListResponse,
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

const ADMIN_USER: AuthUser = {
  id: '11111111-1111-4111-8111-111111111111',
  username: 'admin',
  displayName: 'Platform Admin',
  email: 'admin@example.com',
  status: 'active',
  locale: 'zh-CN',
  roles: [{ id: 'a1b00000-0000-4000-8000-000000000001', code: 'admin', name: 'Admin', isBuiltin: true }],
  permissions: [...BUILTIN_ROLE_PERMISSIONS.admin],
};

function makeAuthResponse(user: AuthUser): AuthTokenResponse {
  return {
    accessToken: `token-${user.username}`,
    expiresIn: 900,
    sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    user,
  };
}

const OP_RESPONSE: OperationAuditListResponse = {
  items: [
    {
      id: '22222222-2222-4222-8222-222222222222',
      occurredAt: '2026-12-31T10:00:00.000Z',
      traceId: 'trace-op-1',
      actorUserId: ADMIN_USER.id,
      actorUsername: 'admin',
      action: 'system.settings.update',
      resourceKind: 'system_setting',
      resourceId: 'instance.name',
      outcome: 'allowed',
      httpMethod: 'PUT',
      httpPath: '/api/v1/system/settings',
      ipAddress: '127.0.0.1',
      userAgent: 'Vitest',
      detail: { before: 'ABI', after: 'Ruihui ABI', token: '[REDACTED]' },
    },
  ],
  total: 1,
  page: 1,
  pageSize: 20,
};

const ACCESS_RESPONSE: AccessAuditListResponse = {
  items: [
    {
      id: '33333333-3333-4333-8333-333333333333',
      occurredAt: '2026-12-31T10:05:00.000Z',
      traceId: 'trace-acc-1',
      eventType: 'auth.login',
      userId: null,
      usernameAttempted: 'ghost',
      sessionId: null,
      outcome: 'denied',
      reasonCode: 'INVALID_CREDENTIALS',
      ipAddress: '127.0.0.1',
      userAgent: 'Vitest',
    },
  ],
  total: 1,
  page: 1,
  pageSize: 20,
};

function renderAuditApp() {
  return render(
    <ThemeProvider defaultTheme="light">
      <App initialPath="/settings/audit" />
    </ThemeProvider>,
  );
}

describe('AuditLogsPage (fetch boundary)', () => {
  beforeEach(async () => {
    window.localStorage.clear();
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
    useUiStore.setState({ locale: 'zh-CN', sidebarCollapsed: false });
    await setAppLocale('zh-CN');
    configureHttpAuthHandlers({});
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('searches operation audit, expands redacted detail, switches to access audit, and purges expired logs', async () => {
    const user = userEvent.setup();
    const requestedUrls: string[] = [];
    vi.spyOn(window, 'confirm').mockReturnValue(true);

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? 'GET';
      requestedUrls.push(`${method} ${url}`);

      if (url.endsWith('/api/v1/setup/status')) return jsonEnvelope({ initialized: true });
      if (url.endsWith('/api/v1/system/public')) {
        return jsonEnvelope({
          instanceName: 'ABI',
          defaultLocale: 'zh-CN',
          passwordPolicy: { minLength: 8, requireCharClasses: 0, forbiddenUsername: true },
        });
      }
      if (url.endsWith('/api/v1/auth/refresh')) return jsonEnvelope(makeAuthResponse(ADMIN_USER));
      if (url.endsWith('/api/v1/nav/capabilities')) {
        return jsonEnvelope(projectNavigationCapabilities(ADMIN_USER.permissions));
      }
      if (url.startsWith('/api/v1/audit/operations')) return jsonEnvelope(OP_RESPONSE);
      if (url.startsWith('/api/v1/audit/access')) return jsonEnvelope(ACCESS_RESPONSE);
      if (url.endsWith('/api/v1/audit/retention/purge') && method === 'POST') {
        return jsonEnvelope({
          retentionDays: 90,
          cutoff: '2026-10-02T10:00:00.000Z',
          deletedOperations: 3,
          deletedAccess: 5,
        });
      }
      return errorEnvelope(404, 'NOT_FOUND', 'Not found');
    });

    renderAuditApp();

    // Operation audit row loads and detail expands with redacted JSON
    expect(await screen.findByText('system.settings.update')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '查看详情' }));
    expect(await screen.findByText('脱敏详情')).toBeInTheDocument();
    expect(screen.getByText(/\[REDACTED\]/)).toBeInTheDocument();

    // Filter by actor and traceId
    await user.type(screen.getByLabelText('操作者 / 用户 ID'), 'admin');
    await user.type(screen.getByLabelText('Trace ID'), 'trace-op-1');
    await user.click(screen.getByRole('button', { name: '查询' }));

    await waitFor(() => {
      expect(
        requestedUrls.some(
          (entry) =>
            entry.includes('/api/v1/audit/operations?') &&
            entry.includes('actor=admin') &&
            entry.includes('traceId=trace-op-1'),
        ),
      ).toBe(true);
    });

    // Switch to Access Audit tab
    await user.click(screen.getByRole('button', { name: '访问审计' }));
    expect(await screen.findByText('auth.login')).toBeInTheDocument();
    expect(screen.getByText('INVALID_CREDENTIALS')).toBeInTheDocument();
    expect(screen.getByText('ghost')).toBeInTheDocument();

    // Trigger manual purge
    await user.click(screen.getByRole('button', { name: '清理过期日志' }));
    expect(
      await screen.findByText('已按保留 90 天完成清理：删除操作审计 3 条、访问审计 5 条。'),
    ).toBeInTheDocument();
  });

  it('refetches from the server when submitting Search with unchanged filters', async () => {
    const user = userEvent.setup();
    let opCalls = 0;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

      if (url.endsWith('/api/v1/setup/status')) return jsonEnvelope({ initialized: true });
      if (url.endsWith('/api/v1/system/public')) {
        return jsonEnvelope({
          instanceName: 'ABI',
          defaultLocale: 'zh-CN',
          passwordPolicy: { minLength: 8, requireCharClasses: 0, forbiddenUsername: true },
        });
      }
      if (url.endsWith('/api/v1/auth/refresh')) return jsonEnvelope(makeAuthResponse(ADMIN_USER));
      if (url.endsWith('/api/v1/nav/capabilities')) {
        return jsonEnvelope(projectNavigationCapabilities(ADMIN_USER.permissions));
      }
      if (url.startsWith('/api/v1/audit/operations')) {
        opCalls += 1;
        return jsonEnvelope(OP_RESPONSE);
      }
      return errorEnvelope(404, 'NOT_FOUND', 'Not found');
    });

    renderAuditApp();
    expect(await screen.findByText('system.settings.update')).toBeInTheDocument();
    const initialCalls = opCalls;

    await user.click(screen.getByRole('button', { name: '查询' }));
    await waitFor(() => {
      expect(opCalls).toBe(initialCalls + 1);
    });
  });
});
