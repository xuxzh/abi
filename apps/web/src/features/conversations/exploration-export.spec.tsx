import type {
  AnalysisPresentation,
  DataSourceSummary,
  ExplorationQueryResultReadResponse,
} from '@abi/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n } from '@/i18n';
import { ApiClientError, StaleSessionError, configureHttpAuthHandlers, fetchApiDownload } from '@/lib/http';
import { useAuthStore } from '@/stores/auth-store';
import { ExplorationPresentationCard } from './ExplorationPresentationCard';
import { useExplorationExportSlots } from './ExplorationExportButtons';
import { EXPLORATION_SOURCES_QUERY_KEY, explorationResultQueryKey } from './exploration-api';

const DS_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const CONV_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const TASK_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const RES_ID = '11111111-1111-4111-8111-111111111111';
const PRES_ID = '22222222-2222-4222-8222-222222222222';

const SESSION_ID = '99999999-9999-4999-8999-999999999999';

const BASE_USER = {
  id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  username: 'admin',
  displayName: 'Admin',
  email: null,
  status: 'active' as const,
  locale: 'en' as const,
  roles: [],
  permissions: ['chat.use' as const, 'data_source.use' as const, 'export.use' as const],
};

const PRESENTATION: AnalysisPresentation = {
  id: PRES_ID,
  conversationId: CONV_ID,
  taskId: TASK_ID,
  title: 'Monthly Valid Sales',
  periodLabel: '2026-12',
  caveats: ['Check cancellations separately.'],
  disclosures: {
    dataSourceIds: [DS_ID],
    appliedMetricCodes: ['valid_sales'],
  },
  blocks: [
    {
      type: 'table',
      id: 't1',
      title: 'Sales Table',
      resultId: RES_ID,
      columns: [
        { column: 'month', label: 'Month' },
        { column: 'sales', label: 'Sales' },
      ],
    },
  ],
  validatedResultIds: [RES_ID],
  createdAt: '2026-12-31T12:00:00.000Z',
};

const AVAILABLE_RESULT: ExplorationQueryResultReadResponse = {
  availability: 'available',
  result: {
    id: RES_ID,
    conversationId: CONV_ID,
    taskId: TASK_ID,
    dataSourceId: DS_ID,
    dataSourceName: 'Demo Source',
    dialect: 'postgresql',
    sqlText: 'SELECT month, sales FROM orders',
    sqlFingerprint: 'a'.repeat(64),
    paramNames: [],
    referencedColumns: [],
    columns: [
      { name: 'month', logicalType: 'string' },
      { name: 'sales', logicalType: 'decimal' },
    ],
    rowCount: 1,
    rowsByteSize: 20,
    truncated: false,
    truncationReason: null,
    durationMs: 5,
    egressPolicyApplied: 'controlled_aggregate',
    egressDecision: 'aggregate_allowed',
    rowsPurgedAt: null,
    expiresAt: '2027-01-07T12:00:00.000Z',
    createdAt: '2026-12-31T12:00:00.000Z',
  },
  rows: [['2026-12', '100.50']],
};

const DATA_SOURCE: DataSourceSummary = {
  id: DS_ID,
  name: 'Demo Source',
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
    connectTimeoutMs: 5000,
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
  canUse: true,
  canManage: false,
  dialectAvailable: true,
  dialectUnavailableReasonCode: null,
  createdAt: '2026-12-31T12:00:00.000Z',
  updatedAt: '2026-12-31T12:00:00.000Z',
};

function Harness() {
  const { renderPresentationActions, renderTableActions } = useExplorationExportSlots();
  return (
    <ExplorationPresentationCard
      presentation={PRESENTATION}
      mode="workspace"
      renderPresentationActions={renderPresentationActions}
      renderTableActions={renderTableActions}
    />
  );
}

function renderWithProviders(options: {
  permissions?: typeof BASE_USER.permissions;
  allowExport?: boolean;
}) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  qc.setQueryData(explorationResultQueryKey(RES_ID), AVAILABLE_RESULT);
  qc.setQueryData(EXPLORATION_SOURCES_QUERY_KEY, [
    { ...DATA_SOURCE, allowExport: options.allowExport ?? true },
  ]);

  useAuthStore.setState({
    status: 'authenticated',
    accessToken: 'tok-initial',
    user: { ...BASE_USER, permissions: options.permissions ?? BASE_USER.permissions },
    sessionId: SESSION_ID,
    sessionGeneration: 1,
    capabilitiesLoaded: true,
  });

  return render(
    <I18nextProvider i18n={i18n}>
      <QueryClientProvider client={qc}>
        <Harness />
      </QueryClientProvider>
    </I18nextProvider>,
  );
}

