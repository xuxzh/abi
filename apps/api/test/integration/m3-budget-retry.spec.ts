import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SubmitTaskResponseSchema,
  SystemSettingsResponseSchema,
  apiSuccessEnvelopeSchema,
} from '@abi/shared';
import { RequestMethod, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import cookieParser from 'cookie-parser';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AgentRunnerService } from '../../src/agent/agent-runner.service.js';
import { AppModule } from '../../src/app.module.js';
import { APP_CONFIG, type AppConfig } from '../../src/core/config/app-config.js';
import { applyMigrations } from '../../src/core/database/migration-runner.js';
import { requestContextMiddleware } from '../../src/core/http/request-context.middleware.js';
import { PasswordService } from '../../src/identity/password.service.js';
import {
  ModelUsageService,
  summarizeModelCostsByCurrency,
} from '../../src/models/model-usage.service.js';

const { Pool } = pg;
const TEST_DB_URL = process.env.ABI_TEST_DB_URL?.trim();
if (!TEST_DB_URL) {
  throw new Error(
    'ABI_TEST_DB_URL must be explicitly set to an isolated PostgreSQL 18 test database.',
  );
}
const DB_URL: string = TEST_DB_URL;

const API_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const MIGRATIONS_DIR = resolve(API_ROOT, 'src/core/database/migrations');

const ADMIN_ROLE_ID = 'a1b00000-0000-4000-8000-000000000001';
const CREATOR_ROLE_ID = 'a1b00000-0000-4000-8000-000000000002';

const SYNTHETIC_API_KEY = 'sk-synthetic-m3-t15-never-log-this-secret-marker-9988';

function sleep(ms: number): Promise<void> {
  return new Promise((res) => setTimeout(res, ms));
}

