import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RequestMethod, type INestApplication } from '@nestjs/common';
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

describe('M3-16 Regenerate, Explicit Continue & Historical Task Association (real PG 18)', () => {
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
      jwtSecret: 'm3-t16-integration-jwt-secret-32-chars!!',
      dataSourceSecretKey: Buffer.alloc(32, 7).toString('base64'),
      modelSecretKey: Buffer.alloc(32, 9).toString('base64'),
      bootstrapAdminToken: 'bootstrap-secret-token-for-m3-t16-tests-64-chars-abcdef0123456789',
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
      body: JSON.stringify({ clientCreationId: randomUUID(), title: 'Regen Continue Test' }),
    });
    const body = (await res.json()) as { data: { conversation: { id: string } } };
    return body.data.conversation.id;
  }

  async function submitTaskApi(
    accessToken: string,
    conversationId: string,
    payload: Record<string, unknown>,
  ): Promise<{ status: number; body: Record<string, any> }> {
    tickClock(500);
    const res = await fetch(`${baseUrl}/api/v1/conversations/${conversationId}/tasks`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify(payload),
    });
    const body = (await res.json()) as Record<string, any>;
    return { status: res.status, body };
  }

  async function getMessagesApi(
    accessToken: string,
    conversationId: string,
  ): Promise<{
    messages: Array<{ id: string; taskId: string; role: string; status: string; content: string }>;
    tasks: Array<{
      id: string;
      action: string;
      relatedTaskId?: string | null;
      status: string;
      terminationCategory: string | null;
      modelCallsUsed: number;
    }>;
  }> {
    const res = await fetch(`${baseUrl}/api/v1/conversations/${conversationId}/messages`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    const body = (await res.json()) as { data: any };
    return body.data;
  }

  async function waitForTaskTerminal(taskId: string, timeoutMs = 5000): Promise<string> {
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
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`Timed out waiting for task ${taskId} to finish`);
  }

  beforeAll(async () => {
    storageDir = mkdtempSync(join(tmpdir(), 'abi-m3-t16-'));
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
    await app.listen(0, '127.0.0.1');
    baseUrl = await app.getUrl();

    passwords = app.get(PasswordService);
    taskAdmission = app.get(TaskAdmissionService);
    agentRunner = app.get(AgentRunnerService);
    taskAdmission.setDispatcherIfUnset(agentRunner);
  });

  beforeEach(async () => {
    await resetState();
  });

  afterEach(async () => {
    while (mockServers.length > 0) {
      const s = mockServers.pop()!;
      await new Promise<void>((resolveClose) => s.close(() => resolveClose()));
    }
  });

  afterAll(async () => {
    await app?.close();
    await adminPool?.end();
    rmSync(storageDir, { recursive: true, force: true });
  });

  it('regenerates referencing the original user question, excludes the original assistant answer, preserves history, and enforces idempotency/fingerprint', async () => {
    let callCount = 0;
    const mock = await startMockServer((_req, res) => {
      callCount += 1;
      sendOpenAiStream(res, callCount === 1 ? 'ORIGINAL-BAD-ANSWER-XYZ' : 'REGENERATED-BETTER-ANSWER');
    });

    const user = await createUserAndLogin('regen-user');
    const { modelId } = await seedProviderAndModel({
      name: 'OpenAI Local',
      protocol: 'openai_chat_completions',
      baseUrl: mock.baseUrl,
      modelName: 'GPT Local',
      upstreamModelId: 'gpt-local-1',
    });

    const convId = await createConversation(user.accessToken);

    // Turn 1: normal send
    const req1Id = randomUUID();
    const t1 = await submitTaskApi(user.accessToken, convId, {
      clientRequestId: req1Id,
      action: 'send',
      content: 'Explain indexes in PostgreSQL',
      modelId,
    });
    expect(t1.status).toBe(201);
    const task1Id = t1.body.data.receipt.taskId as string;
    expect(await waitForTaskTerminal(task1Id)).toBe('succeeded');
    expect(mock.requests).toHaveLength(1);

    // Regenerate with a fresh clientRequestId
    const regenReqId = randomUUID();
    const regen = await submitTaskApi(user.accessToken, convId, {
      clientRequestId: regenReqId,
      action: 'regenerate',
      relatedTaskId: task1Id,
      content: 'SPOOFED-CONTENT-SHOULD-BE-OVERRIDDEN-BY-ORIGINAL',
      modelId,
    });
    expect(regen.status).toBe(201);
    expect(regen.body.data.replayed).toBe(false);
    expect(regen.body.data.receipt.action).toBe('regenerate');
    const regenTaskId = regen.body.data.receipt.taskId as string;
    expect(regenTaskId).not.toBe(task1Id);
    expect(await waitForTaskTerminal(regenTaskId)).toBe('succeeded');

    // Verify exact mock provider call count & payload:
    // - must include original user question
    // - must NOT include original assistant answer
    expect(mock.requests).toHaveLength(2);
    const regenPayload = JSON.stringify(mock.requests[1]!.body);
    expect(regenPayload).toContain('Explain indexes in PostgreSQL');
    expect(regenPayload).not.toContain('ORIGINAL-BAD-ANSWER-XYZ');
    expect(regenPayload).not.toContain('SPOOFED-CONTENT-SHOULD-BE-OVERRIDDEN-BY-ORIGINAL');

    // Replaying exact same regenerate request returns original receipt without re-executing
    const replay = await submitTaskApi(user.accessToken, convId, {
      clientRequestId: regenReqId,
      action: 'regenerate',
      relatedTaskId: task1Id,
      content: 'SPOOFED-CONTENT-SHOULD-BE-OVERRIDDEN-BY-ORIGINAL',
      modelId,
    });
    expect(replay.status).toBe(200);
    expect(replay.body.data.replayed).toBe(true);
    expect(replay.body.data.receipt.taskId).toBe(regenTaskId);
    expect(mock.requests).toHaveLength(2);

    // Fingerprint mismatch when changing action or relatedTaskId with same clientRequestId -> 409
    const mismatchAction = await submitTaskApi(user.accessToken, convId, {
      clientRequestId: regenReqId,
      action: 'send',
      relatedTaskId: task1Id,
      content: 'SPOOFED-CONTENT-SHOULD-BE-OVERRIDDEN-BY-ORIGINAL',
      modelId,
    });
    expect(mismatchAction.status).toBe(409);

    const mismatchRelated = await submitTaskApi(user.accessToken, convId, {
      clientRequestId: regenReqId,
      action: 'regenerate',
      relatedTaskId: randomUUID(),
      content: 'SPOOFED-CONTENT-SHOULD-BE-OVERRIDDEN-BY-ORIGINAL',
      modelId,
    });
    expect(mismatchRelated.status).toBe(409);

    // Historical tasks and messages are preserved chronologically without overwriting
    const history = await getMessagesApi(user.accessToken, convId);
    expect(history.tasks).toHaveLength(2);
    expect(history.tasks[0]!.id).toBe(task1Id);
    expect(history.tasks[0]!.action).toBe('send');
    expect(history.tasks[0]!.relatedTaskId).toBeNull();
    expect(history.tasks[1]!.id).toBe(regenTaskId);
    expect(history.tasks[1]!.action).toBe('regenerate');
    expect(history.tasks[1]!.relatedTaskId).toBe(task1Id);

    const assistantMsgs = history.messages.filter((m) => m.role === 'assistant');
    expect(assistantMsgs.map((m) => m.content)).toEqual([
      'ORIGINAL-BAD-ANSWER-XYZ',
      'REGENERATED-BETTER-ANSWER',
    ]);
  });

  it('continues a non-security interrupted task including its allowed partial fragment, while refusing security-terminated tasks', async () => {
    const mock = await startMockServer((_req, res) => {
      sendOpenAiStream(res, 'CONTINUED-COMPLETION-TEXT');
    });

    const user = await createUserAndLogin('continue-user');
    const { providerId, modelId } = await seedProviderAndModel({
      name: 'OpenAI Local',
      protocol: 'openai_chat_completions',
      baseUrl: mock.baseUrl,
      modelName: 'GPT Local',
      upstreamModelId: 'gpt-local-1',
    });

    const convId = await createConversation(user.accessToken);

    // Seed an interrupted task (restart) with a partial non-hidden assistant message
    const interruptedTaskId = randomUUID();
    const interruptedClientReqId = randomUUID();
    await adminPool.query(
      `INSERT INTO abi_agent_task (
         id, conversation_id, owner_user_id, client_request_id, request_fingerprint_version,
         request_fingerprint, action, status, reason_code, termination_category,
         model_id, provider_id, input_snapshot, config_snapshot, next_event_seq,
         accepted_at, started_at, finished_at, created_at, updated_at
       )
       VALUES (
         $1, $2, $3, $4, 1, $5, 'send', 'interrupted', 'PROCESS_RESTART', 'restart',
         $6, $7, $8::jsonb, $9::jsonb, 3,
         '2026-12-31T12:00:00Z', '2026-12-31T12:00:01Z', '2026-12-31T12:00:02Z',
         '2026-12-31T12:00:00Z', '2026-12-31T12:00:02Z'
       )`,
      [
        interruptedTaskId,
        convId,
        user.userId,
        interruptedClientReqId,
        'a'.repeat(64),
        modelId,
        providerId,
        JSON.stringify({ content: 'Write a 3-point checklist' }),
        JSON.stringify({
          modelId,
          providerId,
          providerName: 'OpenAI Local',
          protocol: 'openai_chat_completions',
          providerConfigVersion: 1,
          displayName: 'GPT Local',
        }),
      ],
    );
    await adminPool.query(
      `INSERT INTO abi_agent_message (conversation_id, task_id, owner_user_id, role, status, content, covered_event_seq, created_at, updated_at)
       VALUES
         ($1, $2, $3, 'user', 'completed', 'Write a 3-point checklist', 1, '2026-12-31T12:00:00Z', '2026-12-31T12:00:00Z'),
         ($1, $2, $3, 'assistant', 'partial', 'SAFE-PARTIAL-FRAGMENT-123', 2, '2026-12-31T12:00:01Z', '2026-12-31T12:00:02Z')`,
      [convId, interruptedTaskId, user.userId],
    );

    // Explicitly continue the interrupted task
    const contRes = await submitTaskApi(user.accessToken, convId, {
      clientRequestId: randomUUID(),
      action: 'continue',
      relatedTaskId: interruptedTaskId,
      content: 'Please continue from where you stopped.',
      modelId,
    });
    expect(contRes.status).toBe(201);
    const contTaskId = contRes.body.data.receipt.taskId as string;
    expect(await waitForTaskTerminal(contTaskId)).toBe('succeeded');

    // Mock provider MUST receive the allowed partial fragment
    expect(mock.requests).toHaveLength(1);
    const contPayload = JSON.stringify(mock.requests[0]!.body);
    expect(contPayload).toContain('SAFE-PARTIAL-FRAGMENT-123');
    expect(contPayload).toContain('Write a 3-point checklist');

    // Seed a security-terminated task with a hidden assistant message
    const secTaskId = randomUUID();
    await adminPool.query(
      `INSERT INTO abi_agent_task (
         id, conversation_id, owner_user_id, client_request_id, request_fingerprint_version,
         request_fingerprint, action, status, reason_code, termination_category,
         model_id, provider_id, input_snapshot, config_snapshot, next_event_seq,
         accepted_at, started_at, finished_at, created_at, updated_at
       )
       VALUES (
         $1, $2, $3, $4, 1, $5, 'send', 'failed', 'MODEL_ACCESS_REVOKED', 'security',
         $6, $7, $8::jsonb, $9::jsonb, 3,
         '2026-12-31T12:00:10Z', '2026-12-31T12:00:11Z', '2026-12-31T12:00:12Z',
         '2026-12-31T12:00:10Z', '2026-12-31T12:00:12Z'
       )`,
      [
        secTaskId,
        convId,
        user.userId,
        randomUUID(),
        'b'.repeat(64),
        modelId,
        providerId,
        JSON.stringify({ content: 'Secret question' }),
        JSON.stringify({
          modelId,
          providerId,
          providerName: 'OpenAI Local',
          protocol: 'openai_chat_completions',
          providerConfigVersion: 1,
          displayName: 'GPT Local',
        }),
      ],
    );
    await adminPool.query(
      `INSERT INTO abi_agent_message (conversation_id, task_id, owner_user_id, role, status, content, covered_event_seq, created_at, updated_at)
       VALUES
         ($1, $2, $3, 'user', 'completed', 'Secret question', 1, '2026-12-31T12:00:10Z', '2026-12-31T12:00:10Z'),
         ($1, $2, $3, 'assistant', 'hidden', 'MUST-NEVER-LEAK-SECRET', 2, '2026-12-31T12:00:11Z', '2026-12-31T12:00:12Z')`,
      [convId, secTaskId, user.userId],
    );

    // Continuing a security-terminated task MUST be refused
    const refusedSec = await submitTaskApi(user.accessToken, convId, {
      clientRequestId: randomUUID(),
      action: 'continue',
      relatedTaskId: secTaskId,
      content: 'Try to continue security-terminated task',
      modelId,
    });
    expect(refusedSec.status).toBe(409);
    expect(refusedSec.body.messageKey).toBe('task.continueForbiddenSecurity');
    expect(mock.requests).toHaveLength(1);
  });

  it('rejects cross-user, cross-conversation, non-terminal, and unconfirmed cross-provider regenerate/continue requests', async () => {
    const mockA = await startMockServer((_req, res) => sendOpenAiStream(res, 'REPLY-A'));
    const mockB = await startMockServer((_req, res) => sendOpenAiStream(res, 'REPLY-B'));

    const alice = await createUserAndLogin('alice-rc');
    const bob = await createUserAndLogin('bob-rc');

    const modelA = await seedProviderAndModel({
      name: 'Provider A',
      protocol: 'openai_chat_completions',
      baseUrl: mockA.baseUrl,
      modelName: 'Model A',
      upstreamModelId: 'model-a',
      configVersion: 1,
    });
    const modelB = await seedProviderAndModel({
      name: 'Provider B',
      protocol: 'openai_chat_completions',
      baseUrl: mockB.baseUrl,
      modelName: 'Model B',
      upstreamModelId: 'model-b',
      configVersion: 1,
    });

    const aliceConv1 = await createConversation(alice.accessToken);
    const aliceConv2 = await createConversation(alice.accessToken);
    const bobConv = await createConversation(bob.accessToken);

    // Alice creates a succeeded task in conv1
    const aTaskRes = await submitTaskApi(alice.accessToken, aliceConv1, {
      clientRequestId: randomUUID(),
      action: 'send',
      content: 'Alice question 1',
      modelId: modelA.modelId,
    });
    const aliceTask1Id = aTaskRes.body.data.receipt.taskId as string;
    expect(await waitForTaskTerminal(aliceTask1Id)).toBe('succeeded');

    // Cross-conversation reference -> 409
    const crossConv = await submitTaskApi(alice.accessToken, aliceConv2, {
      clientRequestId: randomUUID(),
      action: 'regenerate',
      relatedTaskId: aliceTask1Id,
      content: 'Alice question 1',
      modelId: modelA.modelId,
    });
    expect(crossConv.status).toBe(409);
    expect(crossConv.body.messageKey).toBe('task.relatedTaskCrossConversation');

    // Cross-user reference -> 404 (no existence leak)
    const crossUser = await submitTaskApi(bob.accessToken, bobConv, {
      clientRequestId: randomUUID(),
      action: 'regenerate',
      relatedTaskId: aliceTask1Id,
      content: 'Alice question 1',
      modelId: modelA.modelId,
    });
    expect(crossUser.status).toBe(404);

    // Cross-provider regenerate without confirmation -> 409
    const unconfirmedCrossProv = await submitTaskApi(alice.accessToken, aliceConv1, {
      clientRequestId: randomUUID(),
      action: 'regenerate',
      relatedTaskId: aliceTask1Id,
      content: 'Alice question 1',
      modelId: modelB.modelId,
    });
    expect(unconfirmedCrossProv.status).toBe(409);
    expect(unconfirmedCrossProv.body.messageKey).toBe('task.crossProviderConfirmationRequired');

    // Confirmed cross-provider regenerate succeeds on Provider B
    const confirmedCrossProv = await submitTaskApi(alice.accessToken, aliceConv1, {
      clientRequestId: randomUUID(),
      action: 'regenerate',
      relatedTaskId: aliceTask1Id,
      content: 'Alice question 1',
      modelId: modelB.modelId,
      historyMode: 'current_turn_only',
      confirmedRecipient: {
        providerId: modelB.providerId,
        protocol: 'openai_chat_completions',
        providerConfigVersion: 1,
      },
    });
    expect(confirmedCrossProv.status).toBe(201);
    const taskBId = confirmedCrossProv.body.data.receipt.taskId as string;
    expect(await waitForTaskTerminal(taskBId)).toBe('succeeded');
    expect(mockB.requests).toHaveLength(1);
    expect(JSON.stringify(mockB.requests[0]!.body)).not.toContain('REPLY-A');

    // Missing relatedTaskId on regenerate -> 400
    const missingRef = await submitTaskApi(alice.accessToken, aliceConv1, {
      clientRequestId: randomUUID(),
      action: 'regenerate',
      content: 'No related task',
      modelId: modelA.modelId,
    });
    expect(missingRef.status).toBe(400);

    // Non-terminal relatedTaskId -> 409
    const activeTaskId = randomUUID();
    await adminPool.query(
      `INSERT INTO abi_agent_task (
         id, conversation_id, owner_user_id, client_request_id, request_fingerprint_version,
         request_fingerprint, action, status, model_id, provider_id, input_snapshot, config_snapshot,
         next_event_seq, accepted_at, created_at, updated_at
       )
       VALUES (
         $1, $2, $3, $4, 1, $5, 'send', 'running', $6, $7, '{}'::jsonb, '{}'::jsonb, 2,
         now(), now(), now()
       )`,
      [activeTaskId, aliceConv2, alice.userId, randomUUID(), 'c'.repeat(64), modelA.modelId, modelA.providerId],
    );
    // Cleanly finish by testing against a separate active task in conv2 via direct validation check:
    const nonTerminal = await submitTaskApi(alice.accessToken, aliceConv2, {
      clientRequestId: randomUUID(),
      action: 'regenerate',
      relatedTaskId: activeTaskId,
      content: 'Running task',
      modelId: modelA.modelId,
    });
    expect(nonTerminal.status).toBe(409);
    expect(nonTerminal.body.messageKey).toBe('task.relatedTaskNotTerminal');
  });
});
