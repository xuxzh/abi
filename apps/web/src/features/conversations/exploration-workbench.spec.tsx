import type {
  AnalysisPresentation,
  ConversationDetail,
  ConversationExplorationSummary,
  DataSourceSummary,
  ExplorationClarification,
  ExplorationQueryResultReadResponse,
  FunctionPermission,
} from '@abi/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setAppLocale } from '@/i18n';
import { WEB_I18N_RESOURCES } from '@/i18n/resources';
import { useAuthStore } from '@/stores/auth-store';
import { ConversationWorkbenchPage } from './ConversationWorkbenchPage';
import { useConversationStore } from './conversation-store';
import * as conversationsApi from './conversations-api';
import type {
  ExplorationPresentationActionContext,
  ExplorationTableActionContext,
} from './exploration-slots';
import * as taskSseClient from './task-sse-client';

const USER_ID = '00000000-0000-4000-8000-000000000010';
const CONV_ID = '11111111-1111-4111-8111-111111111111';
const TASK_ID = '22222222-2222-4222-8222-222222222222';
const MSG_USER_ID = '33333333-3333-4333-8333-333333333333';
const MSG_ASST_ID = '44444444-4444-4444-8444-444444444444';
const DS_1_ID = '55555555-5555-4555-8555-555555555555';
const DS_2_ID = '66666666-6666-4666-8666-666666666666';
const RES_ID = '77777777-7777-4777-8777-777777777777';
const PRES_ID = '88888888-8888-4888-8888-888888888888';
const CLAR_ID = '99999999-9999-4999-8999-999999999999';
const MODEL_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

const CONV_1: ConversationDetail = {
  id: CONV_ID,
  clientCreationId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  title: 'Sales exploration',
  status: 'active',
  lastActivityAt: '2026-12-31T08:00:00.000Z',
  createdAt: '2026-12-31T08:00:00.000Z',
  updatedAt: '2026-12-31T08:00:00.000Z',
};

const DS_1: DataSourceSummary = {
  id: DS_1_ID,
  name: 'Demo Postgres',
  dialect: 'postgresql',
  status: 'active',
  isDemo: true,
  egressPolicy: 'metadata_only',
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
  createdAt: '2026-12-31T00:00:00.000Z',
  updatedAt: '2026-12-31T00:00:00.000Z',
};

const DS_2: DataSourceSummary = {
  ...DS_1,
  id: DS_2_ID,
  name: 'Warehouse Analytics',
  isDemo: false,
  egressPolicy: 'controlled_aggregate',
};

const COMPLEX_PRESENTATION: AnalysisPresentation = {
  id: PRES_ID,
  conversationId: CONV_ID,
  taskId: TASK_ID,
  title: 'Monthly Valid Sales',
  periodLabel: '2026-10 ~ 2026-11',
  caveats: ['Only completed orders included.'],
  disclosures: {
    dataSourceIds: [DS_1_ID],
    appliedMetricCodes: ['valid_sales'],
    notes: 'Split by currency.',
  },
  validatedResultIds: [RES_ID],
  createdAt: '2026-12-31T08:01:00.000Z',
  blocks: [
    {
      type: 'kpi_cards',
      id: 'kpis',
      title: 'Headline KPIs',
      items: [
        {
          id: 'kpi-rev',
          label: 'Total Valid Sales',
          resultId: RES_ID,
          column: 'revenue',
          format: 'decimal',
          unit: 'CNY',
        },
      ],
    },
    {
      type: 'table',
      id: 'tbl',
      title: 'Monthly Breakdown',
      resultId: RES_ID,
      columns: [
        { column: 'month', label: 'Month' },
        { column: 'currency', label: 'Currency' },
        { column: 'revenue', label: 'Revenue', format: 'decimal' },
      ],
    },
    {
      type: 'chart',
      id: 'chart-1',
      title: 'Sales Trend',
      resultId: RES_ID,
      chartType: 'bar',
      xColumn: 'month',
      groupByColumn: 'currency',
      series: [{ column: 'revenue', label: 'Revenue' }],
    },
  ],
};

