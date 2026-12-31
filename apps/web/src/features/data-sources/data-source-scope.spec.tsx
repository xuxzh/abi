import {
  BUILTIN_ROLE_PERMISSIONS,
  projectNavigationCapabilities,
  type ApprovedScopeColumnRef,
  type AuthTokenResponse,
  type AuthUser,
  type DataSourceSummary,
  type DialectCapabilities,
  type RawSchemaWithScopeResponse,
  type SchemaSnapshot,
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
const DS_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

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

function makeDataSource(overrides: Partial<DataSourceSummary> = {}): DataSourceSummary {
  return {
    id: DS_ID,
    name: 'Orders PG',
    dialect: 'postgresql',
    status: 'active',
    isDemo: false,
    connectionConfig: {
      host: 'db.internal',
      port: 5432,
      database: 'orders_db',
      defaultSchema: 'public',
      username: 'orders_ro',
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
    ...overrides,
  };
}

const SYNCED_SNAPSHOT: SchemaSnapshot = {
  dataSourceId: DS_ID,
  dialect: 'postgresql',
  database: 'orders_db',
  status: 'ok',
  schemaFingerprint: 'a'.repeat(64),
  fetchedAt: '2026-12-31T14:05:00.000Z',
  truncated: false,
  tables: [
    {
      database: 'orders_db',
      schema: 'public',
      name: 'orders',
      type: 'table',
      columns: [
        {
          name: 'id',
          dataType: 'bigint',
          nativeType: 'bigint',
          logicalType: 'bigint',
          nullable: false,
        },
        {
          name: 'amount',
          dataType: 'numeric',
          nativeType: 'numeric(18,2)',
          logicalType: 'decimal',
          nullable: false,
          comment: 'Order gross amount',
        },
        {
          name: 'customer_email',
          dataType: 'varchar',
          nativeType: 'character varying(255)',
          logicalType: 'string',
          nullable: true,
          isSensitive: true,
        },
      ],
    },
  ],
};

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

describe('DataSourceSchemaScopeTab (fetch boundary)', () => {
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

  it('syncs schema, shows sensitive badge, skips sensitive on select-all, allows manual sensitive check, and saves', async () => {
    const user = userEvent.setup();
    let currentRaw: RawSchemaWithScopeResponse = {
      snapshot: null,
      approvedColumns: [],
      driftedEntries: [],
    };
    const savedBodies: Array<{ columns: ApprovedScopeColumnRef[] }> = [];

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
      if (url.endsWith(`/api/v1/data-sources/${DS_ID}/schema/raw`) && method === 'GET') {
        return jsonEnvelope(currentRaw);
      }
      if (url.endsWith(`/api/v1/data-sources/${DS_ID}/sync-schema`) && method === 'POST') {
        currentRaw = {
          snapshot: SYNCED_SNAPSHOT,
          approvedColumns: [],
          driftedEntries: [],
        };
        return jsonEnvelope(SYNCED_SNAPSHOT);
      }
      if (url.endsWith(`/api/v1/data-sources/${DS_ID}/approved-scope`) && method === 'PUT') {
        const body = JSON.parse(String(init?.body)) as { columns: ApprovedScopeColumnRef[] };
        savedBodies.push(body);
        const entries = body.columns.map((c) => ({
          ...c,
          approvedBy: ADMIN_USER_ID,
          approvedAt: '2026-12-31T14:06:00.000Z',
          driftStatus: 'active' as const,
        }));
        currentRaw = {
          ...currentRaw,
          approvedColumns: entries,
          driftedEntries: [],
        };
        return jsonEnvelope({
          dataSourceId: DS_ID,
          entries,
          updatedAt: '2026-12-31T14:06:00.000Z',
        });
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

    const scopeTab = await screen.findByRole('tab', { name: '元数据与审核范围' });
    await user.click(scopeTab);

    // Initially empty before sync
    expect(await screen.findByText(/尚未同步元数据快照/)).toBeInTheDocument();

    // One-click sync
    await user.click(screen.getByRole('button', { name: '同步元数据' }));
    expect(await screen.findByText('customer_email')).toBeInTheDocument();
    expect(screen.getByText('敏感字段提示')).toBeInTheDocument();

    // "Select all columns in table" skips sensitive columns by default
    await user.click(screen.getByRole('button', { name: /全选表列/ }));
    const idCheckbox = screen.getByRole('checkbox', { name: /orders\.id/ });
    const amountCheckbox = screen.getByRole('checkbox', { name: /orders\.amount/ });
    const emailCheckbox = screen.getByRole('checkbox', { name: /orders\.customer_email/ });

    expect(idCheckbox).toBeChecked();
    expect(amountCheckbox).toBeChecked();
    expect(emailCheckbox).not.toBeChecked();
    expect(screen.getByText('未保存变更')).toBeInTheDocument();

    // Admin can still manually check individual sensitive column
    await user.click(emailCheckbox);
    expect(emailCheckbox).toBeChecked();

    // Save approved scope
    await user.click(screen.getByRole('button', { name: '保存审核范围' }));
    await waitFor(() => {
      expect(savedBodies).toHaveLength(1);
    });
    expect(savedBodies[0]?.columns.map((c) => c.column).sort()).toEqual([
      'amount',
      'customer_email',
      'id',
    ]);
    expect(await screen.findByText(/审核范围已保存/)).toBeInTheDocument();
  });

  it('displays prominent drift warnings and allows cleaning up missing columns', async () => {
    const user = userEvent.setup();
    let currentRaw: RawSchemaWithScopeResponse = {
      snapshot: SYNCED_SNAPSHOT,
      approvedColumns: [
        {
          database: 'orders_db',
          schema: 'public',
          table: 'orders',
          column: 'id',
          approvedBy: ADMIN_USER_ID,
          approvedAt: '2026-12-31T14:00:00.000Z',
          driftStatus: 'active',
        },
        {
          database: 'orders_db',
          schema: 'public',
          table: 'orders',
          column: 'legacy_note',
          approvedBy: ADMIN_USER_ID,
          approvedAt: '2026-12-31T14:00:00.000Z',
          driftStatus: 'missing_column',
        },
      ],
      driftedEntries: [
        {
          database: 'orders_db',
          schema: 'public',
          table: 'orders',
          column: 'legacy_note',
          approvedBy: ADMIN_USER_ID,
          approvedAt: '2026-12-31T14:00:00.000Z',
          driftStatus: 'missing_column',
        },
      ],
    };
    const savedBodies: Array<{ columns: ApprovedScopeColumnRef[] }> = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = init?.method ?? 'GET';

      if (url.endsWith('/api/v1/data-sources/dialects')) {
        return jsonEnvelope({ dialects: DIALECTS });
      }
      if (url.startsWith('/api/v1/data-sources?') || url.endsWith('/api/v1/data-sources')) {
        return jsonEnvelope({
          items: [makeDataSource({ lastSyncedAt: '2026-12-31T14:05:00.000Z' })],
          total: 1,
          page: 1,
          pageSize: 50,
        });
      }
      if (url.endsWith(`/api/v1/data-sources/${DS_ID}/schema/raw`) && method === 'GET') {
        return jsonEnvelope(currentRaw);
      }
      if (url.endsWith(`/api/v1/data-sources/${DS_ID}/approved-scope`) && method === 'PUT') {
        const body = JSON.parse(String(init?.body)) as { columns: ApprovedScopeColumnRef[] };
        savedBodies.push(body);
        const entries = body.columns.map((c) => ({
          ...c,
          approvedBy: ADMIN_USER_ID,
          approvedAt: '2026-12-31T14:06:00.000Z',
          driftStatus: 'active' as const,
        }));
        currentRaw = {
          snapshot: SYNCED_SNAPSHOT,
          approvedColumns: entries,
          driftedEntries: [],
        };
        return jsonEnvelope({
          dataSourceId: DS_ID,
          entries,
          updatedAt: '2026-12-31T14:06:00.000Z',
        });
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

    const scopeTab = await screen.findByRole('tab', { name: '元数据与审核范围' });
    await user.click(scopeTab);

    // Drifted warning banner visible
    expect(await screen.findByText(/检测到 1 项漂移\/缺失对象/)).toBeInTheDocument();
    expect(screen.getByText(/orders_db\.public\.orders\.legacy_note/)).toBeInTheDocument();

    // Clean up drifted entries and save
    await user.click(screen.getByRole('button', { name: '清理漂移项' }));
    expect(screen.getByText('未保存变更')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '保存审核范围' }));

    await waitFor(() => {
      expect(savedBodies).toHaveLength(1);
    });
    expect(savedBodies[0]?.columns).toEqual([
      {
        database: 'orders_db',
        schema: 'public',
        table: 'orders',
        column: 'id',
      },
    ]);
  });
});
