import {
  BUILTIN_ROLE_PERMISSIONS,
  projectNavigationCapabilities,
  type AuthTokenResponse,
  type AuthUser,
  type DataSourceSummary,
  type DemoSourceProvisionResponse,
  type DemoSourceRemoveResponse,
  type DialectCapabilities,
  type FunctionPermission,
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
      timestamp: '2026-12-31T14:00:00.000Z',
    }),
    { status, headers: { 'Content-Type': 'application/json' } },
  );
}

const ADMIN_ROLE_ID = 'a1b00000-0000-4000-8000-000000000001';
const ADMIN_USER_ID = '11111111-1111-4111-8111-111111111111';
const ANALYST_USER_ID = '22222222-2222-4222-8222-222222222222';
const REAL_DS_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const DEMO_DS_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

const DIALECTS: DialectCapabilities[] = [
  {
    dialect: 'postgresql',
    available: true,
    driverPackage: 'pg',
    supportedVersions: ['18'],
    defaultPort: 5432,
    defaultSchema: 'public',
    supports: {
      connect: true,
      schemaIntrospection: true,
      controlledQuery: true,
      namedParameters: true,
      transactionReadOnly: true,
      serverSideCancel: true,
      exactDecimals: true,
    },
  },
];

function makeUser(permissions: readonly FunctionPermission[], id = ADMIN_USER_ID): AuthUser {
  return {
    id,
    username: 'demo_tester',
    displayName: 'Demo Tester',
    email: 'tester@example.com',
    status: 'active',
    locale: 'zh-CN',
    roles: [{ id: ADMIN_ROLE_ID, code: 'admin', name: '管理员', isBuiltin: true }],
    permissions: [...permissions],
  };
}

function makeRealDs(): DataSourceSummary {
  return {
    id: REAL_DS_ID,
    name: 'Real Sales PG',
    dialect: 'postgresql',
    status: 'active',
    isDemo: false,
    egressPolicy: 'controlled_aggregate',
    allowExport: true,
    connectionConfig: {
      host: '10.0.0.10',
      port: 5432,
      database: 'sales',
      defaultSchema: 'public',
      username: 'sales_ro',
      tlsEnabled: false,
      tlsAllowSelfSigned: false,
      connectTimeoutMs: 10000,
      poolMax: 5,
    },
    hasPassword: true,
    readOnlyVerified: true,
    connectionVerificationStatus: 'verified',
    lastTestedAt: '2026-12-31T13:00:00.000Z',
    lastTestServerVersion: '18.0',
    lastTestErrorCode: null,
    lastSyncedAt: null,
    configVersion: 1,
    dialectAvailable: true,
    dialectUnavailableReasonCode: null,
    canManage: true,
    canUse: false,
    createdAt: '2026-12-31T12:00:00.000Z',
    updatedAt: '2026-12-31T13:00:00.000Z',
  };
}

function makeDemoDs(configVersion = 1): DataSourceSummary {
  return {
    id: DEMO_DS_ID,
    name: 'ABI Demo Source',
    dialect: 'postgresql',
    status: 'active',
    isDemo: true,
    egressPolicy: 'controlled_aggregate',
    allowExport: true,
    connectionConfig: {
      host: 'postgres',
      port: 5432,
      database: 'abi_demo',
      defaultSchema: 'public',
      username: 'abi_demo_ro',
      tlsEnabled: false,
      tlsAllowSelfSigned: false,
      connectTimeoutMs: 10000,
      poolMax: 5,
    },
    hasPassword: true,
    readOnlyVerified: true,
    connectionVerificationStatus: 'verified',
    lastTestedAt: '2026-12-31T14:00:00.000Z',
    lastTestServerVersion: '18.0',
    lastTestErrorCode: null,
    lastSyncedAt: '2026-12-31T14:00:00.000Z',
    configVersion,
    dialectAvailable: true,
    dialectUnavailableReasonCode: null,
    canManage: true,
    canUse: false,
    createdAt: '2026-12-31T14:00:00.000Z',
    updatedAt: '2026-12-31T14:00:00.000Z',
  };
}

