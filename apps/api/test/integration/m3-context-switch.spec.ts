import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  RequestMethod,
  type INestApplication,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import cookieParser from 'cookie-parser';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AgentRunnerService } from '../../src/agent/agent-runner.service.js';
import { TaskAdmissionService } from '../../src/agent/task-admission.service.js';
import { AppModule } from '../../src/app.module.js';
import { CLOCK, type Clock } from '../../src/core/clock/clock.js';
import { APP_CONFIG, type AppConfig } from '../../src/core/config/app-config.js';
import { applyMigrations } from '../../src/core/database/migration-runner.js';
import { requestContextMiddleware } from '../../src/core/http/request-context.middleware.js';
import { PasswordService } from '../../src/identity/password.service.js';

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

const CREATOR_ROLE_ID = 'a1b00000-0000-4000-8000-000000000002';

interface CapturedRequest {
  url: string;
  headers: IncomingMessage['headers'];
  body: Record<string, unknown>;
}

const mockServers: Array<ReturnType<typeof createServer>> = [];

async function startMockServer(
  handler: (req: CapturedRequest, res: ServerResponse) => void,
): Promise<{ baseUrl: string; requests: CapturedRequest[] }> {
  const requests: CapturedRequest[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const raw = Buffer.concat(chunks).toString('utf8');
    let body: Record<string, unknown> = {};
    try {
      body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    } catch {
      body = {};
    }
    const captured: CapturedRequest = {
      url: req.url ?? '',
      headers: req.headers,
      body,
    };
    requests.push(captured);
    handler(captured, res);
  });
  mockServers.push(server);
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen()));
  const port = (server.address() as AddressInfo).port;
  return { baseUrl: `http://127.0.0.1:${port}`, requests };
}

function sendOpenAiStream(res: ServerResponse, reply: string): void {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const chunks = [
    {
      id: `chatcmpl-${randomUUID()}`,
      object: 'chat.completion.chunk',
      created: 1,
      model: 'mock-openai-model',
      choices: [{ index: 0, delta: { role: 'assistant', content: reply }, finish_reason: 'stop' }],
    },
    {
      id: `chatcmpl-${randomUUID()}`,
      object: 'chat.completion.chunk',
      created: 1,
      model: 'mock-openai-model',
      choices: [],
      usage: { prompt_tokens: 15, completion_tokens: 8, total_tokens: 23 },
    },
  ];
  for (const chunk of chunks) {
    res.write(`data: ${JSON.stringify(chunk)}\n\n`);
  }
  res.write('data: [DONE]\n\n');
  res.end();
}

function sendAnthropicStream(res: ServerResponse, reply: string): void {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const events = [
    ['message_start', { type: 'message_start', message: { id: `msg_${randomUUID()}`, type: 'message', role: 'assistant', model: 'mock-anthropic-model', content: [], stop_reason: null, usage: { input_tokens: 12, output_tokens: 0 } } }],
    ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
    ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: reply } }],
    ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    ['message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 6 } }],
    ['message_stop', { type: 'message_stop' }],
  ] as const;
  for (const [name, data] of events) {
    res.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
  }
  res.end();
}

