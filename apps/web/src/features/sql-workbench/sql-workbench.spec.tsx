import { QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider } from '@tanstack/react-router';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAppQueryClient } from '@/app/query-client';
import { createAppRouter } from '@/app/router';
import { ThemeProvider } from '@/app/theme-provider';
import { useAuthStore } from '@/stores/auth-store';
import { buildApprovedCompletionSchema } from './SqlEditor';
import { useSqlWorkbenchStore } from './sql-workbench-store';

const DS_PG_ID = '22222222-2222-4222-8222-222222222201';
const DS_MANAGE_ONLY_ID = '22222222-2222-4222-8222-222222222202';
const DS_DISABLED_ID = '22222222-2222-4222-8222-222222222203';

function jsonEnvelope<T>(data: T, status = 200): Response {
  return new Response(
    JSON.stringify({
      success: true,
      code: 0,
      data,
      timestamp: '2026-12-31T00:00:00.000Z',
    }),
    {
      status,
      headers: { 'Content-Type': 'application/json' },
    },
  );
}

function errorEnvelope(
  status: number,
  errorCode: string,
  message: string,
  messageKey?: string,
  sqlLocation?: { line?: number; column?: number; position?: number },
): Response {
  return new Response(
    JSON.stringify({
      success: false,
      errorCode,
      ...(messageKey ? { messageKey } : {}),
      message,
      ...(sqlLocation ? { sqlLocation } : {}),
      timestamp: '2026-12-31T00:00:00.000Z',
    }),
    {
      status,
      headers: { 'Content-Type': 'application/json' },
    },
  );
}

function makeSource(
  id: string,
  name: string,
  options?: { canUse?: boolean; canManage?: boolean; status?: 'active' | 'disabled' },
) {
  return {
    id,
    name,
    dialect: 'postgresql',
    status: options?.status ?? 'active',
    isDemo: false,
    egressPolicy: 'controlled_aggregate',
    allowExport: true,
    connectionConfig: {
      host: '127.0.0.1',
      port: 5432,
      database: 'biz_db',
      defaultSchema: 'public',
      username: 'biz_ro',
      tlsEnabled: false,
      tlsAllowSelfSigned: false,
      connectTimeoutMs: 10_000,
      poolMax: 5,
    },
    hasPassword: true,
    readOnlyVerified: true,
    connectionVerificationStatus: 'verified',
    lastTestedAt: '2026-12-31T00:00:00.000Z',
    lastTestServerVersion: '18.0',
    lastTestErrorCode: null,
    lastSyncedAt: '2026-12-31T00:00:00.000Z',
    configVersion: 1,
    canManage: options?.canManage ?? false,
    canUse: options?.canUse ?? true,
    dialectAvailable: true,
    dialectUnavailableReasonCode: null,
    createdAt: '2026-12-31T00:00:00.000Z',
    updatedAt: '2026-12-31T00:00:00.000Z',
  };
}

const FULL_CAPS = {
  nav: {
    chat: false,
    pages: false,
    dataSources: true,
    sqlWorkbench: true,
    recentChats: false,
    settings: true,
  },
  settings: {
    profile: true,
    users: false,
    roles: false,
    resourceGrants: false,
    models: false,
    systemSettings: false,
    audit: false,
  },
  defaultRoute: '/sql-workbench' as const,
};

const CATALOG_RESPONSE = {
  dataSourceId: DS_PG_ID,
  dialect: 'postgresql',
  database: 'biz_db',
  syncedAt: '2026-12-31T00:00:00.000Z',
  tables: [
    {
      database: 'biz_db',
      schema: 'public',
      name: 'orders',
      type: 'table',
      columns: [
        {
          name: 'id',
          dataType: 'bigint',
          nativeType: 'int8',
          logicalType: 'integer',
          nullable: false,
        },
        {
          name: 'status',
          dataType: 'text',
          nativeType: 'text',
          logicalType: 'string',
          nullable: false,
        },
        {
          name: 'amount',
          dataType: 'numeric',
          nativeType: 'numeric',
          logicalType: 'decimal',
          nullable: true,
        },
      ],
    },
  ],
};

function installJsdomCodeMirrorPolyfill() {
  if (!Range.prototype.getClientRects) {
    Range.prototype.getClientRects = () =>
      ({
        length: 0,
        item: () => null,
        [Symbol.iterator]: function* () {},
      }) as unknown as DOMRectList;
  }
  if (!Range.prototype.getBoundingClientRect) {
    Range.prototype.getBoundingClientRect = () => new DOMRect(0, 0, 0, 0);
  }
  if (!document.createRange) {
    document.createRange = () => new Range();
  }
  if (!window.ResizeObserver) {
    window.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
  }
}

function setupSession(userId = '11111111-1111-4111-8111-111111111111', username = 'analyst') {
  const queryClient = createAppQueryClient();
  useAuthStore.getState().applyAuthSession(
    {
      accessToken: `tok-${userId}`,
      expiresIn: 900,
      sessionId: `sess-${userId}`,
      user: {
        id: userId,
        username,
        displayName: username,
        email: null,
        status: 'active',
        locale: 'en',
        roles: [{ id: 'r1', code: 'analyst', name: 'Analyst', isBuiltin: false }],
        permissions: ['data_source.use', 'sql_workbench.use'],
      },
    },
    queryClient,
  );
  useAuthStore.getState().setCapabilities(FULL_CAPS);
  return queryClient;
}

