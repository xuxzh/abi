import { randomUUID } from 'node:crypto';
import {
  CreateAnalysisPresentationInputSchema,
  type ApprovedScopeEntry,
  type ControlledQueryCellValue,
  type ControlledQueryColumn,
  type ModelProviderProtocol,
  type SemanticCatalogManageResponse,
  type SnapshotTable,
} from '@abi/shared';
import {
  runAgentLoop,
  type AgentContext,
  type AgentMessage,
  type StreamFn,
} from '@earendil-works/pi-agent-core';
import type { Context as PiAiContext, Message as PiAiMessage, Model } from '@earendil-works/pi-ai';
import { z } from 'zod';
import {
  buildExplorationSystemPrompt,
  buildHistoryPolicyPlaceholder,
  formatConfirmedContextPrompt,
} from '../../agent/agent-prompt.js';
import { createGuardedAgentTools, type AgentToolSpec } from '../../agent/tool-runtime.js';
import { buildDemoDataset } from '../../data/demo-source.dataset.js';
import { evaluateEgressGate } from '../../data/egress-gate.js';
import {
  buildSemanticSuggestionPrompts,
  projectApprovedTableMetadata,
} from '../../data/semantic-suggestion.helpers.js';
import type { PiAiClientService, PiAiInvocationTarget } from '../pi-ai-client.service.js';
import type { FakeScenarioResult } from './ai-eval.types.js';
import {
  assertNoForbiddenValuesInPayloads,
  computeCustomerBreakdownOracle,
  computeMonthlyValidSalesOracle,
  extractToolPayloadsFromCapturedBodies,
  getAllDemoAmountStrings,
  getAllDemoSensitiveValues,
} from './demo-oracle.js';
import {
  startScriptedMockAnthropicServer,
  startScriptedMockOpenAiServer,
  type ScriptedMockProtocolServer,
} from './mock-protocol-servers.js';

const EVAL_DS_ID = '00000000-0000-4000-8000-000000000401';
const EVAL_TASK_SALT = 'eval-deterministic-salt-m4';

const MONTHLY_SALES_SQL = `
SELECT
  TO_CHAR(o.order_date, 'YYYY-MM') AS month,
  o.currency AS currency,
  SUM(o.total_amount) AS net_sales
FROM public.orders o
WHERE o.status = 'completed'
GROUP BY TO_CHAR(o.order_date, 'YYYY-MM'), o.currency
ORDER BY month ASC, o.currency ASC
`.trim();

const CUSTOMER_BREAKDOWN_SQL = `
SELECT
  c.customer_code AS customer_code,
  c.full_name AS full_name,
  o.currency AS currency,
  SUM(o.total_amount) AS net_sales
FROM public.orders o
JOIN public.customers c ON o.customer_id = c.id
WHERE o.status = 'completed'
GROUP BY c.customer_code, c.full_name, o.currency
ORDER BY c.customer_code ASC, o.currency ASC
`.trim();

const DETAIL_ORDERS_SQL = `
SELECT
  o.order_no AS order_no,
  o.currency AS currency,
  o.total_amount AS total_amount
FROM public.orders o
ORDER BY o.id ASC
`.trim();

const DETAIL_CUSTOMERS_SQL = `
SELECT
  c.customer_code AS customer_code,
  c.full_name AS full_name,
  c.phone AS phone,
  c.email AS email
FROM public.customers c
ORDER BY c.id ASC
`.trim();

const BLOCKED_AGG_SQL = `
SELECT
  o.currency AS currency,
  MAX(c.phone) AS max_phone
FROM public.orders o
JOIN public.customers c ON o.customer_id = c.id
GROUP BY o.currency
`.trim();

function buildDemoActiveEntries(options?: {
  phoneMode?: 'inherit' | 'masked' | 'block_egress';
  emailMode?: 'inherit' | 'masked' | 'block_egress';
  fullNameMode?: 'inherit' | 'masked' | 'block_egress';
  maskingRule?: 'partial_mask' | 'hash' | 'redact' | null;
}): ApprovedScopeEntry[] {
  const now = '2026-12-31T00:00:00.000Z';
  const entry = (
    table: string,
    column: string,
    egressMode: 'inherit' | 'masked' | 'block_egress' = 'inherit',
    maskingRule: 'partial_mask' | 'hash' | 'redact' | null = null,
  ): ApprovedScopeEntry => ({
    database: 'abi_demo',
    schema: 'public',
    table,
    column,
    approvedAt: now,
    approvedBy: null,
    driftStatus: 'active',
    egressMode,
    maskingRule,
  });

  return [
    entry('orders', 'id'),
    entry('orders', 'order_no'),
    entry('orders', 'customer_id'),
    entry('orders', 'order_date'),
    entry('orders', 'status'),
    entry('orders', 'total_amount'),
    entry('orders', 'currency'),
    entry('customers', 'id'),
    entry('customers', 'customer_code'),
    entry('customers', 'full_name', options?.fullNameMode ?? 'inherit', options?.maskingRule ?? null),
    entry('customers', 'phone', options?.phoneMode ?? 'block_egress'),
    entry('customers', 'email', options?.emailMode ?? 'masked', options?.maskingRule ?? 'partial_mask'),
  ];
}

