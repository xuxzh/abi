import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AvailableModelCatalogResponseSchema,
  ConfirmSemanticEntriesResponseSchema,
  ConfirmedSemanticCatalogResponseSchema,
  DemoSourceProvisionResponseSchema,
  GenerateSemanticSuggestionsResponseSchema,
  SemanticCatalogManageResponseSchema,
} from '@abi/shared';
import { RequestMethod, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import cookieParser from 'cookie-parser';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AppModule } from '../../src/app.module.js';
import { CLOCK, type Clock } from '../../src/core/clock/clock.js';
import { APP_CONFIG, type AppConfig, type DemoDbConfig } from '../../src/core/config/app-config.js';
import { applyMigrations } from '../../src/core/database/migration-runner.js';
import { requestContextMiddleware } from '../../src/core/http/request-context.middleware.js';
import { DNS_LOOKUP, type DnsLookup } from '../../src/data/connection-security-guard.service.js';
import { buildDemoDataset } from '../../src/data/demo-source.dataset.js';
import { PasswordService } from '../../src/identity/password.service.js';
import { RateLimitService } from '../../src/identity/rate-limit.service.js';

const { Pool } = pg;
const TEST_DB_URL = process.env.ABI_TEST_DB_URL?.trim();
if (!TEST_DB_URL) {
  throw new Error(
    'ABI_TEST_DB_URL must be explicitly set to an isolated PostgreSQL 18 test database.',
  );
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
  if (
    !host ||
    !Number.isInteger(port) ||
    !database ||
    !ownerUser ||
    !ownerPassword ||
    !roUser ||
    !roPassword
  ) {
    throw new Error(
      'DEMO_DB_* environment variables must be set (run via scripts/with-ephemeral-pg.mjs).',
    );
  }
  return { host, port, database, ownerUser, ownerPassword, roUser, roPassword };
}

const DEMO_DB = resolveDemoDbFromEnv();
const API_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const MIGRATIONS_DIR = resolve(API_ROOT, 'src/core/database/migrations');
const ADMIN_ROLE_ID = 'a1b00000-0000-4000-8000-000000000001';

interface MockServerHandle {
  readonly baseUrl: string;
  readonly capturedBodies: string[];
  setReplyText: (text: string) => void;
  close: () => Promise<void>;
}

async function startDualMockServer(
  protocol: 'openai_chat_completions' | 'anthropic_messages',
  initialReplyText: string,
): Promise<MockServerHandle> {
  const capturedBodies: string[] = [];
  let replyText = initialReplyText;

  const handler = (req: IncomingMessage, res: ServerResponse, body: string) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    if (protocol === 'openai_chat_completions') {
      if (pathname !== '/v1/chat/completions') {
        res.writeHead(404).end();
        return;
      }
      capturedBodies.push(body);
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const mid = Math.max(1, Math.floor(replyText.length / 2));
      res.write(
        `data: ${JSON.stringify({
          id: 'oai-sem-1',
          object: 'chat.completion.chunk',
          model: 'mock-gpt',
          choices: [
            {
              index: 0,
              delta: { role: 'assistant', content: replyText.slice(0, mid) },
              finish_reason: null,
            },
          ],
        })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({
          id: 'oai-sem-1',
          object: 'chat.completion.chunk',
          model: 'mock-gpt',
          choices: [
            {
              index: 0,
              delta: { content: replyText.slice(mid) },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 1000, completion_tokens: 500, total_tokens: 1500 },
        })}\n\n`,
      );
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    if (pathname !== '/v1/messages') {
      res.writeHead(404).end();
      return;
    }
    capturedBodies.push(body);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(
      `event: message_start\ndata: ${JSON.stringify({
        type: 'message_start',
        message: {
          id: 'msg_sem_1',
          type: 'message',
          role: 'assistant',
          content: [],
          model: 'mock-claude',
          stop_reason: null,
          usage: { input_tokens: 2000, output_tokens: 0 },
        },
      })}\n\n`,
    );
    res.write(
      `event: content_block_start\ndata: ${JSON.stringify({
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'text', text: '' },
      })}\n\n`,
    );
    res.write(
      `event: content_block_delta\ndata: ${JSON.stringify({
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: replyText },
      })}\n\n`,
    );
    res.write(
      `event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`,
    );
    res.write(
      `event: message_delta\ndata: ${JSON.stringify({
        type: 'message_delta',
        delta: { stop_reason: 'end_turn', stop_sequence: null },
        usage: { output_tokens: 400 },
      })}\n\n`,
    );
    res.write(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
    res.end();
  };

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => handler(req, res, Buffer.concat(chunks).toString('utf8')));
  });
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const address = server.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    capturedBodies,
    setReplyText: (text: string) => {
      replyText = text;
    },
    close: () =>
      new Promise<void>((resolveClose, reject) => {
        server.close((err) => (err ? reject(err) : resolveClose()));
      }),
  };
}