describe('M3-13 Multi-turn Model Context & Cross-Provider Confirmation (real PG 18 + dual protocol)', () => {
  let adminPool: pg.Pool;
  let storageDir: string;
  let app: INestApplication;
  let baseUrl: string;
  let passwords: PasswordService;
  let taskAdmission: TaskAdmissionService;
  let agentRunner: AgentRunnerService;

  let currentTime = new Date('2026-12-31T12:00:00.000Z');
  const testClock: Clock = {
    now: () => currentTime,
  };

  function tickClock(ms = 1000): void {
    currentTime = new Date(currentTime.getTime() + ms);
  }

  function makeConfig(): AppConfig {
    return {
      nodeEnv: 'test',
      port: 0,
      host: '127.0.0.1',
      platformDbUrl: DB_URL,
      platformDbPoolMax: 16,
      jwtSecret: 'm3-t13-integration-jwt-secret-32-chars!!',
      dataSourceSecretKey: Buffer.alloc(32, 7).toString('base64'),
      modelSecretKey: Buffer.alloc(32, 9).toString('base64'),
      bootstrapAdminToken: 'bootstrap-secret-token-for-m3-t13-tests-64-chars-abcdef0123456789',
      accessTokenTtlSeconds: 900,
      authRateLimitEnabled: false,
      authRateLimitWindowSeconds: 300,
      authRateLimitMaxAttempts: 50,
      storagePath: storageDir,
      sandboxStatus: 'placeholder',
      modelConfigured: true,
    };
  }

  async function resetState(): Promise<void> {
    currentTime = new Date('2026-12-31T12:00:00.000Z');
    await adminPool.query(
      'UPDATE abi_instance_meta SET bootstrapped_at = NULL, bootstrapped_by_user_id = NULL, bootstrap_token_hash = NULL WHERE id = 1',
    );
    await adminPool.query('DELETE FROM abi_agent_task_event');
    await adminPool.query('DELETE FROM abi_agent_message');
    await adminPool.query('DELETE FROM abi_model_usage');
    await adminPool.query('DELETE FROM abi_agent_task');
    await adminPool.query('DELETE FROM abi_agent_rate_bucket');
    await adminPool.query('DELETE FROM abi_agent_request_seal');
    await adminPool.query('DELETE FROM abi_agent_conversation');
    await adminPool.query('DELETE FROM abi_resource_grant');
    await adminPool.query('DELETE FROM abi_model');
    await adminPool.query('DELETE FROM abi_model_provider_secret');
    await adminPool.query('DELETE FROM abi_model_provider');
    await adminPool.query('DELETE FROM abi_role_member');
    await adminPool.query('DELETE FROM abi_user_session_refresh_history');
    await adminPool.query('DELETE FROM abi_user_session');
    await adminPool.query('DELETE FROM abi_user');
  }

  async function createUserAndLogin(username: string): Promise<{ userId: string; accessToken: string }> {
    const hash = await passwords.hashPassword('StrongPass!123');
    const res = await adminPool.query<{ id: string }>(
      `INSERT INTO abi_user (username, display_name, password_hash, status)
       VALUES ($1, $1, $2, 'active')
       RETURNING id`,
      [username, hash],
    );
    const userId = res.rows[0]!.id;
    await adminPool.query(
      `INSERT INTO abi_role_member (user_id, role_id) VALUES ($1, $2)`,
      [userId, CREATOR_ROLE_ID],
    );
    const loginRes = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password: 'StrongPass!123' }),
    });
    const loginBody = (await loginRes.json()) as { data: { accessToken: string } };
    return { userId, accessToken: loginBody.data.accessToken };
  }

  async function seedProviderAndModel(input: {
    name: string;
    protocol: 'openai_chat_completions' | 'anthropic_messages';
    baseUrl: string;
    modelName: string;
    upstreamModelId: string;
    configVersion?: number;
  }): Promise<{ providerId: string; modelId: string }> {
    const prov = await adminPool.query<{ id: string }>(
      `INSERT INTO abi_model_provider (name, protocol, base_url, auth_mode, allow_private_http, status, config_version)
       VALUES ($1, $2, $3, 'none', true, 'active', $4)
       RETURNING id`,
      [input.name, input.protocol, input.baseUrl, input.configVersion ?? 1],
    );
    const providerId = prov.rows[0]!.id;
    const mod = await adminPool.query<{ id: string }>(
      `INSERT INTO abi_model (
         provider_id, upstream_model_id, display_name, context_window_tokens, max_output_tokens,
         currency, text_ready, streaming_ready, status, config_version
       )
       VALUES ($1, $2, $3, 16384, 1024, 'USD', true, true, 'active', 1)
       RETURNING id`,
      [providerId, input.upstreamModelId, input.modelName],
    );
    const modelId = mod.rows[0]!.id;
    await adminPool.query(
      `INSERT INTO abi_resource_grant (subject_type, subject_id, resource_kind, resource_id, action)
       VALUES ('role', $1, 'model', $2, 'use')`,
      [CREATOR_ROLE_ID, modelId],
    );
    return { providerId, modelId };
  }

  async function createConversation(accessToken: string): Promise<string> {
    const res = await fetch(`${baseUrl}/api/v1/conversations`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify({ clientCreationId: randomUUID(), title: 'Context test' }),
    });
    const body = (await res.json()) as { data: { conversation: { id: string } } };
    return body.data.conversation.id;
  }

  beforeAll(async () => {
    storageDir = mkdtempSync(join(tmpdir(), 'abi-m3-t13-'));
    adminPool = new Pool({ connectionString: DB_URL });
    await applyMigrations(adminPool, MIGRATIONS_DIR);

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(APP_CONFIG)
      .useValue(makeConfig())
      .overrideProvider(CLOCK)
      .useValue(testClock)
      .compile();

    app = moduleRef.createNestApplication();
    app.use(cookieParser());
    app.use(requestContextMiddleware);
    app.setGlobalPrefix('api/v1', {
      exclude: [{ path: 'health', method: RequestMethod.GET }],
    });
    await app.init();
    await app.listen(0, '127.0.0.1');
    const addr = app.getHttpServer().address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;

    passwords = app.get(PasswordService);
    taskAdmission = app.get(TaskAdmissionService);
    agentRunner = app.get(AgentRunnerService);
    // Run tasks explicitly in tests so outbound payload assertions are deterministic.
    (taskAdmission as unknown as { dispatcher?: unknown }).dispatcher = {
      dispatch: async () => undefined,
    };
  });

  beforeEach(async () => {
    await resetState();
  });

  afterEach(async () => {
    await Promise.all(
      mockServers.splice(0).map(
        (server) =>
          new Promise<void>((resolveClose) => {
            server.close(() => resolveClose());
          }),
      ),
    );
  });

  afterAll(async () => {
    await app?.close();
    await adminPool?.end();
    if (storageDir) {
      rmSync(storageDir, { recursive: true, force: true });
    }
  });

  it('enforces cross-provider confirmation, recipient version check, persistent current_turn_only epoch, and unavailable-model reconfirmation', async () => {
    const openAiMock = await startMockServer((_req, res) => {
      sendOpenAiStream(res, 'OPENAI_ANSWER_TURN');
    });
    const anthropicMock = await startMockServer((_req, res) => {
      sendAnthropicStream(res, 'ANTHROPIC_ANSWER_TURN');
    });

    const user = await createUserAndLogin('ctx_user');
    const provA = await seedProviderAndModel({
      name: 'OpenAI Local',
      protocol: 'openai_chat_completions',
      baseUrl: `${openAiMock.baseUrl}/v1`,
      modelName: 'OpenAI Model',
      upstreamModelId: 'mock-openai-model',
      configVersion: 1,
    });
    const provB = await seedProviderAndModel({
      name: 'Anthropic Local',
      protocol: 'anthropic_messages',
      baseUrl: anthropicMock.baseUrl,
      modelName: 'Anthropic Model',
      upstreamModelId: 'mock-anthropic-model',
      configVersion: 1,
    });

    const convId = await createConversation(user.accessToken);
    const otherConvId = await createConversation(user.accessToken);

    // Seed a completed turn in another conversation — must NEVER leak into convId.
    const otherSubmit = await fetch(`${baseUrl}/api/v1/conversations/${otherConvId}/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${user.accessToken}` },
      body: JSON.stringify({
        clientRequestId: randomUUID(),
        content: 'OTHER_CONVERSATION_SECRET_Q',
        modelId: provA.modelId,
      }),
    });
    expect(otherSubmit.status).toBe(201);
    const otherTaskId = ((await otherSubmit.json()) as { data: { receipt: { taskId: string } } }).data.receipt.taskId;
    expect(await agentRunner.runTask(otherTaskId)).toBe('succeeded');
    tickClock();

    // Turn 1 on Provider A (succeeds).
    const t1Res = await fetch(`${baseUrl}/api/v1/conversations/${convId}/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${user.accessToken}` },
      body: JSON.stringify({
        clientRequestId: randomUUID(),
        content: 'PROVIDER_A_SECRET_Q1',
        modelId: provA.modelId,
      }),
    });
    expect(t1Res.status).toBe(201);
    const t1Id = ((await t1Res.json()) as { data: { receipt: { taskId: string } } }).data.receipt.taskId;
    expect(await agentRunner.runTask(t1Id)).toBe('succeeded');
    tickClock();

    // Confirm Turn 1 outbound payload does NOT contain other conversation secret.
    const t1Payload = JSON.stringify(openAiMock.requests.at(-1)!.body);
    expect(t1Payload).toContain('PROVIDER_A_SECRET_Q1');
    expect(t1Payload).not.toContain('OTHER_CONVERSATION_SECRET_Q');

    // Attempt switch to Provider B WITHOUT confirmation -> 409 crossProviderConfirmationRequired.
    const unconfirmedRes = await fetch(`${baseUrl}/api/v1/conversations/${convId}/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${user.accessToken}` },
      body: JSON.stringify({
        clientRequestId: randomUUID(),
        content: 'SHOULD_BE_REJECTED',
        modelId: provB.modelId,
      }),
    });
    expect(unconfirmedRes.status).toBe(409);
    const unconfirmedBody = (await unconfirmedRes.json()) as { messageKey: string };
    expect(unconfirmedBody.messageKey).toBe('task.crossProviderConfirmationRequired');
    expect(anthropicMock.requests).toHaveLength(0);

    // Simulate endpoint/config change on Provider B (bump config_version to 2).
    await adminPool.query(
      `UPDATE abi_model_provider SET config_version = 2 WHERE id = $1`,
      [provB.providerId],
    );

    // Submit with STALE confirmedRecipient (configVersion 1) -> 409 recipientChanged.
    const staleRes = await fetch(`${baseUrl}/api/v1/conversations/${convId}/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${user.accessToken}` },
      body: JSON.stringify({
        clientRequestId: randomUUID(),
        content: 'STALE_CONFIRMATION',
        modelId: provB.modelId,
        historyMode: 'include_history',
        confirmedRecipient: {
          providerId: provB.providerId,
          protocol: 'anthropic_messages',
          providerConfigVersion: 1,
        },
      }),
    });
    expect(staleRes.status).toBe(409);
    const staleBody = (await staleRes.json()) as { messageKey: string };
    expect(staleBody.messageKey).toBe('task.recipientChanged');
    expect(anthropicMock.requests).toHaveLength(0);

    // Turn 2: switch to Provider B with valid configVersion 2 and `current_turn_only`.
    const t2Res = await fetch(`${baseUrl}/api/v1/conversations/${convId}/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${user.accessToken}` },
      body: JSON.stringify({
        clientRequestId: randomUUID(),
        content: 'PROVIDER_B_EPOCH_Q2',
        modelId: provB.modelId,
        historyMode: 'current_turn_only',
        confirmedRecipient: {
          providerId: provB.providerId,
          protocol: 'anthropic_messages',
          providerConfigVersion: 2,
        },
      }),
    });
    expect(t2Res.status).toBe(201);
    const t2Id = ((await t2Res.json()) as { data: { receipt: { taskId: string } } }).data.receipt.taskId;
    const t2Status = await agentRunner.runTask(t2Id);
    if (t2Status !== 'succeeded') {
      const diag = await adminPool.query(`SELECT status, reason_code, last_error_code FROM abi_agent_task WHERE id = $1`, [t2Id]);
      throw new Error(`t2 failed: ${JSON.stringify(diag.rows[0])}`);
    }
    expect(t2Status).toBe('succeeded');
    tickClock();

    // Verify Provider B did NOT receive Turn 1 history.
    const t2Payload = JSON.stringify(anthropicMock.requests[0]!.body);
    expect(t2Payload).toContain('PROVIDER_B_EPOCH_Q2');
    expect(t2Payload).not.toContain('PROVIDER_A_SECRET_Q1');
    expect(t2Payload).not.toContain('OPENAI_ANSWER_TURN');

    // Verify context_start_task_id is persisted on abi_agent_conversation.
    const convRow = await adminPool.query<{ context_start_task_id: string | null }>(
      `SELECT context_start_task_id FROM abi_agent_conversation WHERE id = $1`,
      [convId],
    );
    expect(convRow.rows[0]?.context_start_task_id).toBe(t2Id);

    // Turn 3: follow-up on Provider B (default historyMode, no modelId needed).
    // Must include Turn 2 and MUST STILL exclude Turn 1 from Provider A!
    const t3Res = await fetch(`${baseUrl}/api/v1/conversations/${convId}/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${user.accessToken}` },
      body: JSON.stringify({
        clientRequestId: randomUUID(),
        content: 'PROVIDER_B_FOLLOWUP_Q3',
      }),
    });
    expect(t3Res.status).toBe(201);
    const t3Id = ((await t3Res.json()) as { data: { receipt: { taskId: string } } }).data.receipt.taskId;
    expect(await agentRunner.runTask(t3Id)).toBe('succeeded');
    tickClock();

    const t3Payload = JSON.stringify(anthropicMock.requests[1]!.body);
    expect(t3Payload).toContain('PROVIDER_B_EPOCH_Q2');
    expect(t3Payload).toContain('ANTHROPIC_ANSWER_TURN');
    expect(t3Payload).toContain('PROVIDER_B_FOLLOWUP_Q3');
    expect(t3Payload).not.toContain('PROVIDER_A_SECRET_Q1');
    expect(t3Payload).not.toContain('OPENAI_ANSWER_TURN');

    // Disable Provider B's model -> follow-up omitting modelId MUST demand reconfirmation (409).
    await adminPool.query(`UPDATE abi_model SET status = 'disabled' WHERE id = $1`, [provB.modelId]);
    const unavailRes = await fetch(`${baseUrl}/api/v1/conversations/${convId}/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${user.accessToken}` },
      body: JSON.stringify({
        clientRequestId: randomUUID(),
        content: 'AFTER_DISABLE_Q4',
      }),
    });
    expect(unavailRes.status).toBe(409);
    const unavailBody = (await unavailRes.json()) as { messageKey: string };
    expect(unavailBody.messageKey).toBe('task.modelReconfirmationRequired');
  });
});
