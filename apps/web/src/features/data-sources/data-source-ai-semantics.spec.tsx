import type {
  AvailableModelCatalogResponse,
  DataSourceSummary,
  GenerateSemanticSuggestionsResponse,
  SemanticCatalogManageResponse,
} from '@abi/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setAppLocale } from '@/i18n';
import { DataSourceSemanticsTab } from './DataSourceSemanticsTab';

const DS_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const MODEL_ID = '11111111-1111-4111-8111-111111111111';
const USAGE_ID = '22222222-2222-4222-8222-222222222222';
const COL_DRAFT_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const TERM_DRAFT_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const NOW = '2026-12-31T15:00:00.000Z';

function jsonEnvelope<T>(data: T, status = 200) {
  return new Response(
    JSON.stringify({
      success: true,
      code: 0,
      data,
      timestamp: NOW,
    }),
    { status, headers: { 'Content-Type': 'application/json' } },
  );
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
      connectTimeoutMs: 5000,
      poolMax: 4,
    },
    hasPassword: true,
    readOnlyVerified: true,
    connectionVerificationStatus: 'verified',
    lastTestedAt: NOW,
    lastTestServerVersion: '18.0',
    lastTestErrorCode: null,
    lastSyncedAt: NOW,
    configVersion: 1,
    dialectAvailable: true,
    dialectUnavailableReasonCode: null,
    canManage: true,
    canUse: false,
    createdAt: NOW,
    updatedAt: NOW,
  };
}

function makeModels(): AvailableModelCatalogResponse {
  return {
    defaultModelId: MODEL_ID,
    items: [
      {
        id: MODEL_ID,
        providerId: '33333333-3333-4333-8333-333333333333',
        providerName: 'Local Mock',
        providerProtocol: 'openai_chat_completions',
        providerConfigVersion: 1,
        upstreamModelId: 'mock-gpt',
        displayName: 'Mock GPT',
        contextWindowTokens: 32768,
        maxOutputTokens: 4096,
        currency: 'CNY',
        inputPricePerMillion: '2.00',
        outputPricePerMillion: '8.00',
        cacheReadPricePerMillion: null,
        cacheWritePricePerMillion: null,
        toolCallingStatus: 'passed',
        usageStatus: 'passed',
        cancelStatus: 'passed',
        isDefault: true,
      },
    ],
  };
}

function makeCatalog(hasDrafts: boolean): SemanticCatalogManageResponse {
  return {
    dataSourceId: DS_ID,
    tables: [],
    columns: hasDrafts
      ? [
          {
            id: COL_DRAFT_ID,
            dataSourceId: DS_ID,
            database: 'abi_demo',
            schema: 'public',
            table: 'orders',
            column: 'order_no',
            displayName: '订单编号',
            description: 'AI 建议订单编号',
            aliases: ['单号'],
            semanticRole: 'identifier',
            unit: null,
            enumValues: [],
            status: 'draft',
            sourceOrigin: 'ai_suggested',
            confirmedBy: null,
            confirmedAt: null,
            createdAt: NOW,
            updatedAt: NOW,
            driftStatus: 'healthy',
          },
        ]
      : [],
    relations: [],
    terms: hasDrafts
      ? [
          {
            id: TERM_DRAFT_ID,
            dataSourceId: DS_ID,
            kind: 'metric',
            code: 'avg_order_value',
            name: '客单价',
            aliases: [],
            definition: '已完成订单平均金额',
            filterSql: "orders.status = 'completed'",
            aggregationSql: 'AVG(orders.total_amount)',
            referencedColumns: [],
            unit: '元',
            currencyNote: null,
            status: 'draft',
            sourceOrigin: 'ai_suggested',
            confirmedBy: null,
            confirmedAt: null,
            createdAt: NOW,
            updatedAt: NOW,
            driftStatus: 'healthy',
          },
        ]
      : [],
    warnings: [],
    summary: {
      tableCount: 0,
      columnCount: hasDrafts ? 1 : 0,
      relationCount: 0,
      termCount: 0,
      metricCount: hasDrafts ? 1 : 0,
      draftCount: hasDrafts ? 2 : 0,
      confirmedCount: 0,
      driftedCount: 0,
      unapprovedCount: 0,
    },
  };
}