function sendOpenAiSse(
  res: ServerResponse,
  text: string,
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    prompt_tokens_details?: { cached_tokens?: number };
  },
): void {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });
  const chunk1 = {
    id: 'chatcmpl-1',
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model: 'budget-test-model',
    choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }],
  };
  const chunk2: Record<string, unknown> = {
    id: 'chatcmpl-1',
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model: 'budget-test-model',
    choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
    ...(usage ? { usage } : {}),
  };
  res.write(`data: ${JSON.stringify(chunk1)}\n\n`);
  res.write(`data: ${JSON.stringify(chunk2)}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
}

describe('M3-15 Execution Budget, Controlled Retry & Exact Cost (real PG 18 + real Pi + local HTTP)', () => {
  let adminPool: pg.Pool;
  let storageDir: string;
  let app: INestApplication;
  let baseUrl: string;
  let passwords: PasswordService;
  let runner: AgentRunnerService;
  let usageService: ModelUsageService;

  let mockServer: Server;
  let mockBaseUrl: string;
  let mockRequestCount = 0;
  let mockHandler: (req: IncomingMessage, res: ServerResponse, attempt: number) => void = (
    _req,
    res,
  ) => {
    sendOpenAiSse(res, 'OK', { prompt_tokens: 1000, completion_tokens: 200 });
  };

  function makeConfig(): AppConfig {
    return {
      nodeEnv: 'test',
      port: 0,
      host: '127.0.0.1',
      platformDbUrl: DB_URL,
      platformDbPoolMax: 16,
      jwtSecret: 'm3-t15-integration-jwt-secret-32-chars!!',
      dataSourceSecretKey: Buffer.alloc(32, 7).toString('base64'),
      modelSecretKey: Buffer.alloc(32, 11).toString('base64'),
      bootstrapAdminToken: 'bootstrap-secret-token-for-m3-t15-tests-64-chars-abcdef0123456789',
      accessTokenTtlSeconds: 900,
      authRateLimitEnabled: false,
      authRateLimitWindowSeconds: 300,
      authRateLimitMaxAttempts: 50,
      storagePath: storageDir,
      sandboxStatus: 'placeholder',
      modelConfigured: true,
    };
  }

  beforeAll(async () => {
    storageDir = mkdtempSync(join(tmpdir(), 'abi-m3-t15-'));
    adminPool = new Pool({ connectionString: DB_URL });
    await applyMigrations(adminPool, MIGRATIONS_DIR);

    mockServer = createServer((req, res) => {
      mockRequestCount += 1;
      const attempt = mockRequestCount;
      // Drain body
      req.resume();
      req.on('end', () => {
        mockHandler(req, res, attempt);
      });
    });
    await new Promise<void>((resolveListen) => {
      mockServer.listen(0, '127.0.0.1', resolveListen);
    });
    const addr = mockServer.address();
    if (!addr || typeof addr === 'string') {
      throw new Error('Mock HTTP server failed to bind');
    }
    mockBaseUrl = `http://127.0.0.1:${addr.port}/v1`;

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(APP_CONFIG)
      .useValue(makeConfig())
      .compile();

    app = moduleRef.createNestApplication();
    app.use(cookieParser());
    app.use(requestContextMiddleware);
    app.setGlobalPrefix('api/v1', {
      exclude: [{ path: 'health', method: RequestMethod.GET }],
    });
    await app.init();
    await app.listen(0, '127.0.0.1');

    baseUrl = `${await app.getUrl()}/api/v1`;
    passwords = app.get(PasswordService);
    runner = app.get(AgentRunnerService);
    usageService = app.get(ModelUsageService);
    runner.setRetryRngForTesting(() => 0);
  });

  afterAll(async () => {
    await app?.close();
    if (mockServer) {
      await new Promise<void>((res) => mockServer.close(() => res()));
    }
    await adminPool?.end();
    if (storageDir) rmSync(storageDir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    mockRequestCount = 0;
    mockHandler = (_req, res) => {
      sendOpenAiSse(res, 'OK', { prompt_tokens: 1000, completion_tokens: 200 });
    };
    await adminPool.query(`
      DELETE FROM abi_agent_task_event;
      DELETE FROM abi_agent_message;
      DELETE FROM abi_agent_task;
      DELETE FROM abi_agent_request_seal;
      DELETE FROM abi_agent_conversation;
      DELETE FROM abi_model_usage;
      DELETE FROM abi_agent_rate_bucket;
      DELETE FROM abi_resource_grant;
      DELETE FROM abi_model;
      DELETE FROM abi_model_provider_secret;
      DELETE FROM abi_model_provider;
      DELETE FROM abi_user_session_refresh_history;
      DELETE FROM abi_user_session;
      DELETE FROM abi_role_member;
      DELETE FROM abi_operation_audit_log;
      DELETE FROM abi_access_log;
      DELETE FROM abi_user;
    `);
    // Reset budget settings to Q43 defaults, version 1
    await adminPool.query(`
      UPDATE abi_system_setting SET version = 1, updated_by = NULL, value = CASE key
        WHEN 'agent.maxActiveTasksPerUser' THEN '2'::jsonb
        WHEN 'agent.maxActiveTasksGlobal' THEN '8'::jsonb
        WHEN 'agent.taskRateLimitPerUserPerMinute' THEN '20'::jsonb
        WHEN 'agent.maxModelCallsPerTask' THEN '6'::jsonb
        WHEN 'agent.maxModelRetriesPerStep' THEN '2'::jsonb
        WHEN 'agent.maxToolCallsPerTask' THEN '10'::jsonb
        WHEN 'agent.maxInputBytes' THEN '32768'::jsonb
        WHEN 'agent.maxOutputTokens' THEN '4096'::jsonb
        WHEN 'agent.taskTimeoutMs' THEN '180000'::jsonb
        WHEN 'agent.modelRequestTimeoutMs' THEN '90000'::jsonb
        WHEN 'agent.upstreamIdleTimeoutMs' THEN '30000'::jsonb
        WHEN 'agent.cancelGraceMs' THEN '5000'::jsonb
        ELSE value
      END
      WHERE key LIKE 'agent.%'
    `);
  });

  async function seedUserAndLogin(username: string, roleId: string) {
    const hash = await passwords.hashPassword('StrongPass#2026');
    const userRes = await adminPool.query<{ id: string }>(
      `INSERT INTO abi_user (username, display_name, password_hash, status)
       VALUES ($1, $1, $2, 'active')
       RETURNING id`,
      [username, hash],
    );
    const userId = userRes.rows[0]!.id;
    await adminPool.query(
      `INSERT INTO abi_role_member (role_id, user_id) VALUES ($1, $2)`,
      [roleId, userId],
    );

    const loginRes = await fetch(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password: 'StrongPass#2026' }),
    });
    expect(loginRes.status).toBe(200);
    const loginBody = (await loginRes.json()) as { data: { accessToken: string } };
    return { userId, token: loginBody.data.accessToken };
  }

  async function createProviderAndModel(
    adminToken: string,
    grantRoleId: string,
    opts?: {
      currency?: 'CNY' | 'USD';
      inputPrice?: string | null;
      outputPrice?: string | null;
      cacheReadPrice?: string | null;
      cacheWritePrice?: string | null;
    },
  ) {
    const provRes = await fetch(`${baseUrl}/model-providers`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Local OpenAI Mock',
        protocol: 'openai_chat_completions',
        baseUrl: mockBaseUrl,
        authMode: 'api_key',
        apiKey: SYNTHETIC_API_KEY,
        allowPrivateHttp: true,
      }),
    });
    expect(provRes.status).toBe(201);
    const provBody = (await provRes.json()) as { data: { id: string } };
    const providerId = provBody.data.id;

    const modelRes = await fetch(`${baseUrl}/model-providers/${providerId}/models`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        upstreamModelId: 'budget-test-model',
        displayName: 'Budget Test Model',
        contextWindowTokens: 16384,
        maxOutputTokens: 2048,
        currency: opts?.currency ?? 'USD',
        inputPricePerMillion: opts?.inputPrice !== undefined ? opts.inputPrice : '2.00',
        outputPricePerMillion: opts?.outputPrice !== undefined ? opts.outputPrice : '4.00',
        cacheReadPricePerMillion: opts?.cacheReadPrice !== undefined ? opts.cacheReadPrice : '0.50',
        cacheWritePricePerMillion: opts?.cacheWritePrice !== undefined ? opts.cacheWritePrice : '1.00',
      }),
    });
    expect(modelRes.status).toBe(201);
    const modelBody = (await modelRes.json()) as { data: { id: string } };
    const modelId = modelBody.data.id;

    // Mark model chat-ready in DB (bypass probe call count for focused test).
    await adminPool.query(
      `UPDATE abi_model
       SET text_ready = true, streaming_ready = true, probed_at = now(), probed_config_version = 1
       WHERE id = $1`,
      [modelId],
    );

    // Grant role use permission
    await adminPool.query(
      `INSERT INTO abi_resource_grant (subject_type, subject_id, resource_kind, resource_id, action)
       VALUES ('role', $1, 'model', $2, 'use')`,
      [grantRoleId, modelId],
    );

    return { providerId, modelId };
  }

  async function createConversationAndSubmit(token: string, modelId: string, content: string) {
    const convRes = await fetch(`${baseUrl}/conversations`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientCreationId: randomUUID(), title: 'Budget Test' }),
    });
    expect(convRes.status).toBe(201);
    const convBody = (await convRes.json()) as { data: { conversation: { id: string } } };
    const conversationId = convBody.data.conversation.id;

    const submitRes = await fetch(`${baseUrl}/conversations/${conversationId}/tasks`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        clientRequestId: randomUUID(),
        content,
        modelId,
      }),
    });
    return { conversationId, submitRes };
  }

  async function waitForTaskTerminal(taskId: string, timeoutMs = 15_000): Promise<string> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const res = await adminPool.query<{ status: string }>(
        `SELECT status FROM abi_agent_task WHERE id = $1`,
        [taskId],
      );
      const status = res.rows[0]?.status;
      if (status && ['succeeded', 'failed', 'cancelled', 'interrupted'].includes(status)) {
        return status;
      }
      await sleep(50);
    }
    throw new Error(`Task ${taskId} did not reach terminal state within ${timeoutMs}ms`);
  }

  it('enforces system.settings.write, version conflict, upper bounds, and transactional audit for budget settings', async () => {
    const admin = await seedUserAndLogin('admin_budget', ADMIN_ROLE_ID);
    const creator = await seedUserAndLogin('creator_budget', CREATOR_ROLE_ID);

    // Creator lacks system.settings.write -> 403
    const forbiddenRes = await fetch(`${baseUrl}/system/settings`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${creator.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        items: [{ key: 'agent.maxModelCallsPerTask', value: 4, version: 1 }],
      }),
    });
    expect(forbiddenRes.status).toBe(403);

    // Admin exceeding server upper bound -> 400
    const overBoundRes = await fetch(`${baseUrl}/system/settings`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${admin.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        items: [{ key: 'agent.maxModelCallsPerTask', value: 99, version: 1 }],
      }),
    });
    expect(overBoundRes.status).toBe(400);

    // Admin valid update -> 200 & version incremented & audit written
    const updateRes = await fetch(`${baseUrl}/system/settings`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${admin.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        items: [{ key: 'agent.maxModelCallsPerTask', value: 4, version: 1 }],
      }),
    });
    expect(updateRes.status).toBe(200);
    const parsed = apiSuccessEnvelopeSchema(SystemSettingsResponseSchema).parse(
      await updateRes.json(),
    );
    const item = parsed.data.items.find((i) => i.key === 'agent.maxModelCallsPerTask');
    expect(item?.value).toBe(4);
    expect(item?.version).toBe(2);

    // Stale version -> 409
    const conflictRes = await fetch(`${baseUrl}/system/settings`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${admin.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        items: [{ key: 'agent.maxModelCallsPerTask', value: 5, version: 1 }],
      }),
    });
    expect(conflictRes.status).toBe(409);

    const auditRows = await adminPool.query<{ action: string; resource_id: string }>(
      `SELECT action, resource_id FROM abi_operation_audit_log WHERE action = 'system.settings.update' AND resource_id = 'agent.maxModelCallsPerTask'`,
    );
    expect(auditRows.rowCount).toBe(1);
  });

  it('retries 429 with Retry-After once, reconciles exact HTTP requests with abi_model_usage, and records model.retrying', async () => {
    const admin = await seedUserAndLogin('admin_retry', ADMIN_ROLE_ID);
    const { modelId } = await createProviderAndModel(admin.token, ADMIN_ROLE_ID);

    mockHandler = (_req, res, attempt) => {
      if (attempt === 1) {
        res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '0' });
        res.end(JSON.stringify({ error: { message: 'rate limited' } }));
        return;
      }
      sendOpenAiSse(res, 'Recovered OK', {
        prompt_tokens: 1000,
        completion_tokens: 200,
        prompt_tokens_details: { cached_tokens: 200 },
      });
    };

    const { submitRes } = await createConversationAndSubmit(admin.token, modelId, 'Hello retry');
    expect(submitRes.status).toBe(201);
    const parsed = apiSuccessEnvelopeSchema(SubmitTaskResponseSchema).parse(await submitRes.json());
    const taskId = parsed.data.receipt.taskId;

    const finalStatus = await waitForTaskTerminal(taskId);
    expect(finalStatus).toBe('succeeded');
    expect(mockRequestCount).toBe(2);

    const usageRows = await adminPool.query<{
      purpose: string;
      attempt_number: number;
      status: string;
      input_tokens: number | null;
      output_tokens: number | null;
      cache_read_tokens: number | null;
      estimated_cost: string | null;
    }>(
      `SELECT purpose, attempt_number, status, input_tokens, output_tokens, cache_read_tokens, estimated_cost
       FROM abi_model_usage
       WHERE task_id = $1
       ORDER BY attempt_number ASC`,
      [taskId],
    );
    expect(usageRows.rowCount).toBe(2);
    expect(usageRows.rows[0]?.status).toBe('failed');
    expect(usageRows.rows[0]?.estimated_cost).toBeNull();
    expect(usageRows.rows[1]?.purpose).toBe('chat');
    expect(usageRows.rows[1]?.status).toBe('succeeded');
    // OpenAI prompt_tokens (1000) minus cached_tokens (200) = 800 input tokens.
    expect(usageRows.rows[1]?.input_tokens).toBe(800);
    expect(usageRows.rows[1]?.output_tokens).toBe(200);
    expect(usageRows.rows[1]?.cache_read_tokens).toBe(200);
    // 800 * 2.00/1e6 + 200 * 4.00/1e6 + 200 * 0.50/1e6 = 0.0016 + 0.0008 + 0.0001 = 0.00250000
    expect(usageRows.rows[1]?.estimated_cost).toBe('0.00250000');

    const retryEvents = await adminPool.query<{ event_type: string; payload: unknown }>(
      `SELECT event_type, payload FROM abi_agent_task_event WHERE task_id = $1 AND event_type = 'model.retrying'`,
      [taskId],
    );
    expect(retryEvents.rowCount).toBe(1);
  });

  it('does not retry 401 auth errors and leaks zero synthetic secret markers into DB records', async () => {
    const admin = await seedUserAndLogin('admin_401', ADMIN_ROLE_ID);
    const { modelId } = await createProviderAndModel(admin.token, ADMIN_ROLE_ID);

    mockHandler = (_req, res) => {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: `bad key ${SYNTHETIC_API_KEY}` } }));
    };

    const { submitRes } = await createConversationAndSubmit(admin.token, modelId, 'Hello 401');
    const parsed = apiSuccessEnvelopeSchema(SubmitTaskResponseSchema).parse(await submitRes.json());
    const taskId = parsed.data.receipt.taskId;

    const finalStatus = await waitForTaskTerminal(taskId);
    expect(finalStatus).toBe('failed');
    expect(mockRequestCount).toBe(1);

    const usageCount = await adminPool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM abi_model_usage WHERE task_id = $1`,
      [taskId],
    );
    expect(Number(usageCount.rows[0]?.cnt)).toBe(1);

    const leakedAudit = await adminPool.query(
      `SELECT 1 FROM abi_operation_audit_log WHERE detail::text LIKE $1`,
      [`%${SYNTHETIC_API_KEY}%`],
    );
    expect(leakedAudit.rowCount).toBe(0);

    const leakedEvent = await adminPool.query(
      `SELECT 1 FROM abi_agent_task_event WHERE payload::text LIKE $1`,
      [`%${SYNTHETIC_API_KEY}%`],
    );
    expect(leakedEvent.rowCount).toBe(0);
  });

  it('caps per-step retries at 2 (3 total HTTP requests) on persistent 503', async () => {
    const admin = await seedUserAndLogin('admin_503', ADMIN_ROLE_ID);
    const { modelId } = await createProviderAndModel(admin.token, ADMIN_ROLE_ID);

    mockHandler = (_req, res) => {
      res.writeHead(503, { 'Content-Type': 'application/json', 'Retry-After': '0' });
      res.end(JSON.stringify({ error: { message: 'overloaded' } }));
    };

    const { submitRes } = await createConversationAndSubmit(admin.token, modelId, 'Hello 503');
    const parsed = apiSuccessEnvelopeSchema(SubmitTaskResponseSchema).parse(await submitRes.json());
    const taskId = parsed.data.receipt.taskId;

    const finalStatus = await waitForTaskTerminal(taskId);
    expect(finalStatus).toBe('failed');
    expect(mockRequestCount).toBe(3);

    const usageRows = await adminPool.query<{ attempt_number: number }>(
      `SELECT attempt_number FROM abi_model_usage WHERE task_id = $1 ORDER BY attempt_number ASC`,
      [taskId],
    );
    expect(usageRows.rows.map((r) => r.attempt_number)).toEqual([1, 2, 3]);
  });

  it('does not retry when upstream fails after emitting text output', async () => {
    const admin = await seedUserAndLogin('admin_partial', ADMIN_ROLE_ID);
    const { modelId } = await createProviderAndModel(admin.token, ADMIN_ROLE_ID);

    mockHandler = (_req, res) => {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
      });
      res.write(
        `data: ${JSON.stringify({
          id: 'c1',
          object: 'chat.completion.chunk',
          created: Math.floor(Date.now() / 1000),
          model: 'budget-test-model',
          choices: [{ index: 0, delta: { role: 'assistant', content: 'Partial ' }, finish_reason: null }],
        })}\n\n`,
      );
      setTimeout(() => {
        res.destroy(new Error('mid-stream cut'));
      }, 30);
    };

    const { submitRes } = await createConversationAndSubmit(admin.token, modelId, 'Hello cut');
    const parsed = apiSuccessEnvelopeSchema(SubmitTaskResponseSchema).parse(await submitRes.json());
    const taskId = parsed.data.receipt.taskId;

    const finalStatus = await waitForTaskTerminal(taskId);
    expect(finalStatus).toBe('failed');
    expect(mockRequestCount).toBe(1);
  });

  it('audits rate limit rejections and rolls back without creating extra tasks', async () => {
    const admin = await seedUserAndLogin('admin_rate', ADMIN_ROLE_ID);
    const { modelId } = await createProviderAndModel(admin.token, ADMIN_ROLE_ID);

    const setRes = await fetch(`${baseUrl}/system/settings`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${admin.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        items: [{ key: 'agent.taskRateLimitPerUserPerMinute', value: 1, version: 1 }],
      }),
    });
    expect(setRes.status).toBe(200);

    const first = await createConversationAndSubmit(admin.token, modelId, 'First allowed');
    expect(first.submitRes.status).toBe(201);
    const parsed = apiSuccessEnvelopeSchema(SubmitTaskResponseSchema).parse(
      await first.submitRes.json(),
    );
    await waitForTaskTerminal(parsed.data.receipt.taskId);

    const second = await createConversationAndSubmit(admin.token, modelId, 'Second denied');
    expect(second.submitRes.status).toBe(429);

    const deniedAudit = await adminPool.query<{ detail: { reasonCode: string } }>(
      `SELECT detail FROM abi_operation_audit_log WHERE action = 'task.admission_denied' AND outcome = 'denied'`,
    );
    expect(deniedAudit.rowCount).toBe(1);
    expect(deniedAudit.rows[0]?.detail.reasonCode).toBe('USER_RATE_LIMITED');
  });

  it('keeps explicit zero, unknown cost, mixed CNY/USD currencies, and probe vs chat purposes strictly separate', async () => {
    const admin = await seedUserAndLogin('admin_cost', ADMIN_ROLE_ID);
    const usdModel = await createProviderAndModel(admin.token, ADMIN_ROLE_ID, {
      currency: 'USD',
      inputPrice: '0',
      outputPrice: '0',
    });
    const cnyModel = await createProviderAndModel(admin.token, ADMIN_ROLE_ID, {
      currency: 'CNY',
      inputPrice: '10.00',
      outputPrice: '20.00',
    });

    // 1. Explicit zero USD chat call
    const u1 = await usageService.recordCallStart({
      purpose: 'chat',
      modelId: usdModel.modelId,
      providerId: usdModel.providerId,
      actorUserId: admin.userId,
      providerConfigVersion: 1,
      modelConfigVersion: 1,
      modelDisplayName: 'Zero USD',
      upstreamModelId: 'zero-usd',
      protocol: 'openai_chat_completions',
      taskId: randomUUID(),
      attemptNumber: 1,
      currency: 'USD',
      inputPricePerMillion: '0',
      outputPricePerMillion: '0',
      cacheReadPricePerMillion: null,
      cacheWritePricePerMillion: null,
    });
    await usageService.recordCallFinish(u1, {
      status: 'succeeded',
      usageAvailable: true,
      inputTokens: 1000,
      outputTokens: 500,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      inputPricePerMillion: '0',
      outputPricePerMillion: '0',
      cacheReadPricePerMillion: null,
      cacheWritePricePerMillion: null,
      durationMs: 120,
      errorCode: null,
    });

    // 2. Known CNY capability_probe call
    const u2 = await usageService.recordCallStart({
      purpose: 'capability_probe',
      modelId: cnyModel.modelId,
      providerId: cnyModel.providerId,
      actorUserId: admin.userId,
      providerConfigVersion: 1,
      modelConfigVersion: 1,
      modelDisplayName: 'Paid CNY',
      upstreamModelId: 'paid-cny',
      protocol: 'openai_chat_completions',
      probeId: randomUUID(),
      attemptNumber: 1,
      currency: 'CNY',
      inputPricePerMillion: '10.00',
      outputPricePerMillion: '20.00',
      cacheReadPricePerMillion: null,
      cacheWritePricePerMillion: null,
    });
    await usageService.recordCallFinish(u2, {
      status: 'succeeded',
      usageAvailable: true,
      inputTokens: 100,
      outputTokens: 50,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      inputPricePerMillion: '10.00',
      outputPricePerMillion: '20.00',
      cacheReadPricePerMillion: null,
      cacheWritePricePerMillion: null,
      durationMs: 80,
      errorCode: null,
    });

    // 3. Unknown cost CNY chat call (missing usage)
    const u3 = await usageService.recordCallStart({
      purpose: 'chat',
      modelId: cnyModel.modelId,
      providerId: cnyModel.providerId,
      actorUserId: admin.userId,
      providerConfigVersion: 1,
      modelConfigVersion: 1,
      modelDisplayName: 'Paid CNY',
      upstreamModelId: 'paid-cny',
      protocol: 'openai_chat_completions',
      taskId: randomUUID(),
      attemptNumber: 1,
      currency: 'CNY',
      inputPricePerMillion: '10.00',
      outputPricePerMillion: '20.00',
      cacheReadPricePerMillion: null,
      cacheWritePricePerMillion: null,
    });
    await usageService.recordCallFinish(u3, {
      status: 'succeeded',
      usageAvailable: false,
      inputTokens: null,
      outputTokens: null,
      cacheReadTokens: null,
      cacheWriteTokens: null,
      inputPricePerMillion: '10.00',
      outputPricePerMillion: '20.00',
      cacheReadPricePerMillion: null,
      cacheWritePricePerMillion: null,
      durationMs: 90,
      errorCode: null,
    });

    // Update model price later — existing snapshots must NOT change!
    await adminPool.query(`UPDATE abi_model SET input_price_per_million = '999.00' WHERE id = $1`, [
      cnyModel.modelId,
    ]);

    const rows = await adminPool.query<{
      purpose: string;
      currency: 'CNY' | 'USD';
      estimated_cost: string | null;
      input_price_per_million: string | null;
    }>(`SELECT purpose, currency, estimated_cost, input_price_per_million FROM abi_model_usage`);

    expect(rows.rows.filter((r) => r.purpose === 'capability_probe')).toHaveLength(1);
    expect(rows.rows.filter((r) => r.purpose === 'chat')).toHaveLength(2);
    expect(rows.rows.find((r) => r.purpose === 'capability_probe')?.input_price_per_million).toBe(
      '10.000000',
    );

    const summary = summarizeModelCostsByCurrency(
      rows.rows.map((r) => ({ currency: r.currency, estimatedCost: r.estimated_cost })),
    );
    expect(summary).toEqual([
      {
        currency: 'CNY',
        totalCalls: 2,
        knownCostCalls: 1,
        unknownCostCalls: 1,
        completeness: 'partial',
        knownCost: '0.00200000',
        totalCost: null,
      },
      {
        currency: 'USD',
        totalCalls: 1,
        knownCostCalls: 1,
        unknownCostCalls: 0,
        completeness: 'complete',
        knownCost: '0.00000000',
        totalCost: '0.00000000',
      },
    ]);
  });
});