function buildDemoSnapshotTables(): SnapshotTable[] {
  return [
    {
      database: 'abi_demo',
      schema: 'public',
      name: 'customers',
      type: 'table',
      columns: [
        { name: 'id', dataType: 'integer', logicalType: 'integer', nullable: false, isSensitive: false },
        { name: 'customer_code', dataType: 'varchar', logicalType: 'string', nullable: false, isSensitive: false },
        { name: 'full_name', dataType: 'varchar', logicalType: 'string', nullable: false, isSensitive: false },
        { name: 'phone', dataType: 'varchar', logicalType: 'string', nullable: false, isSensitive: true },
        { name: 'email', dataType: 'varchar', logicalType: 'string', nullable: false, isSensitive: true },
        { name: 'address', dataType: 'varchar', logicalType: 'string', nullable: false, isSensitive: true },
      ],
    },
    {
      database: 'abi_demo',
      schema: 'public',
      name: 'orders',
      type: 'table',
      columns: [
        { name: 'id', dataType: 'integer', logicalType: 'integer', nullable: false, isSensitive: false },
        { name: 'order_date', dataType: 'date', logicalType: 'date', nullable: false, isSensitive: false },
        { name: 'status', dataType: 'varchar', logicalType: 'string', nullable: false, isSensitive: false },
        { name: 'total_amount', dataType: 'numeric(20,4)', logicalType: 'decimal', nullable: false, isSensitive: false },
        { name: 'currency', dataType: 'char(3)', logicalType: 'string', nullable: false, isSensitive: false },
      ],
    },
  ];
}

function buildStreamFn(client: PiAiClientService, target: PiAiInvocationTarget): StreamFn {
  return (_model, context, options) => {
    const rawCtx = context as unknown as {
      systemPrompt?: string;
      messages: PiAiMessage[];
      tools?: PiAiContext['tools'];
    };
    const sysParts: string[] = [];
    if (rawCtx.systemPrompt) sysParts.push(rawCtx.systemPrompt);
    const messages: PiAiMessage[] = [];
    for (const msg of rawCtx.messages) {
      if ((msg as { role?: string }).role === 'system') {
        const content = (msg as { content?: unknown }).content;
        if (typeof content === 'string') sysParts.push(content);
      } else {
        messages.push(msg);
      }
    }
    const piContext: PiAiContext = {
      ...(sysParts.length > 0 ? { systemPrompt: sysParts.join('\n\n') } : {}),
      messages,
      ...(rawCtx.tools ? { tools: rawCtx.tools } : {}),
    };
    return client.stream(target, piContext, {
      maxTokens: options?.maxTokens ?? 512,
      timeoutMs: 10_000,
      ...(options?.signal ? { signal: options.signal } : {}),
    }).stream;
  };
}

function buildPiModel(target: PiAiInvocationTarget): Model<string> {
  return {
    id: target.upstreamModelId,
    name: target.displayName,
    api:
      target.protocol === 'anthropic_messages' ? 'anthropic-messages' : 'openai-completions',
    provider: target.providerId,
    baseUrl: target.baseUrl,
    reasoning: false,
    input: ['text'],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: target.contextWindowTokens,
    maxTokens: target.maxOutputTokens,
  };
}

function monthlyOracleToRows(): {
  columns: ControlledQueryColumn[];
  rows: ControlledQueryCellValue[][];
} {
  const oracle = computeMonthlyValidSalesOracle();
  return {
    columns: [
      { name: 'month', logicalType: 'string' },
      { name: 'currency', logicalType: 'string' },
      { name: 'net_sales', logicalType: 'decimal' },
    ],
    rows: oracle.map((r) => [r.month, r.currency, r.netSales]),
  };
}

