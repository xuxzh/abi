import {
  BUILTIN_ROLE_PERMISSIONS,
  projectNavigationCapabilities,
  type AuthTokenResponse,
  type AuthUser,
  type DataSourceSummary,
  type DialectCapabilities,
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
const VIEWER_ROLE_ID = 'a1b00000-0000-4000-8000-000000000003';
const ADMIN_USER_ID = '11111111-1111-4111-8111-111111111111';
const MANAGER_USER_ID = '22222222-2222-4222-8222-222222222222';
const ANALYST_USER_ID = '33333333-3333-4333-8333-333333333333';
const DS_1_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const DS_2_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const GRANT_1_ID = '44444444-4444-4444-8444-444444444444';

const DIALECTS: DialectCapabilities[] = [
  {
    dialect: 'postgresql',
    available: true,
    driverPackage: 'pg',
    supportedVersions: ['14', '18'],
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
  {
    dialect: 'mysql',
    available: true,
    driverPackage: 'mysql2/promise',
    supportedVersions: ['8'],
    defaultPort: 3306,
    defaultSchema: null,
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
  {
    dialect: 'mssql',
    available: true,
    driverPackage: 'mssql',
    supportedVersions: ['2022'],
    defaultPort: 1433,
    defaultSchema: 'dbo',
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
  {
    dialect: 'dmdb',
    available: false,
    reasonCode: 'DRIVER_NOT_INSTALLED',
    reasonMessageKey: 'dialect.reason.DRIVER_NOT_INSTALLED',
    driverPackage: 'dmdb',
    supportedVersions: ['8'],
    defaultPort: 5236,
    defaultSchema: null,
    supports: {
      connect: true,
      schemaIntrospection: true,
      controlledQuery: true,
      namedParameters: true,
      transactionReadOnly: true,
      serverSideCancel: false,
      exactDecimals: true,
    },
  },
];

function makeDataSource(overrides: Partial<DataSourceSummary> = {}): DataSourceSummary {
  return {
    id: DS_1_ID,
    name: 'Orders PG',
    dialect: 'postgresql',
    status: 'active',
    isDemo: false,
    egressPolicy: 'controlled_aggregate',
    allowExport: true,
    connectionConfig: {
      host: 'orders.internal',
      port: 5432,
      database: 'orders_db',
      defaultSchema: 'public',
      username: 'orders_ro',
      tlsEnabled: true,
      tlsAllowSelfSigned: false,
      connectTimeoutMs: 10000,
      poolMax: 5,
    },
    hasPassword: true,
    readOnlyVerified: false,
    connectionVerificationStatus: 'unverified',
    lastTestedAt: null,
    lastTestServerVersion: null,
    lastTestErrorCode: null,
    lastSyncedAt: null,
    configVersion: 1,
    canManage: true,
    canUse: false,
    dialectAvailable: true,
    dialectUnavailableReasonCode: null,
    createdAt: '2026-12-31T10:00:00.000Z',
    updatedAt: '2026-12-31T10:00:00.000Z',
    ...overrides,
  };
}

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

const MANAGER_ONLY_USER: AuthUser = {
  id: MANAGER_USER_ID,
  username: 'ds_mgr',
  displayName: 'DS Manager',
  email: null,
  status: 'active',
  locale: 'zh-CN',
  roles: [],
  permissions: ['data_source.manage'],
};

const SUBJECTS: ResourceGrantSubjectsResponse = {
  roles: [
    { id: ADMIN_ROLE_ID, code: 'admin', name: 'Admin', isBuiltin: true },
    { id: VIEWER_ROLE_ID, code: 'viewer', name: 'Viewer', isBuiltin: true },
  ],
  users: [
    { id: ADMIN_USER_ID, username: 'admin', displayName: 'Platform Admin', status: 'active' },
    { id: ANALYST_USER_ID, username: 'analyst', displayName: 'Alice Analyst', status: 'active' },
  ],
};

function makeSession(user: AuthUser): AuthTokenResponse {
  return {
    accessToken: `token-${user.username}`,
    expiresIn: 900,
    sessionId: '55555555-5555-4555-8555-555555555555',
    user,
  };
}

describe('DataSourcesPage (fetch boundary)', () => {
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

  it('shows all four dialects (DM8 disabled with reason), tests draft connection, creates a source with write-only password, edits keeping password, disables/enables, and deletes', async () => {
    const sources: DataSourceSummary[] = [makeDataSource()];
    const createPayloads: Array<Record<string, unknown>> = [];
    const patchPayloads: Array<{ id: string; body: Record<string, unknown> }> = [];
    const testPayloads: Array<Record<string, unknown>> = [];
    const deletedIds: string[] = [];

    let testMode: 'ok' | 'rate_limited' | 'driver_unavailable' = 'ok';

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const parsed = new URL(url, 'http://localhost');
      const method = (init?.method ?? 'GET').toUpperCase();

      if (parsed.pathname === '/api/v1/setup/status' && method === 'GET') {
        return jsonEnvelope({ initialized: true });
      }
      if (parsed.pathname === '/api/v1/auth/refresh' && method === 'POST') {
        return jsonEnvelope(makeSession(ADMIN_USER));
      }
      if (parsed.pathname === '/api/v1/nav/capabilities' && method === 'GET') {
        return jsonEnvelope(projectNavigationCapabilities(BUILTIN_ROLE_PERMISSIONS.admin));
      }
      if (parsed.pathname === '/api/v1/data-sources/dialects' && method === 'GET') {
        return jsonEnvelope({ dialects: DIALECTS });
      }
      if (parsed.pathname === '/api/v1/data-sources' && method === 'GET') {
        return jsonEnvelope({
          items: [...sources],
          total: sources.length,
          page: 1,
          pageSize: 50,
        });
      }
      if (parsed.pathname === '/api/v1/data-sources/test-connection' && method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        testPayloads.push(body);
        if (testMode === 'rate_limited') {
          return errorEnvelope(429, 'RATE_LIMITED', '测试连接过于频繁，请稍后重试', 'dataSource.rateLimited');
        }
        if (testMode === 'driver_unavailable') {
          return errorEnvelope(
            503,
            'SERVICE_UNAVAILABLE',
            '目标数据库方言驱动不可用',
            'dataSource.driverUnavailable',
          );
        }
        return jsonEnvelope({
          ok: true,
          dialect: body.dialect,
          durationMs: 42,
          serverVersion: 'PostgreSQL 18.1',
          errorCode: null,
          errorMessage: null,
        });
      }
      if (parsed.pathname === '/api/v1/data-sources' && method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        createPayloads.push(body);
        const cfg = body.connectionConfig as DataSourceSummary['connectionConfig'];
        const created = makeDataSource({
          id: DS_2_ID,
          name: String(body.name),
          dialect: body.dialect as DataSourceSummary['dialect'],
          connectionConfig: {
            ...cfg,
            defaultSchema: cfg.defaultSchema ?? null,
          },
          hasPassword: Boolean(body.password),
        });
        sources.unshift(created);
        return jsonEnvelope(created, 201);
      }
      if (parsed.pathname.match(/^\/api\/v1\/data-sources\/[^/]+$/) && method === 'PATCH') {
        const id = parsed.pathname.split('/')[4]!;
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        patchPayloads.push({ id, body });
        const target = sources.find((s) => s.id === id);
        if (!target) return errorEnvelope(404, 'NOT_FOUND', '数据源不存在');
        const updated: DataSourceSummary = {
          ...target,
          ...(typeof body.name === 'string' ? { name: body.name } : {}),
          ...(body.connectionConfig
            ? {
                connectionConfig: {
                  ...(body.connectionConfig as DataSourceSummary['connectionConfig']),
                  defaultSchema:
                    (body.connectionConfig as DataSourceSummary['connectionConfig']).defaultSchema ??
                    null,
                },
              }
            : {}),
          configVersion: target.configVersion + 1,
        };
        const idx = sources.findIndex((s) => s.id === id);
        sources[idx] = updated;
        return jsonEnvelope(updated);
      }
      if (parsed.pathname.match(/^\/api\/v1\/data-sources\/[^/]+\/disable$/) && method === 'POST') {
        const id = parsed.pathname.split('/')[4]!;
        const idx = sources.findIndex((s) => s.id === id);
        sources[idx] = { ...sources[idx]!, status: 'disabled' };
        return jsonEnvelope(sources[idx]!);
      }
      if (parsed.pathname.match(/^\/api\/v1\/data-sources\/[^/]+\/enable$/) && method === 'POST') {
        const id = parsed.pathname.split('/')[4]!;
        const idx = sources.findIndex((s) => s.id === id);
        sources[idx] = { ...sources[idx]!, status: 'active' };
        return jsonEnvelope(sources[idx]!);
      }
      if (parsed.pathname.match(/^\/api\/v1\/data-sources\/[^/]+$/) && method === 'DELETE') {
        const id = parsed.pathname.split('/')[4]!;
        deletedIds.push(id);
        const idx = sources.findIndex((s) => s.id === id);
        if (idx >= 0) sources.splice(idx, 1);
        return jsonEnvelope({ id, deleted: true, revokedGrantCount: 1 });
      }
      if (parsed.pathname === '/api/v1/resource-grants/subjects' && method === 'GET') {
        return jsonEnvelope(SUBJECTS);
      }
      if (parsed.pathname === '/api/v1/resource-grants' && method === 'GET') {
        return jsonEnvelope({ items: [], total: 0, page: 1, pageSize: 50 });
      }
      return jsonEnvelope({});
    });

    const user = userEvent.setup();
    render(
      <ThemeProvider defaultTheme="light">
        <App initialPath="/data-sources" />
      </ThemeProvider>,
    );

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Orders PG' })).toBeInTheDocument();
    });

    // Click New Data Source -> verify all 4 dialects & DM8 disabled with reason
    await user.click(screen.getByRole('button', { name: '新建数据源' }));
    const dialectSelect = screen.getByLabelText('数据库方言') as HTMLSelectElement;
    const options = Array.from(dialectSelect.options);
    expect(options.map((o) => o.value)).toEqual(['postgresql', 'mysql', 'mssql', 'dmdb']);
    const dmdbOption = options.find((o) => o.value === 'dmdb')!;
    expect(dmdbOption.disabled).toBe(true);
    expect(dmdbOption.textContent).toContain('未安装对应的数据库驱动');

    // Fill structured create form
    await user.type(screen.getByLabelText('数据源名称'), 'Analytics PG');
    await user.type(screen.getByLabelText('主机地址'), 'analytics.internal');
    await user.type(screen.getByLabelText('数据库名'), 'analytics_db');
    await user.type(screen.getByLabelText('用户名'), 'analytics_ro');
    const passwordInput = screen.getByLabelText('密码（仅写入）') as HTMLInputElement;
    expect(passwordInput.type).toBe('password');
    await user.type(passwordInput, 'DraftSecret#1');

    // Enable TLS and self-signed -> risk warning shown
    await user.click(screen.getByLabelText('启用 TLS 加密'));
    await user.click(screen.getByLabelText('允许自签证书'));
    expect(screen.getByText(/允许自签证书.*审计/)).toBeInTheDocument();

    // Test draft connection -> feedback shows version & latency
    await user.click(screen.getByRole('button', { name: '测试连接' }));
    await waitFor(() => {
      expect(screen.getByText(/PostgreSQL 18\.1/)).toBeInTheDocument();
      expect(screen.getByText(/42\s*ms/)).toBeInTheDocument();
    });
    expect(testPayloads[0]!.dataSourceId).toBeUndefined();
    expect(testPayloads[0]!.password).toBe('DraftSecret#1');

    // Save new data source
    await user.click(screen.getByRole('button', { name: '保存数据源' }));
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Analytics PG' })).toBeInTheDocument();
    });
    expect(screen.getByText(/数据源已创建/)).toBeInTheDocument();
    expect(createPayloads[0]).toMatchObject({
      name: 'Analytics PG',
      dialect: 'postgresql',
      password: 'DraftSecret#1',
      connectionConfig: {
        host: 'analytics.internal',
        port: 5432,
        database: 'analytics_db',
        username: 'analytics_ro',
        tlsEnabled: true,
        tlsAllowSelfSigned: true,
      },
    });

    // In edit mode, password box MUST be blank (write-only)
    const editPasswordInput = screen.getByLabelText('密码（仅写入）') as HTMLInputElement;
    expect(editPasswordInput.value).toBe('');

    // Test saved connection without re-entering password -> omits password & passes dataSourceId
    await user.click(screen.getByRole('button', { name: '测试连接' }));
    await waitFor(() => {
      expect(testPayloads).toHaveLength(2);
    });
    expect(testPayloads[1]!.dataSourceId).toBe(DS_2_ID);
    expect(testPayloads[1]!.password).toBeUndefined();

    // Trigger 429 RATE_LIMITED feedback
    testMode = 'rate_limited';
    await user.click(screen.getByRole('button', { name: '测试连接' }));
    await waitFor(() => {
      expect(screen.getByText(/测试连接过于频繁/)).toBeInTheDocument();
    });

    // Update name with blank password -> PATCH omits password
    const nameInput = screen.getByLabelText('数据源名称');
    await user.clear(nameInput);
    await user.type(nameInput, 'Analytics PG v2');
    await user.click(screen.getByRole('button', { name: '保存更改' }));
    await waitFor(() => {
      expect(patchPayloads).toHaveLength(1);
    });
    await waitFor(() => {
      expect(screen.getByText('数据源配置已更新。')).toBeInTheDocument();
    });
    expect(patchPayloads[0]!.body.password).toBeUndefined();
    expect(patchPayloads[0]!.body.name).toBe('Analytics PG v2');

    // Disable -> Enable
    await user.click(screen.getByRole('button', { name: '停用' }));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '启用' })).toBeInTheDocument();
    });
    await user.click(screen.getByRole('button', { name: '启用' }));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '停用' })).toBeInTheDocument();
    });

    // Delete with confirmation
    await user.click(screen.getByRole('button', { name: '删除数据源' }));
    await user.click(screen.getByRole('button', { name: '确认删除' }));
    await waitFor(() => {
      expect(deletedIds).toEqual([DS_2_ID]);
    });
  });

  it('supports embedded Access Grants tab when user has role.manage, and shows read-only hint without role.manage', async () => {
    const grants: ResourceGrantItem[] = [
      {
        id: GRANT_1_ID,
        subjectType: 'user',
        subjectId: ADMIN_USER_ID,
        subjectLabel: 'Platform Admin',
        subjectCode: 'admin',
        resourceKind: 'data_source',
        resourceId: DS_1_ID,
        action: 'manage',
        status: 'active',
        createdBy: ADMIN_USER_ID,
        createdAt: '2026-12-31T10:00:00.000Z',
        revokedAt: null,
        revokedBy: null,
        revokeReason: null,
      },
    ];

    const grantListQueries: string[] = [];
    const createdGrants: Array<Record<string, unknown>> = [];
    const revokedGrantIds: string[] = [];

    let currentUser: AuthUser = ADMIN_USER;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const parsed = new URL(url, 'http://localhost');
      const method = (init?.method ?? 'GET').toUpperCase();

      if (parsed.pathname === '/api/v1/setup/status') return jsonEnvelope({ initialized: true });
      if (parsed.pathname === '/api/v1/auth/refresh') return jsonEnvelope(makeSession(currentUser));
      if (parsed.pathname === '/api/v1/nav/capabilities') {
        return jsonEnvelope(projectNavigationCapabilities(currentUser.permissions));
      }
      if (parsed.pathname === '/api/v1/data-sources/dialects') {
        return jsonEnvelope({ dialects: DIALECTS });
      }
      if (parsed.pathname === '/api/v1/data-sources' && method === 'GET') {
        return jsonEnvelope({
          items: [makeDataSource()],
          total: 1,
          page: 1,
          pageSize: 50,
        });
      }
      if (parsed.pathname === '/api/v1/resource-grants/subjects' && method === 'GET') {
        return jsonEnvelope(SUBJECTS);
      }
      if (parsed.pathname === '/api/v1/resource-grants' && method === 'GET') {
        grantListQueries.push(parsed.search);
        return jsonEnvelope({
          items: grants.filter((g) => g.status === 'active'),
          total: grants.filter((g) => g.status === 'active').length,
          page: 1,
          pageSize: 50,
        });
      }
      if (parsed.pathname === '/api/v1/resource-grants' && method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        createdGrants.push(body);
        const item: ResourceGrantItem = {
          id: '66666666-6666-4666-8666-666666666666',
          subjectType: body.subjectType as 'role' | 'user',
          subjectId: String(body.subjectId),
          subjectLabel: 'Alice Analyst',
          subjectCode: 'analyst',
          resourceKind: 'data_source',
          resourceId: String(body.resourceId),
          action: body.action as 'use' | 'manage',
          status: 'active',
          createdBy: ADMIN_USER_ID,
          createdAt: '2026-12-31T12:00:00.000Z',
          revokedAt: null,
          revokedBy: null,
          revokeReason: null,
        };
        grants.push(item);
        return jsonEnvelope(item, 201);
      }
      if (parsed.pathname.match(/^\/api\/v1\/resource-grants\/[^/]+\/revoke$/) && method === 'POST') {
        const id = parsed.pathname.split('/')[4]!;
        revokedGrantIds.push(id);
        const target = grants.find((g) => g.id === id)!;
        target.status = 'revoked';
        target.revokedAt = '2026-12-31T12:30:00.000Z';
        return jsonEnvelope(target);
      }
      return jsonEnvelope({});
    });

    const user = userEvent.setup();
    const { unmount } = render(
      <ThemeProvider defaultTheme="light">
        <App initialPath="/data-sources" />
      </ThemeProvider>,
    );

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Orders PG' })).toBeInTheDocument();
    });

    await user.click(screen.getByRole('tab', { name: '访问授权' }));
    await waitFor(() => {
      expect(screen.getByText('admin', { selector: 'span' })).toBeInTheDocument();
    });
    expect(grantListQueries.some((q) => q.includes(`resourceId=${DS_1_ID}`))).toBe(true);

    // Grant 'use' to Alice Analyst
    await user.selectOptions(screen.getByLabelText('主体类型'), 'user');
    await user.selectOptions(screen.getByLabelText('授权主体'), ANALYST_USER_ID);
    await user.selectOptions(screen.getByLabelText('允许动作'), 'use');
    await user.click(screen.getByRole('button', { name: '授予权限' }));

    await waitFor(() => {
      expect(screen.getByText('Alice Analyst')).toBeInTheDocument();
    });
    expect(createdGrants[0]).toEqual({
      subjectType: 'user',
      subjectId: ANALYST_USER_ID,
      resourceKind: 'data_source',
      resourceId: DS_1_ID,
      action: 'use',
    });

    // Revoke Alice Analyst's grant
    const revokeButtons = screen.getAllByRole('button', { name: '撤销' });
    await user.click(revokeButtons[revokeButtons.length - 1]!);
    await user.click(screen.getByRole('button', { name: '确认撤销' }));
    await waitFor(() => {
      expect(revokedGrantIds).toEqual(['66666666-6666-4666-8666-666666666666']);
    });

    unmount();

    // Now render as data_source.manage only (NO role.manage)
    grantListQueries.length = 0;
    currentUser = MANAGER_ONLY_USER;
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

    render(
      <ThemeProvider defaultTheme="light">
        <App initialPath="/data-sources" />
      </ThemeProvider>,
    );

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Orders PG' })).toBeInTheDocument();
    });
    await user.click(screen.getByRole('tab', { name: '访问授权' }));
    await waitFor(() => {
      expect(screen.getByText(/role\.manage/)).toBeInTheDocument();
    });
    // Must not call /api/v1/resource-grants when lacking role.manage
    expect(grantListQueries).toHaveLength(0);
  });

  it('defaults new data source egress policy to controlled_aggregate and persists metadata_only + allowExport toggle', async () => {
    const user = userEvent.setup();
    const patchBodies: Array<Record<string, unknown>> = [];
    let currentDs = makeDataSource({ egressPolicy: 'controlled_aggregate', allowExport: true });

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = init?.method ?? 'GET';

      if (url.endsWith('/api/v1/data-sources/dialects')) {
        return jsonEnvelope({ dialects: DIALECTS });
      }
      if (url.startsWith('/api/v1/data-sources?') || url.endsWith('/api/v1/data-sources')) {
        return jsonEnvelope({
          items: [currentDs],
          total: 1,
          page: 1,
          pageSize: 50,
        });
      }
      if (url.endsWith(`/api/v1/data-sources/${DS_1_ID}`) && method === 'PATCH') {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        patchBodies.push(body);
        currentDs = {
          ...currentDs,
          egressPolicy: (body.egressPolicy as DataSourceSummary['egressPolicy']) ?? currentDs.egressPolicy,
          allowExport: typeof body.allowExport === 'boolean' ? body.allowExport : currentDs.allowExport,
          configVersion: currentDs.configVersion + 1,
        };
        return jsonEnvelope(currentDs);
      }
      return jsonEnvelope({});
    });
    vi.stubGlobal('fetch', fetchMock);

    useAuthStore.setState({
      status: 'authenticated',
      accessToken: 'test-token',
      user: ADMIN_USER,
      sessionId: 'sess-1',
      capabilities: projectNavigationCapabilities(BUILTIN_ROLE_PERMISSIONS.admin),
      capabilitiesLoaded: true,
      forbiddenNotice: null,
      sessionGeneration: 1,
      sessionExpiredNotice: false,
    });

    render(
      <ThemeProvider defaultTheme="light">
        <App initialPath="/data-sources" />
      </ThemeProvider>,
    );

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Orders PG' })).toBeInTheDocument();
    });

    const egressSelect = screen.getByLabelText('模型外发策略（Egress Policy）');
    expect(egressSelect).toHaveValue('controlled_aggregate');
    const allowExportCheckbox = screen.getByRole('checkbox', {
      name: /允许从此数据源导出探索结果/,
    });
    expect(allowExportCheckbox).toBeChecked();

    await user.selectOptions(egressSelect, 'metadata_only');
    await user.click(allowExportCheckbox);
    await user.click(screen.getByRole('button', { name: '保存更改' }));

    await waitFor(() => {
      expect(patchBodies).toHaveLength(1);
    });
    expect(patchBodies[0]).toMatchObject({
      egressPolicy: 'metadata_only',
      allowExport: false,
    });
    expect((await screen.findAllByText('禁止导出')).length).toBeGreaterThanOrEqual(1);
  });
});