const AVAILABLE_RESULT: ExplorationQueryResultReadResponse = {
  availability: 'available',
  result: {
    id: RES_ID,
    conversationId: CONV_ID,
    taskId: TASK_ID,
    dataSourceId: DS_1_ID,
    dataSourceName: 'Demo Postgres',
    dialect: 'postgresql',
    sqlText: "SELECT month, currency, SUM(total_amount) AS revenue FROM orders WHERE status = 'completed' GROUP BY 1, 2",
    sqlFingerprint: 'b'.repeat(64),
    paramNames: [],
    referencedColumns: [],
    columns: [
      { name: 'month', logicalType: 'string' },
      { name: 'currency', logicalType: 'string' },
      { name: 'revenue', logicalType: 'decimal' },
    ],
    rowCount: 2,
    rowsByteSize: 100,
    truncated: true,
    truncationReason: 'row_limit',
    durationMs: 42,
    egressPolicyApplied: 'metadata_only',
    egressDecision: 'metadata_only',
    rowsPurgedAt: null,
    expiresAt: '2027-01-07T08:00:00.000Z',
    createdAt: '2026-12-31T08:01:00.000Z',
  },
  rows: [
    ['2026-10', 'CNY', '12345678901234567890.1234'],
    ['2026-11', 'CNY', '9000.00'],
  ],
};

const REDACTED_RESULT: ExplorationQueryResultReadResponse = {
  availability: 'redacted',
  reason: 'permission_denied',
  messageKey: 'exploration.resultUnavailable.permissionDenied',
  result: {
    id: RES_ID,
    conversationId: CONV_ID,
    taskId: TASK_ID,
    dataSourceId: DS_1_ID,
    dataSourceName: 'Demo Postgres',
    dialect: 'postgresql',
    sqlText: null,
    sqlFingerprint: 'b'.repeat(64),
    rowCount: 2,
    truncated: false,
    truncationReason: null,
    durationMs: 42,
    egressPolicyApplied: 'metadata_only',
    egressDecision: 'metadata_only',
    rowsPurgedAt: null,
    expiresAt: '2027-01-07T08:00:00.000Z',
    createdAt: '2026-12-31T08:01:00.000Z',
  },
};

const OPEN_CLARIFICATION: ExplorationClarification = {
  id: CLAR_ID,
  conversationId: CONV_ID,
  taskId: TASK_ID,
  question: 'Which order status counts as valid sales?',
  ambiguityTags: ['metric_scope', 'currency'],
  options: [
    { id: 'completed_only', label: 'Completed orders only', description: 'Exclude cancelled' },
    { id: 'all_orders', label: 'All orders' },
  ],
  allowFreeText: true,
  contextSummary: 'Multiple order statuses found.',
  status: 'open',
  answeredByTaskId: null,
  responsePayload: null,
  answeredAt: null,
  createdAt: '2026-12-31T08:01:00.000Z',
  updatedAt: '2026-12-31T08:01:00.000Z',
};

function okEnvelope(data: unknown) {
  return new Response(
    JSON.stringify({
      success: true,
      code: 0,
      data,
      timestamp: '2026-12-31T08:01:00.000Z',
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
}

function setAuthPermissions(permissions: readonly FunctionPermission[]) {
  useAuthStore.setState({
    status: 'authenticated',
    accessToken: 'test-token',
    sessionId: 'sess-1',
    sessionGeneration: 1,
    user: {
      id: USER_ID,
      username: 'analyst',
      displayName: 'Analyst',
      email: null,
      locale: 'en',
      status: 'active',
      roles: [
        {
          id: 'c1000000-0000-4000-8000-000000000001',
          code: 'analyst',
          name: 'Analyst',
          isBuiltin: false,
        },
      ],
      permissions: [...permissions],
    },
  });
}

function renderWorkbench(
  initialPath: string,
  extraProps?: {
    readonly renderPresentationActions?: (ctx: ExplorationPresentationActionContext) => React.ReactNode;
    readonly renderTableActions?: (ctx: ExplorationTableActionContext) => React.ReactNode;
  },
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const rootRoute = createRootRoute();
  const wsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/workspace',
    component: () => <ConversationWorkbenchPage {...extraProps} />,
  });
  const convRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/workspace/$conversationId',
    component: function Wrapper() {
      const { conversationId } = convRoute.useParams();
      return <ConversationWorkbenchPage conversationId={conversationId} {...extraProps} />;
    },
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([wsRoute, convRoute]),
    history: createMemoryHistory({ initialEntries: [initialPath] }),
  });
  return {
    queryClient,
    router,
    ...render(
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    ),
  };
}