describe('DataSourceSemanticsTab AI suggestion & draft review workflow', () => {
  beforeEach(async () => {
    await setAppLocale('zh-CN');
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('generates AI suggestions, edits a draft inline, batch confirms selected drafts, and rejects a draft', async () => {
    let hasDrafts = false;
    const calls: Array<{ method: string; url: string; body?: unknown }> = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? 'GET').toUpperCase();
      const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined;
      calls.push({ method, url, body });

      if (url.endsWith('/semantics/models')) {
        return jsonEnvelope(makeModels());
      }
      if (url.endsWith('/semantics/suggestions') && method === 'POST') {
        hasDrafts = true;
        const resp: GenerateSemanticSuggestionsResponse = {
          dataSourceId: DS_ID,
          modelId: MODEL_ID,
          usageId: USAGE_ID,
          usage: {
            usageAvailable: true,
            inputTokens: 800,
            outputTokens: 300,
            estimatedCost: '0.00400000',
            currency: 'CNY',
          },
          createdCount: 2,
          updatedDraftCount: 0,
          skippedConfirmedCount: 1,
          skippedManualDraftCount: 0,
          rejectedOutOfScopeCount: 1,
          created: { tables: 0, columns: 1, relations: 0, terms: 1 },
          updatedDrafts: { tables: 0, columns: 0, relations: 0, terms: 0 },
          entries: [
            { entryType: 'column', id: COL_DRAFT_ID },
            { entryType: 'term', id: TERM_DRAFT_ID },
          ],
        };
        return jsonEnvelope(resp);
      }
      if (url.endsWith('/semantics/columns') && method === 'PUT') {
        return jsonEnvelope(makeCatalog(true).columns[0]);
      }
      if (url.endsWith('/semantics/confirm') && method === 'POST') {
        return jsonEnvelope({
          dataSourceId: DS_ID,
          confirmedCount: 2,
          confirmedEntries: [
            { entryType: 'column', id: COL_DRAFT_ID },
            { entryType: 'term', id: TERM_DRAFT_ID },
          ],
        });
      }
      if (url.endsWith(`/semantics/terms/${TERM_DRAFT_ID}`) && method === 'DELETE') {
        return jsonEnvelope({ id: TERM_DRAFT_ID, deleted: true });
      }
      if (url.endsWith('/semantics') && method === 'GET') {
        return jsonEnvelope(makeCatalog(hasDrafts));
      }
      return new Response('not found', { status: 404 });
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const user = userEvent.setup();

    render(
      <QueryClientProvider client={queryClient}>
        <DataSourceSemanticsTab dataSource={makeDataSource()} />
      </QueryClientProvider>,
    );

    // Wait for model dropdown and trigger AI suggestion
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /AI 生成语义建议/ })).not.toBeDisabled();
    });
    await user.click(screen.getByRole('button', { name: /AI 生成语义建议/ }));

    // Summary banner & auto-switched Draft Review section show both generated AI drafts
    await waitFor(() => {
      expect(screen.getByText(/新增 2 项/)).toBeInTheDocument();
      expect(screen.getByText('订单编号')).toBeInTheDocument();
      expect(screen.getByText('客单价')).toBeInTheDocument();
    });

    // Inline edit the column draft while keeping status = 'draft'
    const editButtons = screen.getAllByRole('button', { name: /编辑微调/ });
    await user.click(editButtons[0]!);
    const displayInput = screen.getByDisplayValue('订单编号');
    await user.clear(displayInput);
    await user.type(displayInput, '业务订单号');
    await user.click(screen.getByRole('button', { name: '保存草稿' }));

    await waitFor(() => {
      const putCall = calls.find((c) => c.method === 'PUT' && c.url.endsWith('/semantics/columns'));
      expect(putCall?.body).toMatchObject({
        column: 'order_no',
        displayName: '业务订单号',
        status: 'draft',
      });
    });

    // Batch select all drafts and confirm
    await user.click(screen.getByRole('checkbox', { name: /全选草稿/ }));
    await user.click(screen.getByRole('button', { name: /批量确认所选 \(2\)/ }));

    await waitFor(() => {
      const confirmCall = calls.find(
        (c) => c.method === 'POST' && c.url.endsWith('/semantics/confirm'),
      );
      expect(confirmCall?.body).toEqual({
        entries: [
          { entryType: 'column', id: COL_DRAFT_ID },
          { entryType: 'term', id: TERM_DRAFT_ID },
        ],
      });
    });

    // Reject/delete a draft
    const rejectButtons = screen.getAllByRole('button', { name: /驳回删除/ });
    await user.click(rejectButtons[1]!);

    await waitFor(() => {
      expect(
        calls.some(
          (c) => c.method === 'DELETE' && c.url.endsWith(`/semantics/terms/${TERM_DRAFT_ID}`),
        ),
      ).toBe(true);
    });
  });
});