describe('fetchApiDownload', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    configureHttpAuthHandlers({});
    useAuthStore.setState({
      status: 'authenticated',
      accessToken: 'tok-1',
      user: BASE_USER,
      sessionId: SESSION_ID,
      sessionGeneration: 5,
      capabilitiesLoaded: true,
    });
  });

  afterEach(() => {
    cleanup();
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('parses RFC 5987 filename and export metadata headers on success', async () => {
    globalThis.fetch = vi.fn(async (_url, init) => {
      const headers = new Headers(init?.headers);
      expect(headers.get('Authorization')).toBe('Bearer tok-1');
      return new Response('month,sales\r\n2026-12,100.50', {
        status: 200,
        headers: {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="demo.csv"; filename*=UTF-8''%E9%94%80%E5%94%AE.csv`,
          'X-ABI-Export-Row-Count': '1',
          'X-ABI-Export-Byte-Size': '27',
          'X-ABI-Export-Truncated': 'true',
          'X-ABI-Export-Formula-Guard-Count': '0',
        },
      });
    }) as typeof fetch;

    const dl = await fetchApiDownload('/api/v1/exploration/exports', { method: 'POST' });
    expect(dl.filename).toBe('销售.csv');
    expect(dl.exportMeta).toEqual({
      rowCount: 1,
      byteSize: 27,
      truncated: true,
      formulaGuardCount: 0,
    });
    expect(dl.blob.size).toBeGreaterThan(0);
  });

  it('retries once after 401 refresh and throws ApiClientError with retryAfterSeconds on 429', async () => {
    let exportCalls = 0;
    globalThis.fetch = vi.fn(async (url, init) => {
      if (url === '/api/v1/auth/refresh') {
        return new Response(
          JSON.stringify({
            success: true,
            code: 0,
            data: {
              accessToken: 'tok-refreshed',
              expiresIn: 900,
              sessionId: SESSION_ID,
              user: BASE_USER,
            },
            timestamp: '2026-12-31T12:00:00.000Z',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      exportCalls += 1;
      const headers = new Headers(init?.headers);
      if (exportCalls === 1) {
        return new Response(
          JSON.stringify({
            success: false,
            errorCode: 'UNAUTHORIZED',
            message: 'Expired',
            timestamp: '2026-12-31T12:00:00.000Z',
          }),
          { status: 401, headers: { 'Content-Type': 'application/json' } },
        );
      }
      expect(headers.get('Authorization')).toBe('Bearer tok-refreshed');
      return new Response(
        JSON.stringify({
          success: false,
          errorCode: 'RATE_LIMITED',
          message: 'Export rate limit exceeded',
          timestamp: '2026-12-31T12:00:00.000Z',
        }),
        {
          status: 429,
          headers: { 'Content-Type': 'application/json', 'Retry-After': '42' },
        },
      );
    }) as typeof fetch;

    let err: unknown;
    try {
      await fetchApiDownload('/api/v1/exploration/exports', { method: 'POST' });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ApiClientError);
    expect((err as ApiClientError).status).toBe(429);
    expect((err as ApiClientError).errorCode).toBe('RATE_LIMITED');
    expect((err as ApiClientError).retryAfterSeconds).toBe(42);
  });

  it('discards download response as StaleSessionError when sessionGeneration changes mid-flight', async () => {
    globalThis.fetch = vi.fn(async () => {
      useAuthStore.setState({ sessionGeneration: 99 });
      return new Response('a,b', { status: 200 });
    }) as typeof fetch;

    await expect(
      fetchApiDownload('/api/v1/exploration/exports', { method: 'POST' }),
    ).rejects.toThrow(StaleSessionError);
  });
});

describe('ExplorationExportButtons via #47 slots', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(async () => {
    await i18n.changeLanguage('en');
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-url');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
  });

  afterEach(() => {
    cleanup();
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('hides export buttons when user lacks export.use', () => {
    renderWithProviders({ permissions: ['chat.use', 'data_source.use'] });
    expect(screen.queryByRole('button', { name: /Export CSV/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Export Markdown/i })).not.toBeInTheDocument();
  });

  it('hides CSV and Markdown export buttons when referenced data source allowExport is false', () => {
    renderWithProviders({ allowExport: false });
    expect(screen.queryByRole('button', { name: /Export CSV/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Export Markdown/i })).not.toBeInTheDocument();
  });

  it('exports CSV and Markdown and shows truncated notice when response header indicates truncation', async () => {
    globalThis.fetch = vi.fn(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { format: string };
      return new Response(body.format === 'csv' ? 'month,sales\r\n2026-12,100.50' : '# Report', {
        status: 200,
        headers: {
          'Content-Type': body.format === 'csv' ? 'text/csv; charset=utf-8' : 'text/markdown; charset=utf-8',
          'Content-Disposition': `attachment; filename="export.${body.format === 'csv' ? 'csv' : 'md'}"`,
          'X-ABI-Export-Truncated': 'true',
          'X-ABI-Export-Row-Count': '1',
        },
      });
    }) as typeof fetch;

    renderWithProviders({});
    fireEvent.click(screen.getByRole('button', { name: /Export CSV/i }));

    await waitFor(() => {
      expect(screen.getByText(/truncated/i)).toBeInTheDocument();
    });
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: /Export Markdown/i }));
    await waitFor(() => {
      expect(URL.createObjectURL).toHaveBeenCalledTimes(2);
    });
  });

  it('surfaces structured 429 rate-limit error with retry seconds', async () => {
    globalThis.fetch = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          success: false,
          errorCode: 'RATE_LIMITED',
          message: 'Export rate limit exceeded',
          timestamp: '2026-12-31T12:00:00.000Z',
        }),
        { status: 429, headers: { 'Content-Type': 'application/json', 'Retry-After': '18' } },
      );
    }) as typeof fetch;

    renderWithProviders({});
    fireEvent.click(screen.getByRole('button', { name: /Export CSV/i }));

    await waitFor(() => {
      expect(screen.getByText(/18/)).toBeInTheDocument();
    });
  });
});
