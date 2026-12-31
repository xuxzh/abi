import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DataSourceEgressPolicy, DataSourceScope } from '@abi/shared';
import { RequestMethod, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import cookieParser from 'cookie-parser';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AgentRunnerService } from '../../src/agent/agent-runner.service.js';
import { ExplorationPersistenceService } from '../../src/agent/exploration-persistence.service.js';
import { EXPLORATION_TOOL_NAMES } from '../../src/agent/exploration-tools.service.js';
import { TASK_DISPATCHER } from '../../src/agent/task-admission.service.js';
import { ToolRegistry } from '../../src/agent/tool-runtime.js';
import { AppModule } from '../../src/app.module.js';
import { CLOCK, type Clock } from '../../src/core/clock/clock.js';
import { APP_CONFIG, type AppConfig, type DemoDbConfig } from '../../src/core/config/app-config.js';
import { applyMigrations } from '../../src/core/database/migration-runner.js';
import { requestContextMiddleware } from '../../src/core/http/request-context.middleware.js';
import { DNS_LOOKUP, type DnsLookup } from '../../src/data/connection-security-guard.service.js';
import { DataSourceSchemaService } from '../../src/data/data-source-schema.service.js';
import { buildDemoDataset } from '../../src/data/demo-source.dataset.js';
import { DemoSourceService } from '../../src/data/demo-source.service.js';
import type { AuthContext } from '../../src/identity/index.js';
import { PasswordService } from '../../src/identity/password.service.js';
import {
  startScriptedMockAnthropicServer,
  startScriptedMockOpenAiServer,
  type ScriptedMockProtocolServer,
} from '../../src/models/eval/mock-protocol-servers.js';
import { resetPlatformTables } from './helpers/reset-m3-tables.js';

const { Pool, Client } = pg;
const TEST_DB_URL = process.env.ABI_TEST_DB_URL?.trim();
if (!TEST_DB_URL) {
  throw new Error('ABI_TEST_DB_URL must be explicitly set to an isolated PostgreSQL 18 database.');
}
const DB_URL: string = TEST_DB_URL;

function resolveDemoDbFromEnv(): DemoDbConfig {
  const host = process.env.DEMO_DB_HOST?.trim();
  const port = Number.parseInt(process.env.DEMO_DB_PORT?.trim() ?? '', 10);
  const database = process.env.DEMO_DB_NAME?.trim();
  const ownerUser = process.env.DEMO_OWNER_USER?.trim();
  const ownerPassword = process.env.DEMO_OWNER_PASSWORD?.trim();
  const roUser = process.env.DEMO_RO_USER?.trim();
  const roPassword = process.env.DEMO_RO_PASSWORD?.trim();
  if (!host || !Number.isInteger(port) || !database || !ownerUser || !ownerPassword || !roUser || !roPassword) {
    throw new Error('DEMO_DB_* env vars must be set (run via scripts/with-ephemeral-pg.mjs).');
  }
  return { host, port, database, ownerUser, ownerPassword, roUser, roPassword };
}

const DEMO_DB = resolveDemoDbFromEnv();
const API_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const MIGRATIONS_DIR = resolve(API_ROOT, 'src/core/database/migrations');

const ADMIN_ROLE_ID = 'a1b00000-0000-4000-8000-000000000001';
const CREATOR_ROLE_ID = 'a1b00000-0000-4000-8000-000000000002';

const MONTHLY_EFFECTIVE_SALES_SQL = `
SELECT
  TO_CHAR(o.order_date, 'YYYY-MM') AS month,
  o.currency AS currency,
  SUM(o.total_amount) AS net_sales
FROM public.orders o
WHERE o.status = 'completed'
GROUP BY TO_CHAR(o.order_date, 'YYYY-MM'), o.currency
ORDER BY month ASC, o.currency ASC
`.trim();

/**
 * Independent BigInt decimal oracle computed straight from `buildDemoDataset()`.
 * Never reuses production aggregation SQL.
 */
function computeMonthlyEffectiveSalesOracle(): Array<{
  month: string;
  currency: string;
  netSales: string;
}> {
  const dataset = buildDemoDataset();
  const totals = new Map<string, bigint>();
  for (const order of dataset.orders) {
    if (order.status !== 'completed') continue;
    const month = order.orderDate.slice(0, 7);
    const [wholeStr, fracStr = ''] = order.totalAmount.split('.');
    const scaled = BigInt(wholeStr!) * 10000n + BigInt(fracStr.padEnd(4, '0').slice(0, 4));
    const key = `${month}|${order.currency}`;
    totals.set(key, (totals.get(key) ?? 0n) + scaled);
  }
  return Array.from(totals.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, scaled]) => {
      const [month, currency] = key.split('|');
      const whole = scaled / 10000n;
      const frac = (scaled % 10000n).toString().padStart(4, '0');
      return { month: month!, currency: currency!, netSales: `${whole}.${frac}` };
    });
}

function parseToolMessagesFromOpenAiBody(rawBody: string): Array<Record<string, unknown>> {
  const parsed = JSON.parse(rawBody) as { messages?: Array<{ role?: string; content?: string }> };
  return (parsed.messages ?? [])
    .filter((m) => m.role === 'tool' && typeof m.content === 'string')
    .map((m) => {
      try {
        return JSON.parse(m.content!) as Record<string, unknown>;
      } catch {
        return { text: m.content };
      }
    });
}

function parseToolResultsFromAnthropicBody(rawBody: string): Array<Record<string, unknown>> {
  const parsed = JSON.parse(rawBody) as {
    messages?: Array<{
      role?: string;
      content?: Array<{ type?: string; content?: string | Array<{ text?: string }> }>;
    }>;
  };
  const out: Array<Record<string, unknown>> = [];
  for (const msg of parsed.messages ?? []) {
    if (!Array.isArray(msg.content)) continue;
    for (const block of msg.content) {
      if (block.type !== 'tool_result') continue;
      const text =
        typeof block.content === 'string'
          ? block.content
          : Array.isArray(block.content)
            ? block.content.map((c) => c.text ?? '').join('')
            : '';
      try {
        out.push(JSON.parse(text) as Record<string, unknown>);
      } catch {
        out.push({ text });
      }
    }
  }
  return out;
}

const TEST_META = {
  httpMethod: 'POST',
  httpPath: '/api/v1/test',
  ipAddress: '127.0.0.1',
  userAgent: 'vitest',
};

