import {
  BUILTIN_ROLE_PERMISSIONS,
  projectNavigationCapabilities,
  type AuthTokenResponse,
  type AuthUser,
  type DataSourceSummary,
  type DialectCapabilities,
  type SemanticCatalogManageResponse,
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
      timestamp: '2026-12-31T15:00:00.000Z',
    }),
    { status, headers: { 'Content-Type': 'application/json' } },
  );
}

const ADMIN_ROLE_ID = 'a1b00000-0000-4000-8000-000000000001';
const ADMIN_USER_ID = '11111111-1111-4111-8111-111111111111';
const DS_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const DRAFT_TERM_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const DRIFTED_COL_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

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

function makeAdminUser(): AuthUser {
  return {
    id: ADMIN_USER_ID,
    username: 'admin',
    displayName: 'Admin',
    email: 'admin@example.com',
    status: 'active',
    locale: 'zh-CN',
    roles: [{ id: ADMIN_ROLE_ID, code: 'admin', name: '管理员', isBuiltin: true }],
    permissions: [...BUILTIN_ROLE_PERMISSIONS.admin],
  };
}

function makeDataSource(): DataSourceSummary {
  return {
    id: DS_ID,
    name: 'Demo Orders',
    dialect: 'postgresql',
    status: 'active',
    isDemo: true,
    egressPolicy: 'controlled_aggregate',
    allowExport: true,
    connectionConfig: {
      host: '127.0.0.1',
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
    lastTestedAt: '2026-12-31T13:00:00.000Z',
    lastTestServerVersion: '18.0',
    lastTestErrorCode: null,
    lastSyncedAt: '2026-12-31T13:05:00.000Z',
    configVersion: 1,
    dialectAvailable: true,
    dialectUnavailableReasonCode: null,
    canManage: true,
    canUse: false,
    createdAt: '2026-12-31T12:00:00.000Z',
    updatedAt: '2026-12-31T13:00:00.000Z',
  };
}

function seedSession(user: AuthUser) {
  const tokenResp: AuthTokenResponse = {
    accessToken: 'test-access-token',
    expiresIn: 900,
    sessionId: 'sess-1',
    user,
  };
  useAuthStore.getState().applyAuthSession(tokenResp);
  useAuthStore.getState().setCapabilities(projectNavigationCapabilities(user.permissions));
}

function makeInitialCatalog(): SemanticCatalogManageResponse {
  return {
    dataSourceId: DS_ID,
    tables: [
      {
        id: '10000000-0000-4000-8000-000000000001',
        dataSourceId: DS_ID,
        database: 'abi_demo',
        schema: 'public',
        table: 'orders',
        displayName: '订单',
        description: '订单主表',
        aliases: ['order'],
        status: 'confirmed',
        sourceOrigin: 'demo_seed',
        confirmedBy: ADMIN_USER_ID,
        confirmedAt: '2026-12-31T14:00:00.000Z',
        createdAt: '2026-12-31T14:00:00.000Z',
        updatedAt: '2026-12-31T14:00:00.000Z',
        driftStatus: 'healthy',
      },
    ],
    columns: [
      {
        id: DRIFTED_COL_ID,
        dataSourceId: DS_ID,
        database: 'abi_demo',
        schema: 'public',
        table: 'orders',
        column: 'legacy_discount',
        displayName: '旧折扣列',
        description: '',
        aliases: [],
        semanticRole: 'measure',
        unit: 'currency',
        enumValues: [],
        status: 'confirmed',
        sourceOrigin: 'manual',
        confirmedBy: ADMIN_USER_ID,
        confirmedAt: '2026-12-31T14:00:00.000Z',
        createdAt: '2026-12-31T14:00:00.000Z',
        updatedAt: '2026-12-31T14:00:00.000Z',
        driftStatus: 'drifted_ref',
        missingRefs: [
          {
            database: 'abi_demo',
            schema: 'public',
            table: 'orders',
            column: 'legacy_discount',
          },
        ],
      },
    ],
    relations: [],
    terms: [
      {
        id: DRAFT_TERM_ID,
        dataSourceId: DS_ID,
        kind: 'metric',
        code: 'valid_sales_amount',
        name: '有效销售额',
        aliases: ['成交额'],
        definition: '已完成订单按币种汇总金额',
        filterSql: "orders.status = 'completed'",
        aggregationSql: 'SUM(orders.total_amount)',
        referencedColumns: [
          { database: 'abi_demo', schema: 'public', table: 'orders', column: 'status' },
          { database: 'abi_demo', schema: 'public', table: 'orders', column: 'total_amount' },
        ],
        unit: 'currency',
        currencyNote: '按 CNY/USD 分列汇总',
        status: 'draft',
        sourceOrigin: 'ai_suggested',
        confirmedBy: null,
        confirmedAt: null,
        createdAt: '2026-12-31T14:00:00.000Z',
        updatedAt: '2026-12-31T14:00:00.000Z',
        driftStatus: 'healthy',
      },
    ],
    warnings: [
      {
        entryType: 'column',
        entryId: DRIFTED_COL_ID,
        key: 'abi_demo.public.orders.legacy_discount',
        label: '旧折扣列',
        driftStatus: 'drifted_ref',
        reason: 'referenced_column_missing',
        missingRefs: ['abi_demo.public.orders.legacy_discount'],
        unapprovedRefs: [],
      },
    ],
    summary: {
      tableCount: 1,
      columnCount: 1,
      relationCount: 0,
      termCount: 0,
      metricCount: 1,
      draftCount: 1,
      confirmedCount: 2,
      driftedCount: 1,
      unapprovedCount: 0,
    },
  };
}

describe('DataSourceSemanticsTab (fetch boundary)', () => {
  beforeEach(async () => {
    vi.restoreAllMocks();
    useUiStore.setState({ locale: 'zh-CN', sidebarCollapsed: false });
    await setAppLocale('zh-CN');
    configureHttpAuthHandlers({});
  });

  afterEach(() => {
    cleanup();
    useAuthStore.getState().clearSession();
    vi.unstubAllGlobals();
  });

  it('shows drift warning banner, confirms a draft metric, and creates a new term', async () => {
    const user = userEvent.setup();
    let catalog = makeInitialCatalog();
    const confirmCalls: unknown[] = [];
    const createTermCalls: unknown[] = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = init?.method ?? 'GET';

      if (url.endsWith('/api/v1/data-sources/dialects')) {
        return jsonEnvelope({ dialects: DIALECTS });
      }
      if (url.startsWith('/api/v1/data-sources?') || url.endsWith('/api/v1/data-sources')) {
        return jsonEnvelope({
          items: [makeDataSource()],
          total: 1,
          page: 1,
          pageSize: 50,
        });
      }
      if (url.endsWith(`/api/v1/data-sources/${DS_ID}/semantics`) && method === 'GET') {
        return jsonEnvelope(catalog);
      }
      if (url.endsWith(`/api/v1/data-sources/${DS_ID}/semantics/confirm`) && method === 'POST') {
        const body = JSON.parse(String(init?.body)) as { entries: Array<{ entryType: string; id: string }> };
        confirmCalls.push(body);
        catalog = {
          ...catalog,
          terms: catalog.terms.map((t) =>
            t.id === DRAFT_TERM_ID
              ? { ...t, status: 'confirmed', confirmedBy: ADMIN_USER_ID, confirmedAt: '2026-12-31T15:01:00.000Z' }
              : t,
          ),
          summary: { ...catalog.summary, draftCount: 0, confirmedCount: 3 },
        };
        return jsonEnvelope({
          dataSourceId: DS_ID,
          confirmedCount: 1,
          confirmedEntries: body.entries,
        });
      }
      if (url.endsWith(`/api/v1/data-sources/${DS_ID}/semantics/terms`) && method === 'POST') {
        const body = JSON.parse(String(init?.body)) as {
          kind: 'term' | 'metric';
          code: string;
          name: string;
          definition: string;
        };
        createTermCalls.push(body);
        const created = {
          id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
          dataSourceId: DS_ID,
          kind: body.kind,
          code: body.code,
          name: body.name,
          aliases: [],
          definition: body.definition,
          filterSql: null,
          aggregationSql: null,
          referencedColumns: [],
          unit: null,
          currencyNote: null,
          status: 'draft' as const,
          sourceOrigin: 'manual' as const,
          confirmedBy: null,
          confirmedAt: null,
          createdAt: '2026-12-31T15:02:00.000Z',
          updatedAt: '2026-12-31T15:02:00.000Z',
          driftStatus: 'healthy' as const,
        };
        catalog = {
          ...catalog,
          terms: [...catalog.terms, created],
          summary: { ...catalog.summary, termCount: catalog.summary.termCount + 1, draftCount: catalog.summary.draftCount + 1 },
        };
        return jsonEnvelope(created, 201);
      }
      return jsonEnvelope({});
    });
    vi.stubGlobal('fetch', fetchMock);

    seedSession(makeAdminUser());
    render(
      <ThemeProvider>
        <App initialPath="/data-sources" />
      </ThemeProvider>,
    );

    const semanticsTab = await screen.findByRole('tab', { name: '业务语义' });
    await user.click(semanticsTab);

    // Drift warning banner is visible
    expect(await screen.findByText(/检测到 1 项语义漂移或未批准引用/)).toBeInTheDocument();
    expect(screen.getByText(/abi_demo\.public\.orders\.legacy_discount/)).toBeInTheDocument();

    // Switch to Terms & Metrics sub-tab and confirm the AI draft metric
    await user.click(screen.getByRole('button', { name: /术语与指标/ }));
    expect(await screen.findByText('有效销售额')).toBeInTheDocument();
    expect(screen.getByText('草稿')).toBeInTheDocument();
    expect(screen.getByText('AI 建议')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: '确认生效' }));
    await waitFor(() => {
      expect(confirmCalls).toHaveLength(1);
    });
    expect(confirmCalls[0]).toEqual({
      entries: [{ entryType: 'term', id: DRAFT_TERM_ID }],
    });

    // Create a new business term
    await user.click(screen.getByRole('button', { name: '新增术语/指标' }));
    await user.type(screen.getByLabelText('编码'), 'valid_order');
    await user.type(screen.getByLabelText('名称'), '有效订单');
    await user.type(screen.getByLabelText('业务定义'), '仅包含已完成状态订单');
    await user.click(screen.getByRole('button', { name: '保存术语/指标' }));

    await waitFor(() => {
      expect(createTermCalls).toHaveLength(1);
    });
    expect(createTermCalls[0]).toMatchObject({
      code: 'valid_order',
      name: '有效订单',
      definition: '仅包含已完成状态订单',
    });
  });
});