describe('Exploration workbench (M4-8 #47)', () => {
  let summaryResponse: ConversationExplorationSummary;
  let resultResponse: ExplorationQueryResultReadResponse;
  let authorizedSources: DataSourceSummary[];
  let postedTaskBodies: Array<Record<string, unknown>>;
  let deletedContextCalls: number;
  let dismissedClarificationIds: string[];
  let cancelCalls: string[];

  beforeEach(async () => {
    await setAppLocale('en');
    useConversationStore.getState().reset();
    setAuthPermissions(['chat.use', 'data_source.use']);

    authorizedSources = [DS_1, DS_2];
    summaryResponse = {
      conversationId: CONV_ID,
      activeDataSourceMode: 'none',
      activeDataSourceId: null,
      confirmedContext: {},
      results: [],
      presentations: [],
      clarifications: [],
    };
    resultResponse = AVAILABLE_RESULT;
    postedTaskBodies = [];
    deletedContextCalls = 0;
    dismissedClarificationIds = [];
    cancelCalls = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? 'GET').toUpperCase();

      if (url.startsWith('/api/v1/data-sources?')) {
        return okEnvelope({
          items: authorizedSources,
          total: authorizedSources.length,
          page: 1,
          pageSize: 200,
        });
      }
      if (url === '/api/v1/models/available') {
        return okEnvelope({
          items: [
            {
              id: MODEL_ID,
              providerId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
              providerName: 'Mock OpenAI',
              providerProtocol: 'openai_chat_completions',
              providerConfigVersion: 1,
              upstreamModelId: 'gpt-4o-mini',
              displayName: 'Mock GPT',
              contextWindow: 128000,
              maxOutputTokens: 4096,
              currency: 'USD',
              isDefault: true,
              chatReady: true,
              status: 'active',
            },
          ],
          defaultModelId: MODEL_ID,
        });
      }
      if (url === '/api/v1/skills') {
        return okEnvelope({ items: [] });
      }
      if (url.startsWith('/api/v1/conversations?')) {
        return okEnvelope({ items: [CONV_1], total: 1, page: 1, pageSize: 50 });
      }
      if (url === `/api/v1/conversations/${CONV_ID}`) {
        return okEnvelope(CONV_1);
      }
      if (url === `/api/v1/conversations/${CONV_ID}/messages`) {
        return okEnvelope({
          conversationId: CONV_ID,
          messages: [
            {
              id: MSG_USER_ID,
              taskId: TASK_ID,
              role: 'user',
              status: 'completed',
              content: 'Show monthly valid sales',
              createdAt: '2026-12-31T08:00:00.000Z',
              updatedAt: '2026-12-31T08:00:00.000Z',
            },
            {
              id: MSG_ASST_ID,
              taskId: TASK_ID,
              role: 'assistant',
              status: 'completed',
              content: 'Here is the analysis.',
              createdAt: '2026-12-31T08:01:00.000Z',
              updatedAt: '2026-12-31T08:01:00.000Z',
            },
          ],
          tasks: [
            {
              id: TASK_ID,
              clientRequestId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
              action: 'send',
              status: 'succeeded',
              reasonCode: null,
              terminationCategory: 'normal',
              modelId: MODEL_ID,
              modelDisplayName: 'Mock GPT',
              providerName: 'Mock OpenAI',
              modelCallsUsed: 2,
              durationMs: 120,
              errorCode: null,
              errorMessageKey: null,
              usage: {
                usageAvailable: true,
                inputTokens: 100,
                outputTokens: 50,
                cacheReadTokens: 0,
                cacheWriteTokens: 0,
                currency: 'USD',
                estimatedCost: '0.00100000',
              },
              acceptedAt: '2026-12-31T08:00:00.000Z',
              startedAt: '2026-12-31T08:00:01.000Z',
              finishedAt: '2026-12-31T08:01:00.000Z',
            },
          ],
        });
      }
      if (url === `/api/v1/conversations/${CONV_ID}/exploration`) {
        return okEnvelope(summaryResponse);
      }
      if (url === `/api/v1/exploration/results/${RES_ID}`) {
        return okEnvelope(resultResponse);
      }
      if (
        url === `/api/v1/conversations/${CONV_ID}/exploration/confirmed-context` &&
        method === 'DELETE'
      ) {
        deletedContextCalls += 1;
        summaryResponse = { ...summaryResponse, confirmedContext: {} };
        return okEnvelope({
          conversationId: CONV_ID,
          confirmedContext: {},
          cleared: true,
        });
      }
      const dismissMatch = url.match(
        new RegExp(`^/api/v1/conversations/${CONV_ID}/exploration/clarifications/([^/]+)/dismiss$`),
      );
      if (dismissMatch && method === 'POST') {
        const clarId = decodeURIComponent(dismissMatch[1]!);
        dismissedClarificationIds.push(clarId);
        return okEnvelope({ ...OPEN_CLARIFICATION, id: clarId, status: 'dismissed' });
      }
      if (url === `/api/v1/conversations/${CONV_ID}/tasks` && method === 'POST') {
        const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        postedTaskBodies.push(body);
        return okEnvelope({
          receipt: {
            conversationId: CONV_ID,
            clientRequestId: String(body.clientRequestId),
            taskId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
            acceptedAt: '2026-12-31T08:02:00.000Z',
            status: 'accepted',
            action: 'send',
            reasonCode: null,
          },
          replayed: false,
        });
      }
      if (url.endsWith('/cancel') && method === 'POST') {
        cancelCalls.push(url);
        return okEnvelope({
          conversationId: CONV_ID,
          taskId: TASK_ID,
          status: 'cancelling',
          previousStatus: 'running',
          acceptedCancel: true,
          reasonCode: 'user_cancelled',
          terminationCategory: 'user_cancel',
          cancellingAt: '2026-12-31T08:02:00.000Z',
          finishedAt: null,
        });
      }
      throw new Error(`Unexpected fetch: ${method} ${url}`);
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    useConversationStore.getState().reset();
  });

  it('hides data source scope selector for users without data_source.use', async () => {
    setAuthPermissions(['chat.use']);
    renderWorkbench(`/workspace/${CONV_ID}`);
    await screen.findByText('Here is the analysis.');
    expect(screen.queryByLabelText('Data source scope')).not.toBeInTheDocument();
  });

  it('supports switching across none / single / authorized_all and submits dataSourceScope', async () => {
    renderWorkbench(`/workspace/${CONV_ID}`);
    const modeSelect = (await screen.findByLabelText('Data source scope')) as HTMLSelectElement;
    expect(modeSelect.value).toBe('none');

    // Switch to single -> source picker appears defaulting to first authorized source
    fireEvent.change(modeSelect, { target: { value: 'single' } });
    const sourceSelect = (await screen.findByLabelText('Select data source')) as HTMLSelectElement;
    expect(sourceSelect.value).toBe(DS_1_ID);

    fireEvent.change(sourceSelect, { target: { value: DS_2_ID } });
    fireEvent.change(screen.getByLabelText('Message draft'), {
      target: { value: 'Analyze revenue by month' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));

    await waitFor(() => {
      expect(postedTaskBodies.length).toBe(1);
    });
    expect(postedTaskBodies[0]?.dataSourceScope).toEqual({
      mode: 'single',
      dataSourceId: DS_2_ID,
    });

    // Switch to authorized_all
    fireEvent.change(modeSelect, { target: { value: 'authorized_all' } });
    fireEvent.change(screen.getByLabelText('Message draft'), {
      target: { value: 'List my sources' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));

    await waitFor(() => {
      expect(postedTaskBodies.length).toBe(2);
    });
    expect(postedTaskBodies[1]?.dataSourceScope).toEqual({ mode: 'authorized_all' });
  });

  it('displays and clears confirmed context via DELETE endpoint', async () => {
    summaryResponse = {
      ...summaryResponse,
      activeDataSourceMode: 'single',
      activeDataSourceId: DS_1_ID,
      confirmedContext: {
        appliedMetricCodes: ['valid_sales'],
        preferredCurrency: 'CNY',
        timeRangeNote: '2026 H2',
      },
    };

    renderWorkbench(`/workspace/${CONV_ID}`);
    const bar = await screen.findByTestId('confirmed-context-bar');
    fireEvent.click(within(bar).getByRole('button', { name: /View 3 confirmed item/ }));
    expect(within(bar).getByText('valid_sales')).toBeInTheDocument();
    expect(within(bar).getByText('CNY')).toBeInTheDocument();
    expect(within(bar).getByText('2026 H2')).toBeInTheDocument();

    fireEvent.click(within(bar).getByRole('button', { name: 'Clear confirmed context' }));
    await waitFor(() => {
      expect(deletedContextCalls).toBe(1);
    });
    await waitFor(() => {
      expect(screen.queryByTestId('confirmed-context-bar')).not.toBeInTheDocument();
    });
  });

  it('renders structured clarification card supporting option selection, free text, submit, and skip', async () => {
    summaryResponse = {
      ...summaryResponse,
      activeDataSourceMode: 'single',
      activeDataSourceId: DS_1_ID,
      clarifications: [OPEN_CLARIFICATION],
    };

    renderWorkbench(`/workspace/${CONV_ID}`);
    const card = await screen.findByTestId('exploration-clarification-card');
    expect(within(card).getByText('Which order status counts as valid sales?')).toBeInTheDocument();

    fireEvent.click(within(card).getByRole('button', { name: /Completed orders only/ }));
    fireEvent.change(
      within(card).getByPlaceholderText('Specify time range, currency, or metric definition…'),
      { target: { value: 'Split CNY and USD' } },
    );
    fireEvent.click(within(card).getByRole('button', { name: 'Confirm & continue' }));

    await waitFor(() => {
      expect(postedTaskBodies.length).toBe(1);
    });
    expect(postedTaskBodies[0]?.clarificationResponse).toEqual({
      clarificationId: CLAR_ID,
      selectedOptionIds: ['completed_only'],
      freeText: 'Split CNY and USD',
    });
    expect(postedTaskBodies[0]?.dataSourceScope).toEqual({
      mode: 'single',
      dataSourceId: DS_1_ID,
    });

    // Skip button hides the open card, persists dismiss via API, and focuses the composer input
    fireEvent.click(within(card).getByRole('button', { name: 'Ignore & ask something else' }));
    expect(screen.queryByTestId('exploration-clarification-card')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Message draft')).toHaveFocus();
    await waitFor(() => {
      expect(dismissedClarificationIds).toEqual([OPEN_CLARIFICATION.id]);
    });
  });

  it('expands complex presentation into resizable right workspace with exact decimals, disclosures, and #48 action slots', async () => {
    summaryResponse = {
      ...summaryResponse,
      activeDataSourceMode: 'single',
      activeDataSourceId: DS_1_ID,
      presentations: [COMPLEX_PRESENTATION],
    };

    renderWorkbench(`/workspace/${CONV_ID}`, {
      renderPresentationActions: ({ presentation }) => (
        <button type="button" data-testid="slot-export-md">
          Export MD ({presentation.title})
        </button>
      ),
      renderTableActions: ({ resultId, rowCount }) => (
        <button type="button" data-testid="slot-export-csv">
          Export CSV ({resultId.slice(0, 8)}:{rowCount})
        </button>
      ),
    });

    const inlineCard = await screen.findByTestId('inline-presentation-card');
    expect(within(inlineCard).getByText('Monthly Valid Sales')).toBeInTheDocument();
    expect(within(inlineCard).getByText('2026-10 ~ 2026-11')).toBeInTheDocument();
    expect(within(inlineCard).getByText('valid_sales')).toBeInTheDocument();
    expect(within(inlineCard).getByTestId('slot-export-md')).toBeInTheDocument();

    // Expand SQL in disclosure footer
    fireEvent.click(await within(inlineCard).findByRole('button', { name: /Show SQL/ }));
    expect(await within(inlineCard).findByText(/SELECT month, currency/)).toBeInTheDocument();
    expect(
      within(inlineCard).getByText(/Results were truncated at the stored row limit/),
    ).toBeInTheDocument();
    expect(within(inlineCard).getByText(/correlation does not imply causation/i)).toBeInTheDocument();

    // Expand right-side workspace
    fireEvent.click(within(inlineCard).getByRole('button', { name: 'Open in workspace' }));
    const workspace = await screen.findByTestId('analysis-workspace-panel');
    expect(await within(workspace).findByTestId('exploration-kpi-card')).toBeInTheDocument();
    expect(within(workspace).getAllByText(/12,345,678,901,234,567,890\.1234/).length).toBeGreaterThanOrEqual(1);
    expect(within(workspace).getByTestId('slot-export-csv')).toHaveTextContent('Export CSV (77777777:2)');
    expect(within(workspace).getByTestId('exploration-chart')).toHaveAttribute('data-chart-type', 'bar');

    // Keyboard resize handle
    const separator = within(workspace).getByRole('separator', {
      name: 'Resize analysis workspace width',
    });
    const before = Number(separator.getAttribute('aria-valuenow'));
    fireEvent.keyDown(separator, { key: 'ArrowLeft' });
    expect(Number(separator.getAttribute('aria-valuenow'))).toBe(before + 32);

    // Close workspace
    fireEvent.click(within(workspace).getByRole('button', { name: 'Close analysis workspace' }));
    expect(screen.queryByTestId('analysis-workspace-panel')).not.toBeInTheDocument();
  });

  it('shows redacted placeholder when result re-read returns redacted due to permission revocation', async () => {
    summaryResponse = {
      ...summaryResponse,
      activeDataSourceMode: 'single',
      activeDataSourceId: DS_1_ID,
      presentations: [
        {
          ...COMPLEX_PRESENTATION,
          blocks: [COMPLEX_PRESENTATION.blocks[1]!],
        },
      ],
    };
    resultResponse = REDACTED_RESULT;

    renderWorkbench(`/workspace/${CONV_ID}`);
    const redacted = await screen.findByTestId('exploration-result-redacted');
    expect(redacted).toHaveAttribute('data-redacted-reason', 'permission_denied');
    expect(within(redacted).getByText(/no longer have access to this data source/i)).toBeInTheDocument();
    expect(screen.queryByText(/SELECT month/)).not.toBeInTheDocument();
  });

  it('handles live exploration SSE events and active task cancellation', async () => {
    let capturedOnEvent: ((evt: unknown) => void) | null = null;
    vi.spyOn(taskSseClient, 'subscribeToTaskEvents').mockImplementation((opts) => {
      capturedOnEvent = opts.onEvent as (evt: unknown) => void;
      return {
        subscriptionId: 1,
        close: vi.fn(),
        reconnect: vi.fn(),
        getLastSeq: () => 0,
      };
    });

    vi.spyOn(conversationsApi, 'fetchConversationMessages').mockResolvedValue({
      conversationId: CONV_ID,
      messages: [
        {
          id: MSG_USER_ID,
          taskId: TASK_ID,
          role: 'user',
          status: 'completed',
          content: 'Analyze sales',
          createdAt: '2026-12-31T08:00:00.000Z',
          updatedAt: '2026-12-31T08:00:00.000Z',
        },
        {
          id: MSG_ASST_ID,
          taskId: TASK_ID,
          role: 'assistant',
          status: 'streaming',
          content: '',
          coveredEventSeq: 0,
          createdAt: '2026-12-31T08:00:01.000Z',
          updatedAt: '2026-12-31T08:00:01.000Z',
        },
      ],
      tasks: [
        {
          id: TASK_ID,
          clientRequestId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
          action: 'send',
          status: 'running',
          reasonCode: null,
          terminationCategory: null,
          modelId: MODEL_ID,
          modelDisplayName: 'Mock GPT',
          providerName: 'Mock OpenAI',
          modelCallsUsed: 1,
          durationMs: null,
          errorCode: null,
          errorMessageKey: null,
          usage: {
            usageAvailable: false,
            inputTokens: null,
            outputTokens: null,
            cacheReadTokens: null,
            cacheWriteTokens: null,
            currency: null,
            estimatedCost: null,
          },
          acceptedAt: '2026-12-31T08:00:00.000Z',
          startedAt: '2026-12-31T08:00:01.000Z',
          finishedAt: null,
        },
      ],
    });

    renderWorkbench(`/workspace/${CONV_ID}`);
    await waitFor(() => {
      expect(capturedOnEvent).not.toBeNull();
    });

    act(() => {
      capturedOnEvent?.({
        v: 1,
        event: 'exploration.query_executed',
        conversationId: CONV_ID,
        taskId: TASK_ID,
        seq: 1,
        at: '2026-12-31T08:00:02.000Z',
        payload: {
          resultId: RES_ID,
          dataSourceId: DS_1_ID,
          rowCount: 12,
          truncated: false,
          durationMs: 37,
          egressPolicy: 'metadata_only',
          egressDecision: 'metadata_only',
          sqlFingerprint: 'c'.repeat(64),
        },
      });
    });
    expect(await screen.findByText('Read-only query executed (12 rows, 37 ms)')).toBeInTheDocument();

    act(() => {
      capturedOnEvent?.({
        v: 1,
        event: 'exploration.presentation_ready',
        conversationId: CONV_ID,
        taskId: TASK_ID,
        seq: 2,
        at: '2026-12-31T08:00:03.000Z',
        payload: {
          presentationId: PRES_ID,
          title: 'Monthly Valid Sales',
          blockTypes: ['kpi_cards', 'table', 'chart'],
          blockCount: 3,
        },
      });
    });
    expect(await screen.findByText('Presentation ready: Monthly Valid Sales')).toBeInTheDocument();

    act(() => {
      capturedOnEvent?.({
        v: 1,
        event: 'exploration.clarification_requested',
        conversationId: CONV_ID,
        taskId: TASK_ID,
        seq: 3,
        at: '2026-12-31T08:00:04.000Z',
        payload: {
          clarificationId: CLAR_ID,
          question: 'Which currency?',
          ambiguityTags: ['currency'],
          options: [],
          allowFreeText: true,
        },
      });
    });
    expect(await screen.findByText('Waiting for clarification')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Cancel task' }));
    await waitFor(() => {
      expect(cancelCalls.some((u) => u.endsWith(`/tasks/${TASK_ID}/cancel`))).toBe(true);
    });
  });

  it('keeps zh-CN and en conversations i18n keys completely aligned', () => {
    const zhKeys = Object.keys(WEB_I18N_RESOURCES['zh-CN'].conversations).sort();
    const enKeys = Object.keys(WEB_I18N_RESOURCES.en.conversations).sort();
    expect(zhKeys).toEqual(enKeys);
  });

  it('shows warning when previously active data source is revoked or missing', async () => {
    authorizedSources = [DS_2];
    summaryResponse = {
      ...summaryResponse,
      activeDataSourceMode: 'single',
      activeDataSourceId: DS_1_ID,
    };

    renderWorkbench(`/workspace/${CONV_ID}`);
    expect(
      await screen.findByText(/previously selected data source is inactive or no longer accessible/i),
    ).toBeInTheDocument();
  });
});