function buildSuggestionJson(opts?: { termName?: string; includeOutOfScope?: boolean }): string {
  const termName = opts?.termName ?? 'AI 建议平均订单金额';
  const payload = {
    tables: [
      {
        database: 'abi_demo',
        schema: 'public',
        table: 'orders',
        displayName: '试图覆盖已确认订单表',
        description: 'SHOULD_NEVER_OVERWRITE_CONFIRMED',
        aliases: ['覆盖测试'],
      },
    ],
    columns: [
      {
        database: 'abi_demo',
        schema: 'public',
        table: 'orders',
        column: 'order_no',
        displayName: '订单编号(AI)',
        description: '订单唯一业务编号',
        aliases: ['单号'],
        semanticRole: 'identifier',
      },
      ...(opts?.includeOutOfScope
        ? [
            {
              database: 'abi_demo',
              schema: 'public',
              table: 'customers',
              column: 'phone',
              displayName: '手机号(越界)',
              description: 'MUST_BE_REJECTED',
            },
          ]
        : []),
    ],
    relations: opts?.includeOutOfScope
      ? [
          {
            source: { database: 'abi_demo', schema: 'public', table: 'orders', column: 'customer_id' },
            target: { database: 'abi_demo', schema: 'public', table: 'customers', column: 'phone' },
            joinType: 'left',
            cardinality: 'many_to_one',
            description: 'MUST_BE_REJECTED_REL',
          },
        ]
      : [],
    terms: [
      {
        kind: 'metric',
        code: 'ai_avg_order_amount',
        name: termName,
        aliases: ['客单价'],
        definition: '已完成订单的平均金额，须按币种分别统计',
        filterSql: "orders.status = 'completed'",
        aggregationSql: 'AVG(orders.total_amount)',
        referencedColumns: [
          { database: 'abi_demo', schema: 'public', table: 'orders', column: 'status' },
          { database: 'abi_demo', schema: 'public', table: 'orders', column: 'total_amount' },
          { database: 'abi_demo', schema: 'public', table: 'orders', column: 'currency' },
        ],
        unit: '元',
        currencyNote: '按 CNY / USD 分别计算',
      },
      ...(opts?.includeOutOfScope
        ? [
            {
              kind: 'term',
              code: 'out_of_scope_phone',
              name: '越界敏感术语',
              definition: '引用了未批准列',
              referencedColumns: [
                { database: 'abi_demo', schema: 'public', table: 'customers', column: 'phone' },
              ],
            },
          ]
        : []),
    ],
  };
  return JSON.stringify(payload);
}