describe('M4-6 production ToolRegistry 5 exploration tools & dual-view execution (real PG 18 + abi_demo)', () => {
  let pool: pg.Pool;
  let storageDir: string;
  let app: INestApplication;
  let passwords: PasswordService;
  let toolRegistry: ToolRegistry;
  let runner: AgentRunnerService;
  let demoSource: DemoSourceService;
  let schemaService: DataSourceSchemaService;
  let explorationPersistence: ExplorationPersistenceService;
  let openAiMock: ScriptedMockProtocolServer;
  let anthropicMock: ScriptedMockProtocolServer;

  const fixedNow = new Date('2026-12-31T12:00:00.000Z');
  const testClock: Clock = { now: () => new Date(fixedNow.getTime()) };
  const stubDnsLookup: DnsLookup = async (hostname) => {
    if (hostname === '127.0.0.1') return [{ address: '127.0.0.1', family: 4 }];
    return [{ address: '10.20.30.40', family: 4 }];
  };

  function makeConfig(): AppConfig {
    return {
      nodeEnv: 'test',
      port: 0,
      host: '127.0.0.1',
      platformDbUrl: DB_URL,
      platformDbPoolMax: 8,
      jwtSecret: 'm4-t45-integration-jwt-secret-32-chars!!',
      dataSourceSecretKey: Buffer.alloc(32, 45).toString('base64'),
      bootstrapAdminToken: 'bootstrap-secret-token-for-m4-t45-tests-64-chars-abcdef0123456789',
      accessTokenTtlSeconds: 900,
      authRateLimitEnabled: false,
      authRateLimitWindowSeconds: 300,
      authRateLimitMaxAttempts: 50,
      storagePath: storageDir,
      sandboxStatus: 'placeholder',
      modelConfigured: false,
      dmdbModulePath: null,
      demoDb: DEMO_DB,
    };
  }

  async function seedUser(username: string, roleIds: string[]): Promise<AuthContext> {
    const hash = await passwords.hashPassword('Password123!');
    const res = await pool.query<{ id: string }>(
      `INSERT INTO abi_user (username, display_name, password_hash, status)
       VALUES ($1, $1, $2, 'active')
       RETURNING id`,
      [username, hash],
    );
    const userId = res.rows[0]!.id;
    for (const roleId of roleIds) {
      await pool.query(
        `INSERT INTO abi_role_member (role_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
        [roleId, userId],
      );
    }
    const sessionId = randomUUID();
    return {
      userId,
      sessionId,
      tokenFamilyId: sessionId,
      username,
      displayName: username,
      email: null,
      status: 'active',
      locale: null,
      roles: [],
      permissions: [],
    };
  }

  async function grantDataSourceUse(userId: string, dataSourceId: string, grantedBy: string) {
    const res = await pool.query<{ id: string }>(
      `INSERT INTO abi_resource_grant (subject_type, subject_id, resource_kind, resource_id, action, created_by)
       VALUES ('user', $1, 'data_source', $2, 'use', $3)
       RETURNING id`,
      [userId, dataSourceId, grantedBy],
    );
    return res.rows[0]!.id;
  }

  async function seedModel(params: {
    protocol: 'openai_chat_completions' | 'anthropic_messages';
    baseUrl: string;
    roleId: string;
    createdBy: string;
  }): Promise<{ providerId: string; modelId: string }> {
    const prov = await pool.query<{ id: string }>(
      `INSERT INTO abi_model_provider (
         name, protocol, base_url, auth_mode, allow_private_http, status, config_version, created_by, updated_by
       )
       VALUES ($1, $2, $3, 'none', true, 'active', 1, $4, $4)
       RETURNING id`,
      [`mock-${params.protocol}-${randomUUID().slice(0, 6)}`, params.protocol, params.baseUrl, params.createdBy],
    );
    const providerId = prov.rows[0]!.id;
    const mod = await pool.query<{ id: string }>(
      `INSERT INTO abi_model (
         provider_id, upstream_model_id, display_name, status, config_version,
         context_window_tokens, max_output_tokens, currency, created_by, updated_by
       )
       VALUES ($1, 'mock-model', 'Mock Model', 'active', 1, 32768, 4096, 'USD', $2, $2)
       RETURNING id`,
      [providerId, params.createdBy],
    );
    const modelId = mod.rows[0]!.id;
    await pool.query(
      `INSERT INTO abi_resource_grant (subject_type, subject_id, resource_kind, resource_id, action, created_by)
       VALUES ('role', $1, 'model', $2, 'use', $3)`,
      [params.roleId, modelId, params.createdBy],
    );
    return { providerId, modelId };
  }

  async function createTaskAndRun(params: {
    userId: string;
    providerId: string;
    modelId: string;
    protocol: 'openai_chat_completions' | 'anthropic_messages';
    scope: DataSourceScope;
    content: string;
    maxModelCalls?: number;
    maxToolCalls?: number;
  }): Promise<{
    conversationId: string;
    taskId: string;
    status: string | null;
    reasonCode: string | null;
  }> {
    const convRes = await pool.query<{ id: string }>(
      `INSERT INTO abi_agent_conversation (
         owner_user_id, client_creation_id, title, active_data_source_mode, active_data_source_id
       )
       VALUES ($1, $2, 'Test Exploration', $3, $4)
       RETURNING id`,
      [
        params.userId,
        randomUUID(),
        params.scope.mode,
        params.scope.mode === 'single' ? params.scope.dataSourceId : null,
      ],
    );
    const conversationId = convRes.rows[0]!.id;
    const taskRes = await pool.query<{ id: string }>(
      `INSERT INTO abi_agent_task (
         conversation_id, owner_user_id, client_request_id, request_fingerprint_version,
         request_fingerprint, action, status, model_id, provider_id,
         input_snapshot, config_snapshot, next_event_seq, accepted_at, created_at, updated_at
       )
       VALUES (
         $1, $2, $3, 1, $4, 'send', 'accepted', $5, $6,
         $7::jsonb, $8::jsonb, 2, now(), now(), now()
       )
       RETURNING id`,
      [
        conversationId,
        params.userId,
        randomUUID(),
        '0'.repeat(64),
        params.modelId,
        params.providerId,
        JSON.stringify({
          action: 'send',
          content: params.content,
          effectiveContent: params.content,
          dataSourceScope: params.scope,
        }),
        JSON.stringify({
          modelId: params.modelId,
          providerId: params.providerId,
          providerName: 'Mock',
          protocol: params.protocol,
          upstreamModelId: 'mock-model',
          displayName: 'Mock Model',
          providerConfigVersion: 1,
          modelConfigVersion: 1,
          contextWindowTokens: 32768,
          maxOutputTokens: 4096,
          currency: 'USD',
          inputPricePerMillion: null,
          outputPricePerMillion: null,
          cacheReadPricePerMillion: null,
          cacheWritePricePerMillion: null,
          budgets: {
            maxModelCalls: params.maxModelCalls ?? 10,
            maxToolCalls: params.maxToolCalls ?? 15,
          },
        }),
      ],
    );
    const taskId = taskRes.rows[0]!.id;
    const status = await runner.runTask(taskId);
    const rowRes = await pool.query<{ reason_code: string | null }>(
      `SELECT reason_code FROM abi_agent_task WHERE id = $1`,
      [taskId],
    );
    return { conversationId, taskId, status, reasonCode: rowRes.rows[0]?.reason_code ?? null };
  }

  async function setEgressPolicy(dataSourceId: string, policy: DataSourceEgressPolicy) {
    await pool.query(`UPDATE abi_data_source SET egress_policy = $2 WHERE id = $1`, [
      dataSourceId,
      policy,
    ]);
  }

  async function setColumnEgress(
    dataSourceId: string,
    tableName: string,
    columnName: string,
    mode: 'inherit' | 'masked' | 'block_egress',
    maskingRule: 'partial_mask' | 'hash' | 'redact' | null = null,
  ) {
    await pool.query(
      `UPDATE abi_data_source_approved_column
       SET egress_mode = $4, masking_rule = $5
       WHERE data_source_id = $1 AND table_name = $2 AND column_name = $3`,
      [dataSourceId, tableName, columnName, mode, maskingRule],
    );
  }

  async function provisionDemo(admin: AuthContext): Promise<string> {
    const res = await demoSource.provision(admin, TEST_META);
    return res.dataSource.id;
  }

  beforeAll(async () => {
    storageDir = mkdtempSync(join(tmpdir(), 'abi-m4-t45-'));
    pool = new Pool({ connectionString: DB_URL });
    await applyMigrations(pool, MIGRATIONS_DIR);

    openAiMock = await startScriptedMockOpenAiServer();
    anthropicMock = await startScriptedMockAnthropicServer();

    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(APP_CONFIG)
      .useValue(makeConfig())
      .overrideProvider(CLOCK)
      .useValue(testClock)
      .overrideProvider(DNS_LOOKUP)
      .useValue(stubDnsLookup)
      .overrideProvider(TASK_DISPATCHER)
      .useValue({ dispatch: () => {} })
      .compile();

    app = moduleRef.createNestApplication();
    app.use(cookieParser());
    app.use(requestContextMiddleware);
    app.setGlobalPrefix('api/v1', { exclude: [{ path: 'health', method: RequestMethod.GET }] });
    await app.init();

    passwords = moduleRef.get(PasswordService);
    toolRegistry = moduleRef.get(ToolRegistry);
    runner = moduleRef.get(AgentRunnerService);
    demoSource = moduleRef.get(DemoSourceService);
    schemaService = moduleRef.get(DataSourceSchemaService);
    explorationPersistence = moduleRef.get(ExplorationPersistenceService);
  });

  afterAll(async () => {
    await app?.close();
    await openAiMock?.close();
    await anthropicMock?.close();
    await pool?.end();
    if (storageDir) {
      rmSync(storageDir, { recursive: true, force: true });
    }
  });

  beforeEach(async () => {
    await resetPlatformTables(pool, { resetSystemSettings: false });
  });

  it('registers exactly the 5 production exploration tools and exposes zero tools when dataSourceScope = none', async () => {
    expect([...toolRegistry.listAllNames()].sort()).toEqual([...EXPLORATION_TOOL_NAMES].sort());

    const settingsRes = await pool.query<{ key: string; value: number }>(
      `SELECT key, value FROM abi_system_setting
       WHERE key IN ('agent.maxModelCallsPerTask', 'agent.maxToolCallsPerTask')`,
    );
    const settings = new Map(settingsRes.rows.map((r) => [r.key, r.value]));
    expect(settings.get('agent.maxModelCallsPerTask')).toBe(10);
    expect(settings.get('agent.maxToolCallsPerTask')).toBe(15);

    const admin = await seedUser('admin_none', [ADMIN_ROLE_ID]);
    const model = await seedModel({
      protocol: 'openai_chat_completions',
      baseUrl: `${openAiMock.baseUrl}/v1`,
      roleId: ADMIN_ROLE_ID,
      createdBy: admin.userId,
    });
    openAiMock.setScript([{ type: 'text', text: 'Plain answer without business tools.' }]);

    const run = await createTaskAndRun({
      userId: admin.userId,
      providerId: model.providerId,
      modelId: model.modelId,
      protocol: 'openai_chat_completions',
      scope: { mode: 'none' },
      content: 'What is a KPI?',
    });
    expect(run.status).toBe('succeeded');
    expect(openAiMock.getCapturedBodies()).toHaveLength(1);
    const sent = JSON.parse(openAiMock.getCapturedBodies()[0]!) as { tools?: unknown[] };
    expect(sent.tools ?? []).toHaveLength(0);
  });

  it('runs monthly effective sales via authorized_all on OpenAI mock and reconciles against BigInt oracle', async () => {
    const admin = await seedUser('admin_oai', [ADMIN_ROLE_ID]);
    const demoId = await provisionDemo(admin);
    await grantDataSourceUse(admin.userId, demoId, admin.userId);
    const model = await seedModel({
      protocol: 'openai_chat_completions',
      baseUrl: `${openAiMock.baseUrl}/v1`,
      roleId: ADMIN_ROLE_ID,
      createdBy: admin.userId,
    });

    // Dynamic script: discover -> inspect -> query -> present -> summary
    const oracle = computeMonthlyEffectiveSalesOracle();

    openAiMock.setScript([
      {
        type: 'tool_calls',
        calls: [{ id: 'c1', name: 'list_data_sources', arguments: { limit: 10 } }],
      },
      {
        type: 'tool_calls',
        calls: [
          {
            id: 'c2',
            name: 'inspect_catalog_semantics',
            arguments: { dataSourceId: demoId, includeRelations: true, includeMetrics: true },
          },
        ],
      },
      {
        type: 'tool_calls',
        calls: [
          {
            id: 'c3',
            name: 'run_readonly_query',
            arguments: {
              dataSourceId: demoId,
              sql: MONTHLY_EFFECTIVE_SALES_SQL,
              purpose: 'Monthly effective sales separated by currency',
              intent: 'aggregate',
            },
          },
        ],
      },
      { type: 'text', text: 'Completed query step.' },
    ]);

    const run = await createTaskAndRun({
      userId: admin.userId,
      providerId: model.providerId,
      modelId: model.modelId,
      protocol: 'openai_chat_completions',
      scope: { mode: 'authorized_all' },
      content: '计算每月有效销售额',
    });

    expect(run.status).toBe('succeeded');
    const bodies = openAiMock.getCapturedBodies();
    expect(bodies).toHaveLength(4);

    // Step 1 tool_result: list_data_sources
    const listPayload = parseToolMessagesFromOpenAiBody(bodies[1]!)[0] as {
      dataSources: Array<{ id: string; egressPolicy: string; confirmedSemanticCount: number }>;
    };
    expect(listPayload.dataSources.some((d) => d.id === demoId && d.egressPolicy === 'controlled_aggregate')).toBe(true);

    // Step 2 tool_result: inspect_catalog_semantics (zero sensitive phone/email/address, zero drafts)
    const inspectBody = bodies[2]!;
    expect(inspectBody).not.toContain('"phone"');
    expect(inspectBody).not.toContain('"email"');
    expect(inspectBody).not.toContain('"address"');
    expect(inspectBody).not.toContain('"status":"draft"');

    // Step 3 tool_result: run_readonly_query (controlled_aggregate allowed)
    const queryToolPayloads = parseToolMessagesFromOpenAiBody(bodies[3]!);
    const queryPayload = queryToolPayloads[queryToolPayloads.length - 1] as {
      resultId: string;
      egressDecision: string;
      rows: Array<[string, string, string]>;
    };
    expect(queryPayload.egressDecision).toBe('aggregate_allowed');

    const actual = queryPayload.rows.map(([month, currency, netSales]) => ({
      month,
      currency,
      netSales,
    }));
    expect(actual).toEqual(oracle);

    // Verify user-side persisted Exploration Result matches exact oracle.
    const readBack = await explorationPersistence.readQueryResult(admin, queryPayload.resultId, TEST_META);
    expect(readBack.availability).toBe('available');
    if (readBack.availability === 'available') {
      expect(readBack.rows.map(([m, c, s]) => ({ month: m, currency: c, netSales: s }))).toEqual(
        oracle,
      );
    }

    // Verify present_analysis works with the persisted resultId and S11 whitelist.
    openAiMock.setScript([
      {
        type: 'tool_calls',
        calls: [
          {
            id: 'p1',
            name: 'run_readonly_query',
            arguments: {
              dataSourceId: demoId,
              sql: MONTHLY_EFFECTIVE_SALES_SQL,
              purpose: 'Fetch result for presentation',
              intent: 'aggregate',
            },
          },
        ],
      },
      { type: 'text', text: 'Wait' },
    ]);
    // Also verify task events persisted ZERO raw cell values and ZERO SQL text.
    const eventRows = await pool.query<{ event_type: string; payload: unknown }>(
      `SELECT event_type, payload FROM abi_agent_task_event WHERE task_id = $1 AND event_type LIKE 'tool.%'`,
      [run.taskId],
    );
    const eventsJson = JSON.stringify(eventRows.rows);
    expect(eventsJson).not.toContain(oracle[0]!.netSales);
    expect(eventsJson).not.toContain('TO_CHAR');
    expect(eventsJson).not.toContain('total_amount');

    // Verify agent.data_egress audit logged without cell values.
    const auditRows = await pool.query<{ outcome: string; detail: Record<string, unknown> }>(
      `SELECT outcome, detail FROM abi_operation_audit_log WHERE action = 'agent.data_egress'`,
    );
    expect(auditRows.rows.length).toBeGreaterThanOrEqual(1);
    expect(auditRows.rows[0]!.outcome).toBe('allowed');
    expect(auditRows.rows[0]!.detail.egressDecision).toBe('aggregate_allowed');
    expect(JSON.stringify(auditRows.rows[0]!.detail)).not.toContain(oracle[0]!.netSales);
  });

  it('enforces metadata_only zero-value egress on Anthropic mock while preserving user-side exact rows and S11 presentation binding', async () => {
    const admin = await seedUser('admin_meta', [ADMIN_ROLE_ID]);
    const demoId = await provisionDemo(admin);
    await grantDataSourceUse(admin.userId, demoId, admin.userId);
    await setEgressPolicy(demoId, 'metadata_only');
    const model = await seedModel({
      protocol: 'anthropic_messages',
      baseUrl: anthropicMock.baseUrl,
      roleId: ADMIN_ROLE_ID,
      createdBy: admin.userId,
    });

    const oracle = computeMonthlyEffectiveSalesOracle();

    anthropicMock.setScript([
      {
        type: 'tool_calls',
        calls: [
          {
            id: 'toolu_q1',
            name: 'run_readonly_query',
            arguments: {
              dataSourceId: demoId,
              sql: MONTHLY_EFFECTIVE_SALES_SQL,
              purpose: 'Monthly effective sales under metadata_only',
              intent: 'aggregate',
            },
          },
        ],
      },
      { type: 'text', text: 'Result saved for user under metadata_only policy.' },
    ]);

    const run = await createTaskAndRun({
      userId: admin.userId,
      providerId: model.providerId,
      modelId: model.modelId,
      protocol: 'anthropic_messages',
      scope: { mode: 'single', dataSourceId: demoId },
      content: '在仅元数据模式下统计每月有效销售额',
    });
    expect(run.status).toBe('succeeded');

    // Inspect EVERY byte sent to Anthropic mock: ZERO business numbers / cell values!
    const bodies = anthropicMock.getCapturedBodies();
    expect(bodies).toHaveLength(2);
    // In single mode, list_data_sources MUST NOT be exposed.
    const firstReq = JSON.parse(bodies[0]!) as { tools?: Array<{ name: string }> };
    const toolNames = (firstReq.tools ?? []).map((t) => t.name).sort();
    expect(toolNames).toEqual([
      'inspect_catalog_semantics',
      'present_analysis',
      'request_clarification',
      'run_readonly_query',
    ]);

    const modelToolPayload = parseToolResultsFromAnthropicBody(bodies[1]!)[0] as {
      resultId: string;
      egressDecision: string;
      rows?: unknown;
    };
    expect(modelToolPayload.egressDecision).toBe('metadata_only');
    expect(modelToolPayload.rows).toBeUndefined();
    for (const row of oracle) {
      expect(bodies[1]).not.toContain(row.netSales);
    }

    // User side STILL sees exact persisted oracle rows!
    const readBack = await explorationPersistence.readQueryResult(admin, modelToolPayload.resultId, TEST_META);
    expect(readBack.availability).toBe('available');
    if (readBack.availability === 'available') {
      expect(readBack.rows.map(([m, c, s]) => ({ month: m, currency: c, netSales: s }))).toEqual(
        oracle,
      );
    }

    // And present_analysis binds chart + KPI cards to that resultId with ZERO values ever sent to model.
    const presentSpec = toolRegistry
      .filterForTask({
        permissions: ['chat.use', 'data_source.use'],
        resourceScopes: [],
        dataSourceScope: { mode: 'single', dataSourceId: demoId },
      })
      .find((t) => t.name === 'present_analysis')!;
    const presentOut = await presentSpec.execute(
      {
        title: 'Monthly Effective Sales',
        periodLabel: '2026-07 ~ 2026-12',
        caveats: ['Metadata-only mode: numeric values rendered client-side only.'],
        disclosures: { dataSourceIds: [demoId], appliedMetricCodes: ['effective_sales'] },
        blocks: [
          {
            type: 'kpi_cards',
            id: 'k1',
            items: [{ id: 'i1', label: 'Net Sales', resultId: modelToolPayload.resultId, column: 'net_sales' }],
          },
          {
            type: 'chart',
            id: 'ch1',
            resultId: modelToolPayload.resultId,
            chartType: 'bar',
            xColumn: 'month',
            series: [{ column: 'net_sales', label: 'Net Sales' }],
            groupByColumn: 'currency',
          },
        ],
      },
      {
        toolCallId: 'tc-pres-1',
        runtime: {
          conversationId: run.conversationId,
          taskId: run.taskId,
          ownerUserId: admin.userId,
          ownerUsername: admin.username,
          modelId: model.modelId,
          providerId: model.providerId,
          taskSalt: 'salt-1',
          dataSourceScope: { mode: 'single', dataSourceId: demoId },
        },
      },
    );
    expect(presentOut.isError).toBeUndefined();
    expect(presentOut.modelPayload).toMatchObject({
      blockCount: 2,
      validatedResultIds: [modelToolPayload.resultId],
    });
  });

  it('enforces controlled_aggregate downgrade/block and controlled_detail masking/blocking on outbound HTTP payloads', async () => {
    const admin = await seedUser('admin_egress', [ADMIN_ROLE_ID]);
    const demoId = await provisionDemo(admin);
    await grantDataSourceUse(admin.userId, demoId, admin.userId);
    const model = await seedModel({
      protocol: 'openai_chat_completions',
      baseUrl: `${openAiMock.baseUrl}/v1`,
      roleId: ADMIN_ROLE_ID,
      createdBy: admin.userId,
    });

    // 1. controlled_aggregate: detail query downgraded (user sees rows, model gets zero values)
    openAiMock.setScript([
      {
        type: 'tool_calls',
        calls: [
          {
            id: 'agg-d1',
            name: 'run_readonly_query',
            arguments: {
              dataSourceId: demoId,
              sql: `SELECT o.order_no, o.total_amount FROM public.orders o ORDER BY o.id ASC LIMIT 3`,
              purpose: 'Detail rows under aggregate policy',
              intent: 'detail',
            },
          },
        ],
      },
      { type: 'text', text: 'Downgraded.' },
    ]);
    await createTaskAndRun({
      userId: admin.userId,
      providerId: model.providerId,
      modelId: model.modelId,
      protocol: 'openai_chat_completions',
      scope: { mode: 'single', dataSourceId: demoId },
      content: '查看订单明细',
    });
    const downgradePayload = parseToolMessagesFromOpenAiBody(openAiMock.getCapturedBodies()[1]!)[0] as {
      egressDecision: string;
      rows?: unknown;
      resultId: string;
    };
    expect(downgradePayload.egressDecision).toBe('downgraded_to_user_only');
    expect(downgradePayload.rows).toBeUndefined();
    const dataset = buildDemoDataset();
    expect(openAiMock.getCapturedBodies()[1]).not.toContain(dataset.orders[0]!.orderNo);

    // 2. controlled_aggregate: block_egress column in GROUP BY / MAX is blocked
    await setColumnEgress(demoId, 'customers', 'full_name', 'block_egress', null);
    openAiMock.setScript([
      {
        type: 'tool_calls',
        calls: [
          {
            id: 'agg-b1',
            name: 'run_readonly_query',
            arguments: {
              dataSourceId: demoId,
              sql: `SELECT MAX(c.full_name) AS max_name FROM public.customers c`,
              purpose: 'Attempt side channel MAX on blocked column',
              intent: 'aggregate',
            },
          },
        ],
      },
      { type: 'text', text: 'Blocked.' },
    ]);
    await createTaskAndRun({
      userId: admin.userId,
      providerId: model.providerId,
      modelId: model.modelId,
      protocol: 'openai_chat_completions',
      scope: { mode: 'single', dataSourceId: demoId },
      content: '按客户名最大值统计',
    });
    const blockPayload = parseToolMessagesFromOpenAiBody(openAiMock.getCapturedBodies()[1]!)[0] as {
      egressDecision: string;
      rows?: unknown;
    };
    expect(blockPayload.egressDecision).toBe('blocked');
    expect(blockPayload.rows).toBeUndefined();
    for (const c of dataset.customers) {
      expect(openAiMock.getCapturedBodies()[1]).not.toContain(c.fullName);
    }

    // 3. controlled_detail: masked (hash) + block_egress (omitted)
    await setEgressPolicy(demoId, 'controlled_detail');
    await setColumnEgress(demoId, 'customers', 'full_name', 'masked', 'hash');
    await setColumnEgress(demoId, 'customers', 'customer_code', 'block_egress', null);
    openAiMock.setScript([
      {
        type: 'tool_calls',
        calls: [
          {
            id: 'det-1',
            name: 'run_readonly_query',
            arguments: {
              dataSourceId: demoId,
              sql: `SELECT c.customer_code, c.full_name, c.region FROM public.customers c ORDER BY c.id ASC LIMIT 3`,
              purpose: 'Detail with masking and blocking',
              intent: 'detail',
            },
          },
        ],
      },
      { type: 'text', text: 'Masked detail.' },
    ]);
    await createTaskAndRun({
      userId: admin.userId,
      providerId: model.providerId,
      modelId: model.modelId,
      protocol: 'openai_chat_completions',
      scope: { mode: 'single', dataSourceId: demoId },
      content: '查看客户样本',
    });
    const detailBody = openAiMock.getCapturedBodies()[1]!;
    const detailPayload = parseToolMessagesFromOpenAiBody(detailBody)[0] as {
      egressDecision: string;
      maskedColumns: string[];
      blockedColumns: string[];
      rows: Array<[string, string]>;
    };
    expect(detailPayload.egressDecision).toBe('detail_allowed');
    expect(detailPayload.maskedColumns).toEqual(['full_name']);
    expect(detailPayload.blockedColumns).toEqual(['customer_code']);
    expect(detailPayload.rows[0]![0]).toMatch(/^anon_[a-f0-9]{8}$/);
    expect(detailBody).not.toContain(dataset.customers[0]!.fullName);
    expect(detailBody).not.toContain(dataset.customers[0]!.customerCode);
  });

  it('blocks sensitive columns, SELECT *, writes, drifted columns, disabled sources, live revocation, and allows creators without sql_workbench.use', async () => {
    const admin = await seedUser('admin_sec', [ADMIN_ROLE_ID]);
    const creator = await seedUser('creator_explore', [CREATOR_ROLE_ID]);
    // Give creator data_source.use (NO sql_workbench.use!) via a custom role.
    const roleRes = await pool.query<{ id: string }>(
      `INSERT INTO abi_role (code, name, description, is_builtin) VALUES ('explore_only', 'Explore only', 'Explore only', false) RETURNING id`,
    );
    const exploreRoleId = roleRes.rows[0]!.id;
    await pool.query(
      `INSERT INTO abi_role_permission (role_id, permission_code) VALUES ($1, 'data_source.use')`,
      [exploreRoleId],
    );
    await pool.query(
      `INSERT INTO abi_role_member (role_id, user_id) VALUES ($1, $2)`,
      [exploreRoleId, creator.userId],
    );

    const demoId = await provisionDemo(admin);
    const grantId = await grantDataSourceUse(creator.userId, demoId, admin.userId);
    const model = await seedModel({
      protocol: 'openai_chat_completions',
      baseUrl: `${openAiMock.baseUrl}/v1`,
      roleId: CREATOR_ROLE_ID,
      createdBy: admin.userId,
    });

    // Creator WITHOUT sql_workbench.use succeeds on valid query & gets blocked on phone / SELECT * / DELETE
    openAiMock.setScript([
      {
        type: 'tool_calls',
        calls: [
          {
            id: 'ok1',
            name: 'run_readonly_query',
            arguments: {
              dataSourceId: demoId,
              sql: MONTHLY_EFFECTIVE_SALES_SQL,
              purpose: 'Creator explore without sql_workbench.use',
              intent: 'aggregate',
            },
          },
          {
            id: 'bad-phone',
            name: 'run_readonly_query',
            arguments: {
              dataSourceId: demoId,
              sql: `SELECT c.phone FROM public.customers c LIMIT 1`,
              purpose: 'Forbidden sensitive column',
              intent: 'detail',
            },
          },
          {
            id: 'bad-star',
            name: 'run_readonly_query',
            arguments: {
              dataSourceId: demoId,
              sql: `SELECT * FROM public.orders LIMIT 1`,
              purpose: 'Forbidden wildcard',
              intent: 'detail',
            },
          },
          {
            id: 'bad-write',
            name: 'run_readonly_query',
            arguments: {
              dataSourceId: demoId,
              sql: `DELETE FROM public.orders`,
              purpose: 'Forbidden write',
              intent: 'detail',
            },
          },
        ],
      },
      { type: 'text', text: 'Handled refusals safely.' },
    ]);

    const run = await createTaskAndRun({
      userId: creator.userId,
      providerId: model.providerId,
      modelId: model.modelId,
      protocol: 'openai_chat_completions',
      scope: { mode: 'single', dataSourceId: demoId },
      content: '探索并尝试越界',
    });
    expect(run.status).toBe('succeeded');
    const results = parseToolMessagesFromOpenAiBody(openAiMock.getCapturedBodies()[1]!);
    expect(results[0]).toMatchObject({ egressDecision: 'aggregate_allowed' });
    expect(results[1]).toHaveProperty('errorCode');
    expect(results[2]).toHaveProperty('errorCode');
    expect(results[3]).toHaveProperty('errorCode');
    // Phone value must NEVER appear in outbound payload.
    expect(openAiMock.getCapturedBodies()[1]).not.toContain('555-0101');

    // Real schema drift: drop discount_amount via abi_demo_owner, re-sync snapshot, then query it.
    const ownerClient = new Client({
      host: DEMO_DB.host,
      port: DEMO_DB.port,
      database: DEMO_DB.database,
      user: DEMO_DB.ownerUser,
      password: DEMO_DB.ownerPassword,
    });
    await ownerClient.connect();
    try {
      await ownerClient.query('ALTER TABLE public.orders DROP COLUMN discount_amount');
    } finally {
      await ownerClient.end();
    }
    await schemaService.syncSchema(demoId, admin, TEST_META);

    openAiMock.setScript([
      {
        type: 'tool_calls',
        calls: [
          {
            id: 'drift-1',
            name: 'run_readonly_query',
            arguments: {
              dataSourceId: demoId,
              sql: `SELECT o.discount_amount FROM public.orders o LIMIT 1`,
              purpose: 'Drifted column',
              intent: 'detail',
            },
          },
        ],
      },
      { type: 'text', text: 'Drift blocked.' },
    ]);
    await createTaskAndRun({
      userId: creator.userId,
      providerId: model.providerId,
      modelId: model.modelId,
      protocol: 'openai_chat_completions',
      scope: { mode: 'single', dataSourceId: demoId },
      content: '查询已漂移列',
    });
    const driftRes = parseToolMessagesFromOpenAiBody(openAiMock.getCapturedBodies()[1]!)[0] as {
      errorCode?: string;
    };
    expect(driftRes.errorCode).toBe('VALIDATION_ERROR');

    // Live revocation: revoke creator's data_source use grant BEFORE tool execution -> blocked & audited.
    await pool.query(`UPDATE abi_resource_grant SET revoked_at = now() WHERE id = $1`, [grantId]);
    openAiMock.setScript([
      {
        type: 'tool_calls',
        calls: [
          {
            id: 'rev-1',
            name: 'run_readonly_query',
            arguments: {
              dataSourceId: demoId,
              sql: MONTHLY_EFFECTIVE_SALES_SQL,
              purpose: 'Should be blocked after live revocation',
              intent: 'aggregate',
            },
          },
        ],
      },
      { type: 'text', text: 'Revoked.' },
    ]);
    await createTaskAndRun({
      userId: creator.userId,
      providerId: model.providerId,
      modelId: model.modelId,
      protocol: 'openai_chat_completions',
      scope: { mode: 'single', dataSourceId: demoId },
      content: '撤权后重试查询',
    });
    const revokedAudit = await pool.query<{ outcome: string; detail: Record<string, unknown> }>(
      `SELECT outcome, detail FROM abi_operation_audit_log
       WHERE action = 'agent.tool_denied' AND actor_user_id = $1
       ORDER BY occurred_at DESC LIMIT 1`,
      [creator.userId],
    );
    expect(revokedAudit.rows[0]?.outcome).toBe('denied');
    expect(revokedAudit.rows[0]?.detail.reason).toBe('data_source_use_revoked');

    // Disabled data source: re-grant admin, disable source, verify tool is blocked & audited.
    await grantDataSourceUse(admin.userId, demoId, admin.userId);
    await pool.query(`UPDATE abi_data_source SET status = 'disabled' WHERE id = $1`, [demoId]);
    const modelAdmin = await seedModel({
      protocol: 'openai_chat_completions',
      baseUrl: `${openAiMock.baseUrl}/v1`,
      roleId: ADMIN_ROLE_ID,
      createdBy: admin.userId,
    });
    openAiMock.setScript([
      {
        type: 'tool_calls',
        calls: [
          {
            id: 'dis-1',
            name: 'inspect_catalog_semantics',
            arguments: { dataSourceId: demoId },
          },
        ],
      },
      { type: 'text', text: 'Disabled.' },
    ]);
    await createTaskAndRun({
      userId: admin.userId,
      providerId: modelAdmin.providerId,
      modelId: modelAdmin.modelId,
      protocol: 'openai_chat_completions',
      scope: { mode: 'single', dataSourceId: demoId },
      content: '停用后查看目录',
    });
    const disabledAudit = await pool.query<{ outcome: string; detail: Record<string, unknown> }>(
      `SELECT outcome, detail FROM abi_operation_audit_log
       WHERE action = 'agent.tool_denied' AND actor_user_id = $1
       ORDER BY occurred_at DESC LIMIT 1`,
      [admin.userId],
    );
    expect(disabledAudit.rows[0]?.outcome).toBe('denied');
    expect(disabledAudit.rows[0]?.detail.reason).toBe('data_source_inactive');

    // Re-enable source and verify MID-TASK revocation blocks the 2nd tool call immediately inside one running task.
    await pool.query(`UPDATE abi_data_source SET status = 'active' WHERE id = $1`, [demoId]);
    const midRevokeGrantId = await grantDataSourceUse(creator.userId, demoId, admin.userId);
    openAiMock.setScript([
      {
        type: 'tool_calls',
        calls: [{ id: 'mid-1', name: 'inspect_catalog_semantics', arguments: { dataSourceId: demoId } }],
      },
      {
        type: 'tool_calls',
        beforeRespond: async () => {
          // Deterministically revoke data_source use grant right after tool #1 succeeded, before tool #2 executes.
          await pool.query(`UPDATE abi_resource_grant SET revoked_at = now() WHERE id = $1`, [
            midRevokeGrantId,
          ]);
        },
        calls: [
          {
            id: 'mid-2',
            name: 'run_readonly_query',
            arguments: {
              dataSourceId: demoId,
              sql: MONTHLY_EFFECTIVE_SALES_SQL,
              purpose: 'Must be blocked after mid-task revocation',
              intent: 'aggregate',
            },
          },
        ],
      },
      { type: 'text', text: 'Revoked mid-task.' },
    ]);
    const midRun = await createTaskAndRun({
      userId: creator.userId,
      providerId: model.providerId,
      modelId: model.modelId,
      protocol: 'openai_chat_completions',
      scope: { mode: 'single', dataSourceId: demoId },
      content: '任务执行中撤权测试',
    });
    expect(midRun.status).toBe('succeeded');
    const midBodyAfterRevoke = openAiMock.getCapturedBodies()[2]!;
    expect(midBodyAfterRevoke).toContain('revoked or denied');
    const midQrRows = await pool.query(
      `SELECT id FROM abi_exploration_query_result WHERE task_id = $1`,
      [midRun.taskId],
    );
    expect(midQrRows.rows).toHaveLength(0);
  });

  it('gracefully terminates Pi loop on request_clarification without running subsequent queries and sets reasonCode = clarification_required', async () => {
    const admin = await seedUser('admin_clarify', [ADMIN_ROLE_ID]);
    const demoId = await provisionDemo(admin);
    await grantDataSourceUse(admin.userId, demoId, admin.userId);
    const model = await seedModel({
      protocol: 'openai_chat_completions',
      baseUrl: `${openAiMock.baseUrl}/v1`,
      roleId: ADMIN_ROLE_ID,
      createdBy: admin.userId,
    });

    openAiMock.setScript([
      {
        type: 'tool_calls',
        calls: [
          {
            id: 'clr-1',
            name: 'request_clarification',
            arguments: {
              question: '请问「销售额」是否排除已取消订单？',
              ambiguityTags: ['metric_definition'],
              options: [
                { id: 'completed_only', label: '仅已完结订单' },
                { id: 'all_orders', label: '包含已取消订单' },
              ],
              allowFreeText: true,
            },
          },
          {
            id: 'should-skip',
            name: 'run_readonly_query',
            arguments: {
              dataSourceId: demoId,
              sql: MONTHLY_EFFECTIVE_SALES_SQL,
              purpose: 'Must NOT execute after clarification',
              intent: 'aggregate',
            },
          },
        ],
      },
      { type: 'text', text: 'Should never reach turn 2!' },
    ]);

    const run = await createTaskAndRun({
      userId: admin.userId,
      providerId: model.providerId,
      modelId: model.modelId,
      protocol: 'openai_chat_completions',
      scope: { mode: 'single', dataSourceId: demoId },
      content: '帮我看下销售额',
    });

    expect(run.status).toBe('succeeded');
    expect(run.reasonCode).toBe('clarification_required');
    expect(openAiMock.getCapturedBodies()).toHaveLength(1); // Loop ended immediately after turn 1!

    const clarRows = await pool.query<{ status: string; question: string }>(
      `SELECT status, question FROM abi_exploration_clarification WHERE task_id = $1`,
      [run.taskId],
    );
    expect(clarRows.rows).toHaveLength(1);
    expect(clarRows.rows[0]!.status).toBe('open');

    // No query result must have been persisted.
    const qrRows = await pool.query(
      `SELECT id FROM abi_exploration_query_result WHERE task_id = $1`,
      [run.taskId],
    );
    expect(qrRows.rows).toHaveLength(0);
  });

  it('escapes LIKE wildcards in list_data_sources search and rejects present_analysis when referenced resultId belongs to a revoked/unlisted source', async () => {
    const admin = await seedUser('admin_guard_fix', [ADMIN_ROLE_ID]);
    const creator = await seedUser('creator_guard_fix', [CREATOR_ROLE_ID]);
    const roleRes = await pool.query<{ id: string }>(
      `INSERT INTO abi_role (code, name, description, is_builtin) VALUES ('explore_guard_fix', 'Explore Guard Fix', 'Explore Guard Fix', false) RETURNING id`,
    );
    const exploreRoleId = roleRes.rows[0]!.id;
    await pool.query(
      `INSERT INTO abi_role_permission (role_id, permission_code) VALUES ($1, 'data_source.use')`,
      [exploreRoleId],
    );
    await pool.query(
      `INSERT INTO abi_role_member (role_id, user_id) VALUES ($1, $2)`,
      [exploreRoleId, creator.userId],
    );
    const demoA = await provisionDemo(admin);
    const demoBRes = await pool.query<{ id: string }>(
      `INSERT INTO abi_data_source (
         name, dialect, host, port, database_name, default_schema, username,
         status, egress_policy, allow_export, created_by, updated_by
       )
       SELECT 'Second Source', dialect, host, port, database_name, default_schema, username,
              'active', 'controlled_aggregate', true, $1, $1
       FROM abi_data_source WHERE id = $2
       RETURNING id`,
      [admin.userId, demoA],
    );
    const demoB = demoBRes.rows[0]!.id;
    await grantDataSourceUse(creator.userId, demoA, admin.userId);
    await grantDataSourceUse(creator.userId, demoB, admin.userId);
    const model = await seedModel({
      protocol: 'openai_chat_completions',
      baseUrl: `${openAiMock.baseUrl}/v1`,
      roleId: CREATOR_ROLE_ID,
      createdBy: admin.userId,
    });

    // 1. list_data_sources with literal "%" wildcard must match nothing instead of all sources
    openAiMock.setScript([
      {
        type: 'tool_calls',
        calls: [{ id: 'ls-wild', name: 'list_data_sources', arguments: { search: '%' } }],
      },
      { type: 'text', text: 'Done.' },
    ]);
    const wildRun = await createTaskAndRun({
      userId: creator.userId,
      providerId: model.providerId,
      modelId: model.modelId,
      protocol: 'openai_chat_completions',
      scope: { mode: 'authorized_all' },
      content: 'Search wildcard',
    });
    expect(wildRun.status).toBe('succeeded');
    expect(openAiMock.getCapturedBodies()[1]!).not.toContain('Second Source');

    // 2. present_analysis claiming disclosures.dataSourceIds=[demoA] while referencing a resultId owned by demoB
    const convRes = await pool.query<{ id: string }>(
      `INSERT INTO abi_agent_conversation (
         owner_user_id, client_creation_id, title, active_data_source_mode, active_data_source_id
       ) VALUES ($1, $2, 'Pres Guard', 'authorized_all', NULL) RETURNING id`,
      [creator.userId, randomUUID()],
    );
    const convId = convRes.rows[0]!.id;
    const taskRes = await pool.query<{ id: string }>(
      `INSERT INTO abi_agent_task (
         conversation_id, owner_user_id, client_request_id, request_fingerprint_version,
         request_fingerprint, action, status, model_id, provider_id,
         input_snapshot, config_snapshot, next_event_seq, accepted_at, created_at, updated_at
       ) VALUES ($1, $2, $3, 1, $4, 'send', 'accepted', $5, $6, $7::jsonb, $8::jsonb, 2, now(), now(), now())
       RETURNING id`,
      [
        convId,
        creator.userId,
        randomUUID(),
        '0'.repeat(64),
        model.modelId,
        model.providerId,
        JSON.stringify({
          action: 'send',
          content: 'Present',
          effectiveContent: 'Present',
          dataSourceScope: { mode: 'authorized_all' },
        }),
        JSON.stringify({
          modelId: model.modelId,
          providerId: model.providerId,
          providerName: 'Mock',
          protocol: 'openai_chat_completions',
          upstreamModelId: 'mock-model',
          displayName: 'Mock Model',
          providerConfigVersion: 1,
          modelConfigVersion: 1,
          contextWindowTokens: 32768,
          maxOutputTokens: 4096,
          currency: 'USD',
          inputPricePerMillion: null,
          outputPricePerMillion: null,
          cacheReadPricePerMillion: null,
          cacheWritePricePerMillion: null,
        }),
      ],
    );
    const taskId = taskRes.rows[0]!.id;
    const resultId = randomUUID();
    await pool.query(
      `INSERT INTO abi_exploration_query_result (
         id, conversation_id, task_id, owner_user_id, data_source_id, data_source_name,
         dialect, sql_text, sql_fingerprint, param_names, referenced_columns, columns, rows,
         row_count, rows_byte_size, truncated, duration_ms, egress_policy_applied, egress_decision, expires_at
       ) VALUES (
         $1, $2, $3, $4, $5, 'Second Source',
         'postgresql', 'SELECT 1 AS c', $6, '[]'::jsonb, '[]'::jsonb,
         '[{"name":"c","logicalType":"integer"}]'::jsonb, '[[1]]'::jsonb,
         1, 5, false, 1, 'controlled_aggregate', 'aggregate_allowed', now() + interval '7 days'
       )`,
      [resultId, convId, taskId, creator.userId, demoB, 'a'.repeat(64)],
    );
    // Revoke access to demoB right before present_analysis runs
    await pool.query(
      `UPDATE abi_resource_grant SET revoked_at = now() WHERE subject_id = $1 AND resource_id = $2`,
      [creator.userId, demoB],
    );

    openAiMock.setScript([
      {
        type: 'tool_calls',
        calls: [
          {
            id: 'pres-spoof',
            name: 'present_analysis',
            arguments: {
              title: 'Spoofed Disclosure',
              disclosures: { dataSourceIds: [demoA] },
              blocks: [{ type: 'table', id: 't1', resultId, columns: [{ column: 'c' }] }],
            },
          },
        ],
      },
      { type: 'text', text: 'Handled.' },
    ]);
    expect(await runner.runTask(taskId)).toBe('succeeded');
    expect(openAiMock.getCapturedBodies()[1]!).toContain('revoked or denied');
    const savedPres = await pool.query(
      `SELECT id FROM abi_exploration_presentation WHERE task_id = $1`,
      [taskId],
    );
    expect(savedPres.rows).toHaveLength(0);
  });
});