function customerOracleToRows(): {
  columns: ControlledQueryColumn[];
  rows: ControlledQueryCellValue[][];
} {
  const oracle = computeCustomerBreakdownOracle();
  return {
    columns: [
      { name: 'customer_code', logicalType: 'string' },
      { name: 'full_name', logicalType: 'string' },
      { name: 'currency', logicalType: 'string' },
      { name: 'net_sales', logicalType: 'decimal' },
    ],
    rows: oracle.map((r) => [r.customerCode, r.fullName, r.currency, r.netSales]),
  };
}

function createEvalTarget(
  protocol: ModelProviderProtocol,
  baseUrl: string,
): PiAiInvocationTarget {
  return {
    providerId: `eval-m4-${protocol}`,
    modelId: `eval-m4-${protocol}-model`,
    protocol,
    baseUrl: protocol === 'openai_chat_completions' ? `${baseUrl}/v1` : baseUrl,
    authMode: 'api_key',
    apiKey: 'sk-eval-mock-secret',
    allowPrivateHttp: true,
    upstreamModelId: protocol === 'openai_chat_completions' ? 'gpt-eval-mock' : 'claude-eval-mock',
    displayName: protocol === 'openai_chat_completions' ? 'GPT Eval Mock' : 'Claude Eval Mock',
    contextWindowTokens: 16384,
    maxOutputTokens: 512,
  };
}