function renderWorkbench(queryClient = createAppQueryClient()) {
  const router = createAppRouter('/sql-workbench');
  return {
    router,
    queryClient,
    ...render(
      <ThemeProvider>
        <QueryClientProvider client={queryClient}>
          <RouterProvider router={router} />
        </QueryClientProvider>
      </ThemeProvider>,
    ),
  };
}

describe('/sql-workbench (fetch boundary)', () => {
  beforeAll(() => {
    installJsdomCodeMirrorPolyfill();
  });

  beforeEach(() => {
    vi.restoreAllMocks();
    useSqlWorkbenchStore.getState().reset();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('builds CodeMirror completion schema strictly from Approved Scope catalog tables', () => {
    const schema = buildApprovedCompletionSchema([
      {
        database: 'biz_db',
        schema: 'public',
        name: 'orders',
        type: 'table',
        columns: [
          { name: 'id', dataType: 'bigint', logicalType: 'integer', nullable: false },
          { name: 'amount', dataType: 'numeric', logicalType: 'decimal', nullable: true },
        ],
      },
    ]);
    expect(schema).toEqual({
      public: {
        orders: ['id', 'amount'],
      },
      orders: ['id', 'amount'],
    });
  });

  it('filters authorized active sources, shows Approved Scope tree, runs parameterized query with exact decimals and truncation banner, and omits M6/M4 controls', async () => {
    const queryPayloads: unknown[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === '/api/v1/system/public') {
          return jsonEnvelope({ instanceName: 'ABI', defaultLocale: 'en', initialized: true });
        }
        if (url === '/api/v1/nav/capabilities') {
          return jsonEnvelope(FULL_CAPS);
        }
        if (url.startsWith('/api/v1/data-sources?status=active')) {
          return jsonEnvelope({
            items: [
              makeSource(DS_PG_ID, 'Sales PG'),
              makeSource(DS_MANAGE_ONLY_ID, 'Manage Only PG', { canUse: false, canManage: true }),
              makeSource(DS_DISABLED_ID, 'Disabled PG', { canUse: true, status: 'disabled' }),
            ],
            total: 3,
            page: 1,
            pageSize: 200,
          });
        }
        if (url === `/api/v1/data-sources/${DS_PG_ID}/catalog`) {
          return jsonEnvelope(CATALOG_RESPONSE);
        }
        if (url === `/api/v1/data-sources/${DS_PG_ID}/query` && init?.method === 'POST') {
          queryPayloads.push(JSON.parse(String(init.body)));
          return jsonEnvelope({
            dataSourceId: DS_PG_ID,
            dialect: 'postgresql',
            columns: [
              { name: 'id', logicalType: 'integer', nativeType: 'int8' },
              { name: 'amount', logicalType: 'decimal', nativeType: 'numeric' },
              { name: 'note', logicalType: 'string', nativeType: 'text' },
            ],
            rows: [
              ['90071992547409931234', '99999999999999999999.1234567890', null],
            ],
            rowCount: 1,
            truncated: true,
            durationMs: 42,
            executionStatus: 'completed',
          });
        }
        return jsonEnvelope({});
      }),
    );

    const queryClient = setupSession();
    const user = userEvent.setup();
    renderWorkbench(queryClient);

    // Wait for data source selector to auto-select Sales PG and exclude Manage Only / Disabled.
    const select = await screen.findByLabelText(/Data source|数据源/);
    await waitFor(() => {
      expect((select as HTMLSelectElement).value).toBe(DS_PG_ID);
    });
    expect(select.textContent).toContain('Sales PG');
    expect(select.textContent).not.toContain('Manage Only PG');
    expect(select.textContent).not.toContain('Disabled PG');

    // Approved Scope tree shows orders and its columns.
    expect(await screen.findByText('public.orders')).toBeInTheDocument();
    expect(screen.getByText('amount')).toBeInTheDocument();

    // Ensure no out-of-scope M6/M4 controls appear.
    expect(screen.queryByRole('button', { name: /Export|导出|History|历史|Favorite|收藏|Save query|保存查询|Ask AI|NL2SQL/i })).not.toBeInTheDocument();

    // Add named parameter and set SQL.
    await user.click(screen.getByRole('button', { name: /Named params|命名参数/ }));
    await user.click(screen.getByRole('button', { name: /Add parameter|添加参数/ }));
    await user.type(screen.getByPlaceholderText(/Name \(e\.g\. status\)|参数名/), 'status');
    await user.type(screen.getByPlaceholderText(/Value|参数值/), 'paid');

    act(() => {
      useSqlWorkbenchStore.getState().setSql(
        'SELECT id, amount, status FROM public.orders WHERE status = :status',
      );
    });

    await user.click(screen.getByRole('button', { name: /^Run$|^运行$/ }));

    await waitFor(() => {
      expect(screen.getByText('99999999999999999999.1234567890')).toBeInTheDocument();
    });
    expect(screen.getByText('90071992547409931234')).toBeInTheDocument();
    expect(within(screen.getByRole('table')).getByText('NULL')).toBeInTheDocument();
    expect(screen.getAllByText(/truncated|已截断/i).length).toBeGreaterThan(0);
    expect(screen.getByText(/42 ms/)).toBeInTheDocument();

    expect(queryPayloads).toEqual([
      {
        sql: 'SELECT id, amount, status FROM public.orders WHERE status = :status',
        params: { status: 'paid' },
        maxRows: 1000,
        timeoutMs: 30_000,
      },
    ]);
  });

  it('aborts an in-flight query via AbortController when Cancel is clicked', async () => {
    let observedAbort = false;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === '/api/v1/system/public') {
          return jsonEnvelope({ instanceName: 'ABI', defaultLocale: 'en', initialized: true });
        }
        if (url === '/api/v1/nav/capabilities') {
          return jsonEnvelope(FULL_CAPS);
        }
        if (url.startsWith('/api/v1/data-sources?status=active')) {
          return jsonEnvelope({ items: [makeSource(DS_PG_ID, 'Sales PG')], total: 1, page: 1, pageSize: 200 });
        }
        if (url === `/api/v1/data-sources/${DS_PG_ID}/catalog`) {
          return jsonEnvelope(CATALOG_RESPONSE);
        }
        if (url === `/api/v1/data-sources/${DS_PG_ID}/query`) {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              observedAbort = true;
              reject(new DOMException('The operation was aborted.', 'AbortError'));
            });
          });
        }
        return jsonEnvelope({});
      }),
    );

    const queryClient = setupSession();
    const user = userEvent.setup();
    renderWorkbench(queryClient);

    await waitFor(() => {
      expect(useSqlWorkbenchStore.getState().selectedDataSourceId).toBe(DS_PG_ID);
    });
    act(() => {
      useSqlWorkbenchStore.getState().setSql('SELECT id FROM public.orders');
    });

    await user.click(screen.getByRole('button', { name: /^Run$|^运行$/ }));
    const cancelBtn = await screen.findByRole('button', { name: /^Cancel$|^取消$/ });
    await user.click(cancelBtn);

    await waitFor(() => {
      expect(observedAbort).toBe(true);
    });
    expect(await screen.findByText(/Query cancelled|查询已取消/)).toBeInTheDocument();
  });

  it('displays PostgreSQL syntax error location and clears cache on account switch', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === '/api/v1/system/public') {
          return jsonEnvelope({ instanceName: 'ABI', defaultLocale: 'en', initialized: true });
        }
        if (url === '/api/v1/nav/capabilities') {
          return jsonEnvelope(FULL_CAPS);
        }
        if (url.startsWith('/api/v1/data-sources?status=active')) {
          return jsonEnvelope({ items: [makeSource(DS_PG_ID, 'Sales PG')], total: 1, page: 1, pageSize: 200 });
        }
        if (url === `/api/v1/data-sources/${DS_PG_ID}/catalog`) {
          return jsonEnvelope(CATALOG_RESPONSE);
        }
        if (url === `/api/v1/data-sources/${DS_PG_ID}/query`) {
          return errorEnvelope(
            400,
            'VALIDATION_ERROR',
            'syntax error at or near "FORM"',
            'controlledQuery.failed',
            { line: 2, column: 1, position: 11 },
          );
        }
        return jsonEnvelope({});
      }),
    );

    const queryClient = setupSession('user-1', 'alice');
    const user = userEvent.setup();
    renderWorkbench(queryClient);

    await waitFor(() => {
      expect(useSqlWorkbenchStore.getState().selectedDataSourceId).toBe(DS_PG_ID);
    });
    act(() => {
      useSqlWorkbenchStore.getState().setSql('SELECT id\nFORM public.orders');
      useSqlWorkbenchStore.getState().addParam();
    });

    await user.click(screen.getByRole('button', { name: /^Run$|^运行$/ }));
    expect(await screen.findByText(/syntax error at or near "FORM"/)).toBeInTheDocument();
    expect(screen.getByText(/line 2, column 1|第 2 行，第 1 列/)).toBeInTheDocument();

    // Switching account must clear SQL editor, params, results, and selected source.
    act(() => {
      useAuthStore.getState().applyAuthSession(
        {
          accessToken: 'tok-user-2',
          expiresIn: 900,
          sessionId: 'sess-user-2',
          user: {
            id: 'user-2',
            username: 'bob',
            displayName: 'Bob',
            email: null,
            status: 'active',
            locale: 'en',
            roles: [],
            permissions: [],
          },
        },
        queryClient,
      );
    });

    expect(useSqlWorkbenchStore.getState().sql).toBe('');
    expect(useSqlWorkbenchStore.getState().params).toEqual([]);
    expect(useSqlWorkbenchStore.getState().result).toBeNull();
    expect(useSqlWorkbenchStore.getState().error).toBeNull();
  });
});