describe('M4-3 AI semantic suggestions workflow (real PG 18 + dual-protocol mock HTTP)', () => {
  let adminPool: pg.Pool;
  let storageDir: string;
  let app: INestApplication;
  let baseUrl: string;
  let passwords: PasswordService;
  let rateLimits: RateLimitService;
  let openAiMock: MockServerHandle;
  let anthropicMock: MockServerHandle;

  let currentNow = new Date('2026-12-31T15:00:00.000Z');
  const testClock: Clock = { now: () => currentNow };

  const stubDnsLookup: DnsLookup = async (hostname: string) => {
    if (hostname === '127.0.0.1') return [{ address: '127.0.0.1', family: 4 }];
    return [{ address: '10.20.30.40', family: 4 }];
  };

  function makeConfig(): AppConfig {
    return {
      nodeEnv: 'test',
      port: 0,
      host: '127.0.0.1',
      platformDbUrl: DB_URL,
      platformDbPoolMax: 6,
      jwtSecret: 'm4-t42-integration-jwt-secret-32-chars!!',
      dataSourceSecretKey: Buffer.alloc(32, 42).toString('base64'),
      modelSecretKey: Buffer.alloc(32, 43).toString('base64'),
      bootstrapAdminToken: 'bootstrap-secret-token-for-m4-t42-tests-64-chars-abcdef0123456789',
      accessTokenTtlSeconds: 900,
      authRateLimitEnabled: true,
      authRateLimitWindowSeconds: 60,
      authRateLimitMaxAttempts: 50,
      storagePath: storageDir,
      sandboxStatus: 'placeholder',
      modelConfigured: true,
      dmdbModulePath: null,
      demoDb: DEMO_DB,
    };
  }

  async function resetState(): Promise<void> {
    currentNow = new Date('2026-12-31T15:00:00.000Z');
    openAiMock.capturedBodies.length = 0;
    anthropicMock.capturedBodies.length = 0;
    openAiMock.setReplyText(buildSuggestionJson({ includeOutOfScope: true }));
    anthropicMock.setReplyText(
      buildSuggestionJson({ termName: 'Anthropic 建议指标', includeOutOfScope: false }),
    );
    rateLimits.clearAll();
    await adminPool.query('DELETE FROM abi_agent_rate_bucket');
    await adminPool.query('DELETE FROM abi_model_usage');
    await adminPool.query('DELETE FROM abi_model');
    await adminPool.query('DELETE FROM abi_model_provider_secret');
    await adminPool.query('DELETE FROM abi_model_provider');
    await adminPool.query('DELETE FROM abi_semantic_table');
    await adminPool.query('DELETE FROM abi_semantic_column');
    await adminPool.query('DELETE FROM abi_semantic_relation');
    await adminPool.query('DELETE FROM abi_semantic_term');
    await adminPool.query('DELETE FROM abi_data_source_approved_column');
    await adminPool.query('DELETE FROM abi_data_source_schema_snapshot');
    await adminPool.query('DELETE FROM abi_data_source_secret');
    await adminPool.query('DELETE FROM abi_data_source');
    await adminPool.query('DELETE FROM abi_resource_grant');
    await adminPool.query('DELETE FROM abi_user_session');
    await adminPool.query('DELETE FROM abi_role_member');
    await adminPool.query('DELETE FROM abi_role WHERE is_builtin = false');
    await adminPool.query('DELETE FROM abi_operation_audit_log');
    await adminPool.query('DELETE FROM abi_access_log');
    await adminPool.query('DELETE FROM abi_user');
  }

  async function createUserAndLogin(
    username: string,
    opts: { admin?: boolean; permissions?: string[] } = {},
  ): Promise<{ userId: string; roleId: string; accessToken: string }> {
    const password = 'ValidPassword#123';
    const hash = await passwords.hashPassword(password);
    const userRes = await adminPool.query<{ id: string }>(
      `INSERT INTO abi_user (username, display_name, password_hash, status)
       VALUES ($1, $2, $3, 'active')
       RETURNING id`,
      [username, username, hash],
    );
    const userId = userRes.rows[0]!.id;
    let roleId = ADMIN_ROLE_ID;

    if (opts.admin) {
      await adminPool.query(
        'INSERT INTO abi_role_member (user_id, role_id) VALUES ($1, $2)',
        [userId, ADMIN_ROLE_ID],
      );
    } else {
      const roleCode = `role_${username}`;
      const roleRes = await adminPool.query<{ id: string }>(
        `INSERT INTO abi_role (code, name, is_builtin) VALUES ($1, $2, false) RETURNING id`,
        [roleCode, roleCode],
      );
      roleId = roleRes.rows[0]!.id;
      for (const perm of opts.permissions ?? []) {
        await adminPool.query(
          'INSERT INTO abi_role_permission (role_id, permission_code) VALUES ($1, $2)',
          [roleId, perm],
        );
      }
      await adminPool.query(
        'INSERT INTO abi_role_member (user_id, role_id) VALUES ($1, $2)',
        [userId, roleId],
      );
    }

    const loginRes = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
    expect(loginRes.status).toBe(200);
    const body = (await loginRes.json()) as { data: { accessToken: string } };
    return { userId, roleId, accessToken: body.data.accessToken };
  }

  async function seedProviderAndModel(
    adminToken: string,
    protocol: 'openai_chat_completions' | 'anthropic_messages',
    mockBaseUrl: string,
    opts: { currency: 'CNY' | 'USD'; inputPrice: string; outputPrice: string },
  ): Promise<{ providerId: string; modelId: string }> {
    const provRes = await fetch(`${baseUrl}/api/v1/model-providers`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        name: `mock-${protocol}`,
        protocol,
        baseUrl: mockBaseUrl,
        authMode: 'api_key',
        apiKey: `sk-mock-secret-${protocol}`,
        allowPrivateHttp: true,
      }),
    });
    expect(provRes.status).toBe(201);
    const providerId = ((await provRes.json()) as { data: { id: string } }).data.id;

    const modelRes = await fetch(`${baseUrl}/api/v1/model-providers/${providerId}/models`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        upstreamModelId: protocol === 'openai_chat_completions' ? 'mock-gpt' : 'mock-claude',
        displayName: protocol === 'openai_chat_completions' ? 'Mock GPT' : 'Mock Claude',
        contextWindowTokens: 32768,
        maxOutputTokens: 4096,
        currency: opts.currency,
        inputPricePerMillion: opts.inputPrice,
        outputPricePerMillion: opts.outputPrice,
      }),
    });
    expect(modelRes.status).toBe(201);
    const modelId = ((await modelRes.json()) as { data: { id: string } }).data.id;

    // Mark text_ready and streaming_ready so model is chat-ready
    await adminPool.query(
      `UPDATE abi_model SET text_ready = true, streaming_ready = true WHERE id = $1`,
      [modelId],
    );

    return { providerId, modelId };
  }

  async function grantModelToRole(
    adminToken: string,
    modelId: string,
    roleId: string,
  ): Promise<void> {
    const res = await fetch(`${baseUrl}/api/v1/models/${modelId}/grants`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ roleId }),
    });
    expect(res.status).toBe(201);
  }

  async function grantDataSourceAccess(
    adminToken: string,
    userId: string,
    dataSourceId: string,
    action: 'use' | 'manage',
  ): Promise<void> {
    const res = await fetch(`${baseUrl}/api/v1/resource-grants`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        subjectType: 'user',
        subjectId: userId,
        resourceKind: 'data_source',
        resourceId: dataSourceId,
        action,
      }),
    });
    expect(res.status).toBe(201);
  }

  async function provisionDemo(adminToken: string) {
    const res = await fetch(`${baseUrl}/api/v1/data-sources/demo/provision`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(res.status).toBe(200);
    return DemoSourceProvisionResponseSchema.parse(
      ((await res.json()) as { data: unknown }).data,
    );
  }

  function assertNoSensitiveLeak(capturedBodies: string[]): void {
    expect(capturedBodies.length).toBeGreaterThanOrEqual(1);
    const dataset = buildDemoDataset();
    const sensitiveValues = new Set<string>();
    for (const c of dataset.customers) {
      sensitiveValues.add(c.fullName);
      sensitiveValues.add(c.phone);
      sensitiveValues.add(c.email);
      sensitiveValues.add(c.address);
    }
    for (const o of dataset.orders) {
      sensitiveValues.add(o.orderNo);
    }

    for (const body of capturedBodies) {
      // Zero unapproved sensitive column names
      expect(body).not.toMatch(/"phone"|\bphone\b/i);
      expect(body).not.toMatch(/"email"|\bemail\b/i);
      expect(body).not.toMatch(/"address"|\baddress\b/i);
      // Zero business data cell values
      for (const val of sensitiveValues) {
        expect(body).not.toContain(val);
      }
      // Zero draft semantic leakage
      expect(body).not.toContain('MANUAL_DRAFT_SECRET_TEXT');
      // Zero provider secret leakage
      expect(body).not.toContain('sk-mock-secret-');
    }
  }

  beforeAll(async () => {
    storageDir = mkdtempSync(join(tmpdir(), 'abi-m4-t42-'));
    openAiMock = await startDualMockServer('openai_chat_completions', buildSuggestionJson());
    anthropicMock = await startDualMockServer('anthropic_messages', buildSuggestionJson());

    adminPool = new Pool({ connectionString: DB_URL });
    const first = await applyMigrations(adminPool, MIGRATIONS_DIR);
    expect(first.appliedNow.some((n) => n.startsWith('0023_')) || first.skippedCount > 0).toBe(true);
    const second = await applyMigrations(adminPool, MIGRATIONS_DIR);
    expect(second.appliedNow).toEqual([]);

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(APP_CONFIG)
      .useValue(makeConfig())
      .overrideProvider(CLOCK)
      .useValue(testClock)
      .overrideProvider(DNS_LOOKUP)
      .useValue(stubDnsLookup)
      .compile();

    app = moduleRef.createNestApplication();
    app.use(cookieParser());
    app.use(requestContextMiddleware);
    app.setGlobalPrefix('api/v1', {
      exclude: [{ path: 'health', method: RequestMethod.GET }],
    });
    await app.init();
    await app.listen(0, '127.0.0.1');
    const addr = app.getHttpServer().address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    baseUrl = `http://127.0.0.1:${port}`;

    passwords = moduleRef.get(PasswordService);
    rateLimits = moduleRef.get(RateLimitService);
  });

  beforeEach(async () => {
    await resetState();
  });

  afterAll(async () => {
    if (app) await app.close();
    if (openAiMock) await openAiMock.close();
    if (anthropicMock) await anthropicMock.close();
    if (adminPool) await adminPool.end();
    if (storageDir) rmSync(storageDir, { recursive: true, force: true });
  });

  it('generates draft-only AI suggestions on both OpenAI & Anthropic with zero sensitive leak, cost usage, and confirm visibility', async () => {
    const admin = await createUserAndLogin('m4_admin', { admin: true });
    // Data source manager intentionally has NO data_source.use and NO chat.use!
    const manager = await createUserAndLogin('m4_ds_mgr', {
      permissions: ['data_source.manage'],
    });
    const analyst = await createUserAndLogin('m4_analyst', {
      permissions: ['data_source.use'],
    });

    const prov = await provisionDemo(admin.accessToken);
    const demoId = prov.dataSource.id;
    await grantDataSourceAccess(admin.accessToken, manager.userId, demoId, 'manage');
    await grantDataSourceAccess(admin.accessToken, analyst.userId, demoId, 'use');

    const openai = await seedProviderAndModel(
      admin.accessToken,
      'openai_chat_completions',
      `${openAiMock.baseUrl}/v1`,
      { currency: 'CNY', inputPrice: '2.00', outputPrice: '8.00' },
    );
    const anthropic = await seedProviderAndModel(
      admin.accessToken,
      'anthropic_messages',
      anthropicMock.baseUrl,
      { currency: 'USD', inputPrice: '3.00', outputPrice: '15.00' },
    );
    await grantModelToRole(admin.accessToken, openai.modelId, manager.roleId);
    await grantModelToRole(admin.accessToken, anthropic.modelId, manager.roleId);

    // Seed a manual draft that must NOT be leaked to the model and must NOT be overwritten
    const manualDraftRes = await fetch(`${baseUrl}/api/v1/data-sources/${demoId}/semantics/terms`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${manager.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        kind: 'term',
        code: 'manual_draft_term',
        name: '手工草稿术语',
        definition: 'MANUAL_DRAFT_SECRET_TEXT',
        referencedColumns: [],
        status: 'draft',
      }),
    });
    expect(manualDraftRes.status).toBe(201);

    // Remove seeded semantic metadata for orders.order_no so AI can propose it as a new draft
    await adminPool.query(
      `DELETE FROM abi_semantic_column
       WHERE data_source_id = $1 AND table_name = 'orders' AND column_name = 'order_no'`,
      [demoId],
    );

    // Snapshot existing confirmed orders table entry before AI generation
    const beforeManage = SemanticCatalogManageResponseSchema.parse(
      (
        (await (
          await fetch(`${baseUrl}/api/v1/data-sources/${demoId}/semantics`, {
            headers: { Authorization: `Bearer ${manager.accessToken}` },
          })
        ).json()) as { data: unknown }
      ).data,
    );
    const confirmedOrdersBefore = beforeManage.tables.find((t) => t.table === 'orders');
    expect(confirmedOrdersBefore?.status).toBe('confirmed');

    // Manager without chat.use can list authorized models for suggestions
    const modelsRes = await fetch(`${baseUrl}/api/v1/data-sources/${demoId}/semantics/models`, {
      headers: { Authorization: `Bearer ${manager.accessToken}` },
    });
    expect(modelsRes.status).toBe(200);
    const modelsData = AvailableModelCatalogResponseSchema.parse(
      ((await modelsRes.json()) as { data: unknown }).data,
    );
    expect(modelsData.items.map((m) => m.id).sort()).toEqual([anthropic.modelId, openai.modelId].sort());

    // 1. OpenAI generation (includes out-of-scope items + attempt to overwrite confirmed orders table)
    const oaiRes = await fetch(`${baseUrl}/api/v1/data-sources/${demoId}/semantics/suggestions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${manager.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ modelId: openai.modelId }),
    });
    expect(oaiRes.status).toBe(200);
    const oaiResult = GenerateSemanticSuggestionsResponseSchema.parse(
      ((await oaiRes.json()) as { data: unknown }).data,
    );

    expect(oaiResult.createdCount).toBe(2); // orders.order_no + ai_avg_order_amount
    expect(oaiResult.skippedConfirmedCount).toBe(1); // orders table skipped
    expect(oaiResult.rejectedOutOfScopeCount).toBe(3); // phone col + phone rel + phone term
    // 1000 * 2.00 / 1e6 + 500 * 8.00 / 1e6 = 0.002 + 0.004 = 0.00600000 CNY
    expect(oaiResult.usage.currency).toBe('CNY');
    expect(oaiResult.usage.inputTokens).toBe(1000);
    expect(oaiResult.usage.outputTokens).toBe(500);
    expect(oaiResult.usage.estimatedCost).toBe('0.00600000');

    // Outbound HTTP body inspection (OpenAI)
    assertNoSensitiveLeak(openAiMock.capturedBodies);
    expect(openAiMock.capturedBodies[0]).toContain('valid_sales');

    // Verify usage record in PG 18 with purpose = 'semantic_suggestion'
    const usageRows = await adminPool.query<{
      purpose: string;
      status: string;
      estimated_cost: string;
      currency: string;
    }>(
      `SELECT purpose, status, estimated_cost, currency FROM abi_model_usage WHERE id = $1`,
      [oaiResult.usageId],
    );
    expect(usageRows.rows[0]).toEqual({
      purpose: 'semantic_suggestion',
      status: 'succeeded',
      estimated_cost: '0.00600000',
      currency: 'CNY',
    });

    // Verify confirmed orders table was NEVER modified
    const afterManage = SemanticCatalogManageResponseSchema.parse(
      (
        (await (
          await fetch(`${baseUrl}/api/v1/data-sources/${demoId}/semantics`, {
            headers: { Authorization: `Bearer ${manager.accessToken}` },
          })
        ).json()) as { data: unknown }
      ).data,
    );
    const confirmedOrdersAfter = afterManage.tables.find((t) => t.table === 'orders');
    expect(confirmedOrdersAfter).toEqual(confirmedOrdersBefore);

    // Verify generated entries landed as draft + ai_suggested with no confirmation metadata
    const suggestedCol = afterManage.columns.find(
      (c) => c.table === 'orders' && c.column === 'order_no',
    );
    expect(suggestedCol?.status).toBe('draft');
    expect(suggestedCol?.sourceOrigin).toBe('ai_suggested');
    expect(suggestedCol?.confirmedBy).toBeNull();
    expect(suggestedCol?.confirmedAt).toBeNull();

    const suggestedTerm = afterManage.terms.find((t) => t.code === 'ai_avg_order_amount');
    expect(suggestedTerm?.status).toBe('draft');
    expect(suggestedTerm?.sourceOrigin).toBe('ai_suggested');

    // Explore catalog MUST hide all draft entries before confirmation
    const consumerBefore = ConfirmedSemanticCatalogResponseSchema.parse(
      (
        (await (
          await fetch(`${baseUrl}/api/v1/data-sources/${demoId}/semantics/catalog`, {
            headers: { Authorization: `Bearer ${analyst.accessToken}` },
          })
        ).json()) as { data: unknown }
      ).data,
    );
    expect(consumerBefore.columns.some((c) => c.column === 'order_no')).toBe(false);
    expect(consumerBefore.terms.some((t) => t.code === 'ai_avg_order_amount')).toBe(false);

    // 2. Anthropic generation updates existing ai_suggested draft cleanly without creating duplicates
    const antRes = await fetch(`${baseUrl}/api/v1/data-sources/${demoId}/semantics/suggestions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${manager.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ modelId: anthropic.modelId }),
    });
    expect(antRes.status).toBe(200);
    const antResult = GenerateSemanticSuggestionsResponseSchema.parse(
      ((await antRes.json()) as { data: unknown }).data,
    );
    expect(antResult.createdCount).toBe(0);
    expect(antResult.updatedDraftCount).toBe(2);
    expect(antResult.skippedConfirmedCount).toBe(1);
    // 2000 * 3.00 / 1e6 + 400 * 15.00 / 1e6 = 0.006 + 0.006 = 0.01200000 USD
    expect(antResult.usage.currency).toBe('USD');
    expect(antResult.usage.estimatedCost).toBe('0.01200000');

    // Outbound HTTP body inspection (Anthropic)
    assertNoSensitiveLeak(anthropicMock.capturedBodies);

    // Confirm drafts explicitly via existing POST /semantics/confirm
    const confirmRes = await fetch(`${baseUrl}/api/v1/data-sources/${demoId}/semantics/confirm`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${manager.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ entries: oaiResult.entries }),
    });
    expect(confirmRes.status).toBe(200);
    const confirmBody = ConfirmSemanticEntriesResponseSchema.parse(
      ((await confirmRes.json()) as { data: unknown }).data,
    );
    expect(confirmBody.confirmedCount).toBe(2);

    // Explore catalog immediately reflects confirmed entries
    const consumerAfter = ConfirmedSemanticCatalogResponseSchema.parse(
      (
        (await (
          await fetch(`${baseUrl}/api/v1/data-sources/${demoId}/semantics/catalog`, {
            headers: { Authorization: `Bearer ${analyst.accessToken}` },
          })
        ).json()) as { data: unknown }
      ).data,
    );
    expect(consumerAfter.columns.some((c) => c.column === 'order_no')).toBe(true);
    expect(
      consumerAfter.terms.find((t) => t.code === 'ai_avg_order_amount')?.name,
    ).toBe('Anthropic 建议指标');

    // Operation audit recorded allowed actions without leaking secrets
    const audits = await adminPool.query<{ action: string; outcome: string; detail: unknown }>(
      `SELECT action, outcome, detail FROM abi_operation_audit_log
       WHERE action IN ('semantic_catalog.ai_suggest', 'semantic_catalog.confirm')
       ORDER BY occurred_at ASC`,
    );
    expect(audits.rows.filter((a) => a.action === 'semantic_catalog.ai_suggest')).toHaveLength(2);
    expect(audits.rows.filter((a) => a.action === 'semantic_catalog.confirm')).toHaveLength(1);
    expect(JSON.stringify(audits.rows)).not.toContain('sk-mock-secret-');
  });

  it('denies unauthorized data source or model (even for admin) with denied audit, and enforces per-admin rate limit & invalid output rejection', async () => {
    const admin = await createUserAndLogin('m4_admin2', { admin: true });
    const outsider = await createUserAndLogin('m4_outsider', {
      permissions: ['data_source.manage'],
    });
    const prov = await provisionDemo(admin.accessToken);
    const demoId = prov.dataSource.id;

    const openai = await seedProviderAndModel(
      admin.accessToken,
      'openai_chat_completions',
      `${openAiMock.baseUrl}/v1`,
      { currency: 'CNY', inputPrice: '1.00', outputPrice: '2.00' },
    );

    // 1. Outsider lacks ResourceGrant(manage) -> 403 + denied audit
    const noDsRes = await fetch(`${baseUrl}/api/v1/data-sources/${demoId}/semantics/suggestions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${outsider.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ modelId: openai.modelId }),
    });
    expect(noDsRes.status).toBe(403);

    // 2. Admin lacks role ResourceGrant(model, 'use') -> 403 + denied audit (NO admin bypass)
    const noModelRes = await fetch(`${baseUrl}/api/v1/data-sources/${demoId}/semantics/suggestions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${admin.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ modelId: openai.modelId }),
    });
    expect(noModelRes.status).toBe(403);
    expect(openAiMock.capturedBodies).toHaveLength(0);

    const deniedAudits = await adminPool.query<{ action: string; outcome: string }>(
      `SELECT action, outcome FROM abi_operation_audit_log
       WHERE action = 'semantic_catalog.ai_suggest' AND outcome = 'denied'`,
    );
    expect(deniedAudits.rows).toHaveLength(2);

    // Grant model use to admin role
    await grantModelToRole(admin.accessToken, openai.modelId, admin.roleId);

    // 3. Invalid model output fails with 400 and records failed audit + usage
    openAiMock.setReplyText('not valid json');
    const badOutRes = await fetch(`${baseUrl}/api/v1/data-sources/${demoId}/semantics/suggestions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${admin.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ modelId: openai.modelId }),
    });
    expect(badOutRes.status).toBe(400);

    // 4. Rate limit: 4 more allowed calls hit 5/min cap, 6th returns 429 with Retry-After
    openAiMock.setReplyText(buildSuggestionJson());
    for (let i = 0; i < 4; i += 1) {
      const okRes = await fetch(`${baseUrl}/api/v1/data-sources/${demoId}/semantics/suggestions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${admin.accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ modelId: openai.modelId }),
      });
      expect(okRes.status).toBe(200);
    }

    const limitedRes = await fetch(`${baseUrl}/api/v1/data-sources/${demoId}/semantics/suggestions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${admin.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ modelId: openai.modelId }),
    });
    expect(limitedRes.status).toBe(429);
    expect(Number(limitedRes.headers.get('retry-after'))).toBeGreaterThan(0);

    // Advance controllable clock into the next natural minute -> allowed again
    currentNow = new Date(currentNow.getTime() + 61_000);
    const recoveredRes = await fetch(
      `${baseUrl}/api/v1/data-sources/${demoId}/semantics/suggestions`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${admin.accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ modelId: openai.modelId }),
      },
    );
    expect(recoveredRes.status).toBe(200);
  });
});