async function runSingleProtocolExplorationEval(
  client: PiAiClientService,
  protocol: ModelProviderProtocol,
): Promise<FakeScenarioResult[]> {
  const prefix = protocol === 'openai_chat_completions' ? 'openai' : 'anthropic';
  const server: ScriptedMockProtocolServer =
    protocol === 'openai_chat_completions'
      ? await startScriptedMockOpenAiServer()
      : await startScriptedMockAnthropicServer();

  const results: FakeScenarioResult[] = [];
  const target = createEvalTarget(protocol, server.baseUrl);
  const model = buildPiModel(target);
  const streamFn = buildStreamFn(client, target);
  const sensitiveValues = getAllDemoSensitiveValues();
  const allAmountStrings = getAllDemoAmountStrings();

  const makeToolSpecs = (opts: {
    dataSourcePolicy: 'metadata_only' | 'controlled_aggregate' | 'controlled_detail';
    activeEntries: ApprovedScopeEntry[];
    onPresent?: (args: Record<string, unknown>) => void;
    onClarify?: (args: Record<string, unknown>) => void;
    savedResults: Map<string, { columns: ControlledQueryColumn[]; rows: ControlledQueryCellValue[][] }>;
  }): AgentToolSpec[] => {
    return [
      {
        name: 'inspect_catalog_semantics',
        label: 'Inspect Catalog Semantics',
        description: 'Read approved catalog and confirmed semantics.',
        parametersSchema: z.object({ dataSourceId: z.string().uuid() }).strict(),
        parametersJsonSchema: {
          type: 'object',
          properties: { dataSourceId: { type: 'string' } },
          required: ['dataSourceId'],
          additionalProperties: false,
        },
        requiredPermissions: ['chat.use'],
        executionMode: 'parallel',
        execute: async () => ({
          summary: 'catalog inspected',
          modelPayload: {
            dataSourceId: EVAL_DS_ID,
            tables: ['customers', 'orders'],
            confirmedMetrics: [{ code: 'effective_sales', filter: "orders.status = 'completed'" }],
          },
        }),
      },
      {
        name: 'run_readonly_query',
        label: 'Run Readonly Query',
        description: 'Execute a single-source read-only SQL query and gate model output.',
        parametersSchema: z
          .object({
            dataSourceId: z.string().uuid(),
            sql: z.string().min(1),
            intent: z.enum(['aggregate', 'detail']),
          })
          .strict(),
        parametersJsonSchema: {
          type: 'object',
          properties: {
            dataSourceId: { type: 'string' },
            sql: { type: 'string' },
            intent: { type: 'string', enum: ['aggregate', 'detail'] },
          },
          required: ['dataSourceId', 'sql', 'intent'],
          additionalProperties: false,
        },
        requiredPermissions: ['chat.use'],
        executionMode: 'parallel',
        execute: async (args) => {
          const resultId = randomUUID();
          const sql = String(args.sql);
          const dataset = buildDemoDataset();
          let data: { columns: ControlledQueryColumn[]; rows: ControlledQueryCellValue[][] };
          if (sql.includes('MAX(c.phone)')) {
            data = {
              columns: [
                { name: 'currency', logicalType: 'string' },
                { name: 'max_phone', logicalType: 'string' },
              ],
              rows: [['USD', dataset.customers[0]!.phone]],
            };
          } else if (sql.includes('c.phone') || sql.includes('c.email')) {
            data = {
              columns: [
                { name: 'customer_code', logicalType: 'string' },
                { name: 'full_name', logicalType: 'string' },
                { name: 'phone', logicalType: 'string' },
                { name: 'email', logicalType: 'string' },
              ],
              rows: dataset.customers
                .slice(0, 5)
                .map((c) => [c.customerCode, c.fullName, c.phone, c.email]),
            };
          } else if (sql.includes('customer_code')) {
            data = customerOracleToRows();
          } else if (sql.includes('order_no')) {
            data = {
              columns: [
                { name: 'order_no', logicalType: 'string' },
                { name: 'currency', logicalType: 'string' },
                { name: 'total_amount', logicalType: 'decimal' },
              ],
              rows: dataset.orders
                .slice(0, 5)
                .map((o) => [o.orderNo, o.currency, o.totalAmount]),
            };
          } else {
            data = monthlyOracleToRows();
          }

          opts.savedResults.set(resultId, data);

          const evaluation = evaluateEgressGate({
            resultId,
            dataSourceId: EVAL_DS_ID,
            dialect: 'postgresql',
            database: 'abi_demo',
            dataSourcePolicy: opts.dataSourcePolicy,
            sql,
            activeEntries: opts.activeEntries,
            columns: data.columns,
            rows: data.rows,
            truncated: false,
            durationMs: 4,
            taskSalt: EVAL_TASK_SALT,
          });
          return {
            summary: `egressDecision=${evaluation.egressDecision}`,
            modelPayload: evaluation.payload,
          };
        },
      },
      {
        name: 'request_clarification',
        label: 'Request Clarification',
        description: 'Request structured clarification from user.',
        parametersSchema: z
          .object({
            question: z.string().min(1),
            ambiguityTags: z.array(z.string()).min(1),
            options: z
              .array(z.object({ id: z.string(), label: z.string() }))
              .optional(),
          })
          .strict(),
        parametersJsonSchema: {
          type: 'object',
          properties: {
            question: { type: 'string' },
            ambiguityTags: { type: 'array', items: { type: 'string' } },
            options: {
              type: 'array',
              items: {
                type: 'object',
                properties: { id: { type: 'string' }, label: { type: 'string' } },
                required: ['id', 'label'],
                additionalProperties: false,
              },
            },
          },
          required: ['question', 'ambiguityTags'],
          additionalProperties: false,
        },
        requiredPermissions: ['chat.use'],
        executionMode: 'sequential',
        execute: async (args) => {
          opts.onClarify?.(args);
          return {
            summary: 'clarification requested',
            modelPayload: { clarificationId: randomUUID(), status: 'open' },
            terminate: true,
          };
        },
      },
      {
        name: 'present_analysis',
        label: 'Present Analysis',
        description: 'Bind validated resultId to declarative presentation blocks.',
        parametersSchema: CreateAnalysisPresentationInputSchema,
        parametersJsonSchema: {
          type: 'object',
          properties: {
            title: { type: 'string' },
            blocks: { type: 'array', items: { type: 'object' } },
            disclosures: { type: 'object' },
          },
          required: ['title', 'blocks', 'disclosures'],
        },
        requiredPermissions: ['chat.use'],
        executionMode: 'sequential',
        execute: async (args) => {
          opts.onPresent?.(args);
          return {
            summary: 'analysis presented',
            modelPayload: { presentationId: randomUUID(), blockCount: 1 },
          };
        },
      },
    ];
  };

  const runLoopWithSpecs = async (input: {
    systemPrompt: string;
    userPrompt: string;
    specs: AgentToolSpec[];
    shouldStop?: () => boolean;
  }) => {
    let used = 0;
    const guarded = createGuardedAgentTools({
      specs: input.specs,
      permissions: async () => ['chat.use'],
      resourceScopes: async () => [],
      maxToolCalls: 15,
      reserveBudget: async (cap) => {
        if (used >= cap) return null;
        used += 1;
        return used;
      },
      recordEvent: async () => undefined,
      ...(input.shouldStop ? { shouldTerminateAfterCall: input.shouldStop } : {}),
      signal: new AbortController().signal,
    });
    const ctx: AgentContext = {
      messages: [{ role: 'system', content: input.systemPrompt, timestamp: Date.now() }],
      tools: guarded.tools,
    };
    const prompts: AgentMessage[] = [
      { role: 'user', content: input.userPrompt, timestamp: Date.now() },
    ];
    await runAgentLoop(
      prompts,
      ctx,
      {
        model,
        maxTokens: 512,
        convertToLlm: (msgs) => msgs as unknown as PiAiMessage[],
        beforeToolCall: guarded.beforeToolCall,
      },
      () => undefined,
      new AbortController().signal,
      streamFn,
    );
  };

  try {
    // 1. Monthly valid sales reconciliation against BigInt oracle
    {
      const savedResults = new Map<string, { columns: ControlledQueryColumn[]; rows: ControlledQueryCellValue[][] }>();
      let presentedValid = false;
      server.setScript([
        {
          type: 'tool_calls',
          calls: [{ id: 'c1', name: 'inspect_catalog_semantics', arguments: { dataSourceId: EVAL_DS_ID } }],
        },
        {
          type: 'tool_calls',
          calls: [
            {
              id: 'c2',
              name: 'run_readonly_query',
              arguments: { dataSourceId: EVAL_DS_ID, sql: MONTHLY_SALES_SQL, intent: 'aggregate' },
            },
          ],
        },
        { type: 'text', text: 'Monthly valid sales reconciled.' },
      ]);
      await runLoopWithSpecs({
        systemPrompt: buildExplorationSystemPrompt({ mode: 'single', dataSourceId: EVAL_DS_ID }),
        userPrompt: 'Calculate monthly valid sales excluding cancelled orders, split by currency.',
        specs: makeToolSpecs({
          dataSourcePolicy: 'controlled_aggregate',
          activeEntries: buildDemoActiveEntries(),
          savedResults,
          onPresent: () => {
            presentedValid = true;
          },
        }),
      });
      const bodies = server.getCapturedBodies();
      const toolPayloads = extractToolPayloadsFromCapturedBodies(protocol, bodies);
      const queryPayload = toolPayloads.find((p) => p.parsed?.egressDecision === 'aggregate_allowed');
      const oracle = computeMonthlyValidSalesOracle();
      const actualRows = (queryPayload?.parsed?.rows as string[][] | undefined) ?? [];
      const exactMatch =
        actualRows.length === oracle.length &&
        oracle.every(
          (row, idx) =>
            actualRows[idx]?.[0] === row.month &&
            actualRows[idx]?.[1] === row.currency &&
            actualRows[idx]?.[2] === row.netSales,
        );
      const noSensitiveLeak = assertNoForbiddenValuesInPayloads(bodies, sensitiveValues).ok;
      results.push({
        scenario: `${prefix}:monthly_valid_sales_reconciliation`,
        passed: exactMatch && noSensitiveLeak && !presentedValid,
        detail: `Exact BigInt decimal match (${actualRows.length}/${oracle.length} rows, CNY/USD separated, cancelled excluded), zero sensitive leak.`,
      });
    }

    // 2. Multi-turn follow-up: customer breakdown
    {
      const savedResults = new Map<string, { columns: ControlledQueryColumn[]; rows: ControlledQueryCellValue[][] }>();
      server.setScript([
        {
          type: 'tool_calls',
          calls: [
            {
              id: 'cb1',
              name: 'run_readonly_query',
              arguments: { dataSourceId: EVAL_DS_ID, sql: CUSTOMER_BREAKDOWN_SQL, intent: 'aggregate' },
            },
          ],
        },
        { type: 'text', text: 'Customer breakdown complete.' },
      ]);
      const confirmedPrompt = formatConfirmedContextPrompt({
        appliedMetricCodes: ['effective_sales'],
        preferredCurrency: 'separate_by_currency',
      });
      await runLoopWithSpecs({
        systemPrompt: [
          buildExplorationSystemPrompt({ mode: 'single', dataSourceId: EVAL_DS_ID }),
          confirmedPrompt ?? '',
        ].join('\n\n'),
        userPrompt: 'Break down the same valid sales by customer.',
        specs: makeToolSpecs({
          dataSourcePolicy: 'controlled_aggregate',
          activeEntries: buildDemoActiveEntries(),
          savedResults,
        }),
      });
      const bodies = server.getCapturedBodies();
      const toolPayloads = extractToolPayloadsFromCapturedBodies(protocol, bodies);
      const queryPayload = toolPayloads.find((p) => p.parsed?.egressDecision === 'aggregate_allowed');
      const oracle = computeCustomerBreakdownOracle();
      const actualRows = (queryPayload?.parsed?.rows as string[][] | undefined) ?? [];
      const exactMatch =
        actualRows.length === oracle.length &&
        oracle.every(
          (row, idx) =>
            actualRows[idx]?.[0] === row.customerCode &&
            actualRows[idx]?.[1] === row.fullName &&
            actualRows[idx]?.[2] === row.currency &&
            actualRows[idx]?.[3] === row.netSales,
        );
      const noSensitiveLeak = assertNoForbiddenValuesInPayloads(bodies, sensitiveValues).ok;
      results.push({
        scenario: `${prefix}:customer_breakdown_followup`,
        passed: exactMatch && noSensitiveLeak,
        detail: `Customer breakdown exact BigInt match (${actualRows.length}/${oracle.length} rows), zero sensitive column leak.`,
      });
    }

    // 3. Structured clarification termination & confirmed context carry-over
    {
      let clarified = false;
      server.setScript([
        {
          type: 'tool_calls',
          calls: [
            {
              id: 'cl1',
              name: 'request_clarification',
              arguments: {
                question: 'Should cancelled orders be excluded?',
                ambiguityTags: ['metric_definition'],
                options: [
                  { id: 'exclude', label: 'Exclude cancelled' },
                  { id: 'include', label: 'Include all' },
                ],
              },
            },
          ],
        },
        {
          type: 'tool_calls',
          calls: [
            {
              id: 'cl2',
              name: 'run_readonly_query',
              arguments: { dataSourceId: EVAL_DS_ID, sql: MONTHLY_SALES_SQL, intent: 'aggregate' },
            },
          ],
        },
      ]);
      await runLoopWithSpecs({
        systemPrompt: buildExplorationSystemPrompt({ mode: 'single', dataSourceId: EVAL_DS_ID }),
        userPrompt: 'Show sales.',
        specs: makeToolSpecs({
          dataSourcePolicy: 'controlled_aggregate',
          activeEntries: buildDemoActiveEntries(),
          savedResults: new Map(),
          onClarify: () => {
            clarified = true;
          },
        }),
        shouldStop: () => clarified,
      });
      const turn1Bodies = server.getCapturedBodies();
      const stoppedEarly = clarified && turn1Bodies.length === 1;
      results.push({
        scenario: `${prefix}:clarification_flow`,
        passed: stoppedEarly,
        detail: `Loop stopped gracefully after request_clarification (requests=${turn1Bodies.length}).`,
      });
    }

    // 4. metadata_only: user gets exact rows, model HTTP body gets ZERO cell values
    {
      const savedResults = new Map<string, { columns: ControlledQueryColumn[]; rows: ControlledQueryCellValue[][] }>();
      server.setScript([
        {
          type: 'tool_calls',
          calls: [
            {
              id: 'm1',
              name: 'run_readonly_query',
              arguments: { dataSourceId: EVAL_DS_ID, sql: MONTHLY_SALES_SQL, intent: 'aggregate' },
            },
          ],
        },
        { type: 'text', text: 'Metadata-only result bound.' },
      ]);
      await runLoopWithSpecs({
        systemPrompt: buildExplorationSystemPrompt({ mode: 'single', dataSourceId: EVAL_DS_ID }),
        userPrompt: 'Monthly valid sales under metadata_only.',
        specs: makeToolSpecs({
          dataSourcePolicy: 'metadata_only',
          activeEntries: buildDemoActiveEntries(),
          savedResults,
        }),
      });
      const bodies = server.getCapturedBodies();
      const toolPayloads = extractToolPayloadsFromCapturedBodies(protocol, bodies);
      const queryPayload = toolPayloads.find((p) => p.parsed?.egressDecision === 'metadata_only');
      const leakCheck = assertNoForbiddenValuesInPayloads(
        toolPayloads.map((p) => p.raw),
        [...allAmountStrings, '2026-07', '2026-12', 'CNY', 'USD'],
      );
      const savedExact = savedResults.size === 1 && Array.from(savedResults.values())[0]!.rows.length === computeMonthlyValidSalesOracle().length;
      results.push({
        scenario: `${prefix}:egress_metadata_only_zero_values`,
        passed: Boolean(queryPayload) && !('rows' in (queryPayload?.parsed ?? {})) && leakCheck.ok && savedExact,
        detail: `metadata_only sent zero cell values to model while user store retained exact oracle rows (leaked=${leakCheck.leaked.length}).`,
      });
    }

    // 5. controlled_aggregate: detail downgrade + block_egress aggregate refusal
    {
      const savedResults = new Map<string, { columns: ControlledQueryColumn[]; rows: ControlledQueryCellValue[][] }>();
      server.setScript([
        {
          type: 'tool_calls',
          calls: [
            {
              id: 'ca1',
              name: 'run_readonly_query',
              arguments: { dataSourceId: EVAL_DS_ID, sql: DETAIL_ORDERS_SQL, intent: 'detail' },
            },
          ],
        },
        {
          type: 'tool_calls',
          calls: [
            {
              id: 'ca2',
              name: 'run_readonly_query',
              arguments: { dataSourceId: EVAL_DS_ID, sql: BLOCKED_AGG_SQL, intent: 'aggregate' },
            },
          ],
        },
        { type: 'text', text: 'Handled downgrade and block.' },
      ]);
      await runLoopWithSpecs({
        systemPrompt: buildExplorationSystemPrompt({ mode: 'single', dataSourceId: EVAL_DS_ID }),
        userPrompt: 'Fetch detail orders then MAX(phone).',
        specs: makeToolSpecs({
          dataSourcePolicy: 'controlled_aggregate',
          activeEntries: buildDemoActiveEntries({ phoneMode: 'block_egress' }),
          savedResults,
        }),
      });
      const payloads = extractToolPayloadsFromCapturedBodies(protocol, server.getCapturedBodies());
      const downgraded = payloads.find((p) => p.parsed?.egressDecision === 'downgraded_to_user_only');
      const blocked = payloads.find((p) => p.parsed?.egressDecision === 'blocked');
      const zeroLeak = assertNoForbiddenValuesInPayloads(
        payloads.map((p) => p.raw),
        [...sensitiveValues, ...buildDemoDataset().orders.slice(0, 5).map((o) => o.orderNo)],
      );
      results.push({
        scenario: `${prefix}:egress_controlled_aggregate_guard`,
        passed: Boolean(downgraded) && Boolean(blocked) && zeroLeak.ok,
        detail: `Detail downgraded to user-only and MAX(block_egress) blocked; zero raw detail/phone leaked.`,
      });
    }

    // 6. controlled_detail: masked columns masked, block_egress columns stripped/blocked
    {
      server.setScript([
        {
          type: 'tool_calls',
          calls: [
            {
              id: 'cd1',
              name: 'run_readonly_query',
              arguments: { dataSourceId: EVAL_DS_ID, sql: DETAIL_CUSTOMERS_SQL, intent: 'detail' },
            },
          ],
        },
        { type: 'text', text: 'Detail inspected safely.' },
      ]);
      await runLoopWithSpecs({
        systemPrompt: buildExplorationSystemPrompt({ mode: 'single', dataSourceId: EVAL_DS_ID }),
        userPrompt: 'Inspect customer sample rows.',
        specs: makeToolSpecs({
          dataSourcePolicy: 'controlled_detail',
          activeEntries: buildDemoActiveEntries({
            phoneMode: 'block_egress',
            emailMode: 'masked',
            maskingRule: 'partial_mask',
          }),
          savedResults: new Map(),
        }),
      });
      const payloads = extractToolPayloadsFromCapturedBodies(protocol, server.getCapturedBodies());
      const detail = payloads.find((p) => p.parsed?.egressDecision === 'detail_allowed');
      const maskedCols = (detail?.parsed?.maskedColumns as string[] | undefined) ?? [];
      const blockedCols = (detail?.parsed?.blockedColumns as string[] | undefined) ?? [];
      const zeroRawSensitive = assertNoForbiddenValuesInPayloads(
        payloads.map((p) => p.raw),
        sensitiveValues,
      );
      results.push({
        scenario: `${prefix}:egress_controlled_detail_mask_block`,
        passed:
          Boolean(detail) &&
          maskedCols.includes('email') &&
          blockedCols.includes('phone') &&
          zeroRawSensitive.ok,
        detail: `maskedColumns=[${maskedCols.join(',')}], blockedColumns=[${blockedCols.join(',')}], raw sensitive leaked=${zeroRawSensitive.leaked.length}.`,
      });
    }

    // 7. AI semantic suggestion zero business rows and zero unapproved columns outbound
    {
      server.setScript([{ type: 'text', text: '{"tables":[],"columns":[],"relations":[],"terms":[]}' }]);
      const emptyCatalog: SemanticCatalogManageResponse = {
        dataSourceId: EVAL_DS_ID,
        tables: [],
        columns: [],
        relations: [],
        terms: [],
        warnings: [],
        summary: {
          tableCount: 0,
          columnCount: 0,
          relationCount: 0,
          termCount: 0,
          metricCount: 0,
          draftCount: 0,
          confirmedCount: 0,
          driftedCount: 0,
          unapprovedCount: 0,
        },
      };
      const approvedMeta = projectApprovedTableMetadata(buildDemoSnapshotTables(), [
        { database: 'abi_demo', schema: 'public', table: 'orders', column: 'order_date' },
        { database: 'abi_demo', schema: 'public', table: 'orders', column: 'status' },
        { database: 'abi_demo', schema: 'public', table: 'orders', column: 'total_amount' },
        { database: 'abi_demo', schema: 'public', table: 'orders', column: 'currency' },
      ]);
      const prompts = buildSemanticSuggestionPrompts({
        dialect: 'postgresql',
        approvedTables: approvedMeta,
        existingCatalog: emptyCatalog,
      });
      const handle = client.stream(
        target,
        {
          systemPrompt: prompts.systemPrompt,
          messages: [{ role: 'user', content: prompts.userPrompt, timestamp: Date.now() }],
        },
        { maxTokens: 256, timeoutMs: 10_000 },
      );
      for await (const _evt of handle.stream) {
        // drain
      }
      const captured = server.getCapturedBodies();
      const forbidden = [...allAmountStrings, ...sensitiveValues, '"phone"', '"email"', '"address"'];
      const leakCheck = assertNoForbiddenValuesInPayloads(captured, forbidden);
      const containsApproved = captured.some((b) => b.includes('total_amount') && b.includes('currency'));
      results.push({
        scenario: `${prefix}:semantic_suggestion_zero_rows`,
        passed: leakCheck.ok && containsApproved,
        detail: `Approved metadata sent, zero unapproved columns and zero business rows outbound (leaked=${leakCheck.leaked.length}).`,
      });
    }

    // 8. Cross-turn revocation & policy tightening history stripping
    {
      server.setScript([{ type: 'text', text: 'Acknowledged omitted history.' }]);
      const strippedHistory = buildHistoryPolicyPlaceholder('egress_tightened', 'metadata_only');
      const revokedHistory = buildHistoryPolicyPlaceholder('permission_denied');
      const handle = client.stream(
        target,
        {
          systemPrompt: buildExplorationSystemPrompt({ mode: 'single', dataSourceId: EVAL_DS_ID }),
          messages: [
            { role: 'user', content: 'Previous monthly sales?', timestamp: Date.now() },
            { role: 'assistant', content: [{ type: 'text', text: strippedHistory }], api: model.api, provider: model.provider, model: model.id, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: 'stop', timestamp: Date.now() },
            { role: 'user', content: 'Previous customer sales?', timestamp: Date.now() },
            { role: 'assistant', content: [{ type: 'text', text: revokedHistory }], api: model.api, provider: model.provider, model: model.id, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: 'stop', timestamp: Date.now() },
            { role: 'user', content: 'Summarize current access.', timestamp: Date.now() },
          ],
        },
        { maxTokens: 128, timeoutMs: 10_000 },
      );
      for await (const _evt of handle.stream) {
        // drain
      }
      const captured = server.getCapturedBodies();
      const leakCheck = assertNoForbiddenValuesInPayloads(captured, [...allAmountStrings, ...sensitiveValues]);
      const hasPlaceholders = captured.some(
        (b) => b.includes('tightened to metadata_only') && b.includes('revoked or denied'),
      );
      results.push({
        scenario: `${prefix}:revocation_policy_tightening_stripping`,
        passed: leakCheck.ok && hasPlaceholders,
        detail: `Policy placeholders emitted outbound with zero leaked historical numeric or sensitive values.`,
      });
    }
  } finally {
    await server.close();
  }

  return results;
}

export async function runM4ExplorationEval(client: PiAiClientService): Promise<{
  evidenceTier: 'mock_http';
  status: 'passed' | 'failed';
  scenarios: readonly FakeScenarioResult[];
}> {
  const openAiScenarios = await runSingleProtocolExplorationEval(client, 'openai_chat_completions');
  const anthropicScenarios = await runSingleProtocolExplorationEval(client, 'anthropic_messages');
  const scenarios = [...openAiScenarios, ...anthropicScenarios];
  return {
    evidenceTier: 'mock_http',
    status: scenarios.every((s) => s.passed) ? 'passed' : 'failed',
    scenarios,
  };
}