function primeSession(user: AuthUser) {
  const tokenResp: AuthTokenResponse = {
    accessToken: 'test-access-token',
    expiresIn: 900,
    sessionId: 'sess-1',
    user,
  };
  useAuthStore.getState().applyAuthSession(tokenResp);
  useAuthStore.getState().setCapabilities(projectNavigationCapabilities(user.permissions));
}

describe('Demo Source controls in /data-sources', () => {
  beforeEach(async () => {
    configureHttpAuthHandlers({});
    useUiStore.setState({ locale: 'zh-CN' });
    await setAppLocale('zh-CN');
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    useAuthStore.setState({
      status: 'booting',
      accessToken: null,
      user: null,
      sessionId: null,
      capabilities: null,
      capabilitiesLoaded: false,
      forbiddenNotice: null,
    });
  });

  it('supports enable -> rebuild confirmation -> remove confirmation state transitions via fetch boundary', async () => {
    const user = userEvent.setup();
    const admin = makeUser(BUILTIN_ROLE_PERMISSIONS.admin);
    primeSession(admin);

    let items: DataSourceSummary[] = [makeRealDs()];
    let provisionCalls = 0;
    let removeCalls = 0;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? 'GET').toUpperCase();

      if (url.endsWith('/api/v1/system/public-info')) {
        return jsonEnvelope({ instanceName: 'ABI', defaultLocale: 'zh-CN', setupCompleted: true });
      }
      if (url.endsWith('/api/v1/auth/me/capabilities')) {
        return jsonEnvelope(projectNavigationCapabilities(admin.permissions));
      }
      if (url.endsWith('/api/v1/data-sources/dialects')) {
        return jsonEnvelope({ dialects: DIALECTS });
      }
      if (url.includes('/api/v1/data-sources?') || url.endsWith('/api/v1/data-sources')) {
        const parsed = new URL(url, 'http://localhost');
        const isDemoParam = parsed.searchParams.get('isDemo');
        const searchParam = parsed.searchParams.get('search')?.toLowerCase() ?? '';
        let filtered = items;
        if (isDemoParam === 'true') {
          filtered = filtered.filter((item) => item.isDemo);
        } else if (isDemoParam === 'false') {
          filtered = filtered.filter((item) => !item.isDemo);
        }
        if (searchParam) {
          filtered = filtered.filter((item) => item.name.toLowerCase().includes(searchParam));
        }
        return jsonEnvelope({ items: filtered, total: filtered.length, page: 1, pageSize: 50 });
      }
      if (method === 'POST' && url.endsWith('/api/v1/data-sources/demo/provision')) {
        provisionCalls += 1;
        const created = provisionCalls === 1;
        const demoDs = makeDemoDs(provisionCalls);
        items = [makeRealDs(), demoDs];
        const body: DemoSourceProvisionResponse = {
          dataSource: demoDs,
          created,
          rebuilt: !created,
          tableCount: 4,
          approvedColumnCount: 27,
          excludedSensitiveColumnCount: 3,
        };
        return jsonEnvelope(body);
      }
      if (method === 'DELETE' && url.endsWith('/api/v1/data-sources/demo')) {
        removeCalls += 1;
        items = [makeRealDs()];
        const body: DemoSourceRemoveResponse = {
          removed: true,
          dataSourceId: DEMO_DS_ID,
          revokedGrantCount: 2,
          tablesDropped: 4,
        };
        return jsonEnvelope(body);
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    });

    render(
      <ThemeProvider>
        <App initialPath="/data-sources" />
      </ThemeProvider>,
    );

    // 1. Initially only enable button is visible
    const enableBtn = await screen.findByRole('button', { name: '启用演示数据源' });
    expect(screen.queryByRole('button', { name: '重建演示数据' })).not.toBeInTheDocument();

    await user.click(enableBtn);
    await waitFor(() => expect(provisionCalls).toBe(1));
    expect(await screen.findByText(/演示数据源已启用/)).toBeInTheDocument();
    expect(screen.getByText(/已排除 3 个敏感列/)).toBeInTheDocument();

    // 2. Rebuild requires explicit confirmation noting unrelated state is unaffected
    const rebuildBtn = await screen.findByRole('button', { name: '重建演示数据' });
    await user.click(rebuildBtn);
    expect(
      await screen.findByText(/不影响既有账号、角色、其他资源授权及真实数据源/),
    ).toBeInTheDocument();

    // Cancel does not send request
    await user.click(screen.getByRole('button', { name: '取消' }));
    expect(provisionCalls).toBe(1);

    // Confirm sends rebuild
    await user.click(screen.getByRole('button', { name: '重建演示数据' }));
    await user.click(await screen.findByRole('button', { name: '确认重建' }));
    await waitFor(() => expect(provisionCalls).toBe(2));
    expect(await screen.findByText(/演示数据已重建/)).toBeInTheDocument();

    // 3. Remove requires confirmation and removes demo source
    await user.click(screen.getByRole('button', { name: '移除演示数据源' }));
    expect(
      await screen.findByText(/不影响既有账号、角色、其他资源授权及真实数据源/),
    ).toBeInTheDocument();
    await user.click(await screen.findByRole('button', { name: '确认移除' }));
    await waitFor(() => expect(removeCalls).toBe(1));
    expect(await screen.findByText(/演示数据源已移除/)).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: '启用演示数据源' })).toBeInTheDocument();
  });

  it('hides Demo Source controls when user lacks data_source.manage permission', async () => {
    const analyst = makeUser(['data_source.use'], ANALYST_USER_ID);
    primeSession(analyst);

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/api/v1/system/public-info')) {
        return jsonEnvelope({ instanceName: 'ABI', defaultLocale: 'zh-CN', setupCompleted: true });
      }
      if (url.endsWith('/api/v1/auth/me/capabilities')) {
        return jsonEnvelope(projectNavigationCapabilities(analyst.permissions));
      }
      if (url.endsWith('/api/v1/data-sources/dialects')) {
        return jsonEnvelope({ dialects: DIALECTS });
      }
      if (url.includes('/api/v1/data-sources?') || url.endsWith('/api/v1/data-sources')) {
        return jsonEnvelope({ items: [], total: 0, page: 1, pageSize: 50 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    render(
      <ThemeProvider>
        <App initialPath="/data-sources" />
      </ThemeProvider>,
    );

    await screen.findByRole('heading', { name: '业务数据源' });
    expect(screen.queryByRole('button', { name: '启用演示数据源' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '重建演示数据' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '移除演示数据源' })).not.toBeInTheDocument();
  });

  it('keeps rebuild/remove controls visible when search filter hides the Demo Source', async () => {
    const user = userEvent.setup();
    const admin = makeUser(BUILTIN_ROLE_PERMISSIONS.admin);
    primeSession(admin);

    const items: DataSourceSummary[] = [makeRealDs(), makeDemoDs(1)];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('/api/v1/system/public-info')) {
        return jsonEnvelope({ instanceName: 'ABI', defaultLocale: 'zh-CN', setupCompleted: true });
      }
      if (url.endsWith('/api/v1/auth/me/capabilities')) {
        return jsonEnvelope(projectNavigationCapabilities(admin.permissions));
      }
      if (url.endsWith('/api/v1/data-sources/dialects')) {
        return jsonEnvelope({ dialects: DIALECTS });
      }
      if (url.includes('/api/v1/data-sources?') || url.endsWith('/api/v1/data-sources')) {
        const parsed = new URL(url, 'http://localhost');
        const isDemoParam = parsed.searchParams.get('isDemo');
        const searchParam = parsed.searchParams.get('search')?.toLowerCase() ?? '';
        let filtered = items;
        if (isDemoParam === 'true') {
          filtered = filtered.filter((item) => item.isDemo);
        }
        if (searchParam) {
          filtered = filtered.filter((item) => item.name.toLowerCase().includes(searchParam));
        }
        return jsonEnvelope({ items: filtered, total: filtered.length, page: 1, pageSize: 50 });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });

    render(
      <ThemeProvider>
        <App initialPath="/data-sources" />
      </ThemeProvider>,
    );

    expect(await screen.findByRole('button', { name: '重建演示数据' })).toBeInTheDocument();
    const searchInput = screen.getByPlaceholderText(/搜索/);
    await user.type(searchInput, 'Real Sales');

    await waitFor(() => {
      expect(screen.queryByText('ABI Demo Source')).not.toBeInTheDocument();
    });
    expect(screen.getByRole('button', { name: '重建演示数据' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '移除演示数据源' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '启用演示数据源' })).not.toBeInTheDocument();
  });
});
