import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CancelTaskResponseSchema,
  ConversationMessagesResponseSchema,
  SubmitTaskResponseSchema,
  apiSuccessEnvelopeSchema,
} from '@abi/shared';
import { createAssistantMessageEventStream, type AssistantMessage } from '@earendil-works/pi-ai';
import { RequestMethod, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import cookieParser from 'cookie-parser';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AgentRunnerService } from '../../src/agent/agent-runner.service.js';
import { TaskAdmissionService } from '../../src/agent/task-admission.service.js';
import { AppModule } from '../../src/app.module.js';
import { CLOCK, type Clock } from '../../src/core/clock/clock.js';
import { APP_CONFIG, type AppConfig } from '../../src/core/config/app-config.js';
import { applyMigrations } from '../../src/core/database/migration-runner.js';
import { requestContextMiddleware } from '../../src/core/http/request-context.middleware.js';
import { SecurityInvalidationService } from '../../src/core/runtime/security-invalidation.service.js';
import { PasswordService } from '../../src/identity/password.service.js';
import { PiAiClientService } from '../../src/models/pi-ai-client.service.js';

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
const ADMIN_ROLE_ID = 'a1b00000-0000-4000-8000-000000000001';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function makeAssistantMsg(text: string, stopReason: 'stop' | 'aborted' = 'stop'): AssistantMessage {
  return {
    role: 'assistant',
    content: text ? [{ type: 'text', text }] : [],
    api: 'openai-completions',
    provider: 'mock',
    model: 'slow-model',
    usage: {
      input: 12,
      output: 8,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 20,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    timestamp: Date.now(),
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((res) => setTimeout(res, ms));
}

describe('M3-9 Exact Task Cancellation, In-Flight Revocation & Security Termination (real PG 18)', () => {
  let adminPool: pg.Pool;
  let storageDir: string;
  let app: INestApplication;
  let baseUrl: string;
  let passwords: PasswordService;
  let taskAdmission: TaskAdmissionService;
  let runner: AgentRunnerService;
  let invalidation: SecurityInvalidationService;

  const fixedNow = new Date('2026-12-31T15:00:00.000Z');
  const testClock: Clock = { now: () => fixedNow };

  // Controllable stream behavior swapped per test.
  let streamHandler: (options?: { signal?: AbortSignal }) => {
    stream: ReturnType<typeof createAssistantMessageEventStream>;
    getLastHttpStatus: () => number | null;
  } = () => {
    const out = createAssistantMessageEventStream();
    const msg = makeAssistantMsg('default reply');
    queueMicrotask(() => {
      out.push({ type: 'text_delta', contentIndex: 0, delta: 'default reply', partial: msg });
      out.push({ type: 'done', reason: 'stop', message: msg });
      out.end(msg);
    });
    return { stream: out, getLastHttpStatus: () => 200 };
  };

  function makeConfig(): AppConfig {
    return {
      nodeEnv: 'test',
      port: 0,
      host: '127.0.0.1',
      platformDbUrl: DB_URL,
      platformDbPoolMax: 16,
      jwtSecret: 'm3-t9-integration-jwt-secret-32-chars!!',
      dataSourceSecretKey: Buffer.alloc(32, 7).toString('base64'),
      modelSecretKey: Buffer.alloc(32, 9).toString('base64'),
      bootstrapAdminToken: 'bootstrap-secret-token-for-m3-t9-tests-64-chars-abcdef0123456789',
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
    await adminPool.query(
      'UPDATE abi_instance_meta SET bootstrapped_at = NULL, bootstrapped_by_user_id = NULL, bootstrap_token_hash = NULL WHERE id = 1',
    );
    await adminPool.query('DELETE FROM abi_agent_task_event');
    await adminPool.query('DELETE FROM abi_agent_message');
    await adminPool.query('DELETE FROM abi_model_usage');
    await adminPool.query('DELETE FROM abi_agent_task');
    await adminPool.query('DELETE FROM abi_agent_request_seal');
    await adminPool.query('DELETE FROM abi_agent_rate_bucket');
    await adminPool.query('DELETE FROM abi_agent_conversation');
    await adminPool.query('DELETE FROM abi_resource_grant');
    await adminPool.query('DELETE FROM abi_model');
    await adminPool.query('DELETE FROM abi_model_provider_secret');
    await adminPool.query('DELETE FROM abi_model_provider');
    await adminPool.query('DELETE FROM abi_operation_audit_log');
    await adminPool.query('DELETE FROM abi_access_log');
    await adminPool.query('DELETE FROM abi_user_session');
    await adminPool.query('DELETE FROM abi_role_member');
    await adminPool.query('DELETE FROM abi_role_permission WHERE role_id NOT IN ($1, $2, $3)', [
      ADMIN_ROLE_ID,
      CREATOR_ROLE_ID,
      'a1b00000-0000-4000-8000-000000000003',
    ]);
    await adminPool.query('DELETE FROM abi_role WHERE is_builtin = false');
    await adminPool.query('DELETE FROM abi_user');
  }

  async function seedUserAndLogin(
    username: string,
    roleIds: string[] = [CREATOR_ROLE_ID],
  ): Promise<{ userId: string; token: string }> {
    const password = 'StrongTestPassword!123';
    const hash = await passwords.hashPassword(password);
    const userRes = await adminPool.query<{ id: string }>(
      `INSERT INTO abi_user (username, display_name, password_hash, status)
       VALUES ($1, $1, $2, 'active')
       RETURNING id`,
      [username, hash],
    );
    const userId = userRes.rows[0]!.id;
    for (const roleId of roleIds) {
      await adminPool.query(
        `INSERT INTO abi_role_member (role_id, user_id) VALUES ($1, $2)`,
        [roleId, userId],
      );
    }
    const loginRes = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
    expect(loginRes.status).toBe(200);
    const body = (await loginRes.json()) as { data: { accessToken: string } };
    return { userId, token: body.data.accessToken };
  }

  async function seedReadyModel(roleIds: string[]): Promise<{
    providerId: string;
    modelId: string;
    grantIds: Map<string, string>;
  }> {
    const providerRes = await adminPool.query<{ id: string }>(
      `INSERT INTO abi_model_provider (name, protocol, base_url, auth_mode, allow_private_http, status, config_version)
       VALUES ('Local Mock', 'openai_chat_completions', 'http://127.0.0.1:9999/v1', 'none', true, 'active', 1)
       RETURNING id`,
    );
    const providerId = providerRes.rows[0]!.id;
    const modelRes = await adminPool.query<{ id: string }>(
      `INSERT INTO abi_model (
         provider_id, upstream_model_id, display_name, context_window_tokens, max_output_tokens,
         currency, text_ready, streaming_ready, status, config_version
       )
       VALUES ($1, 'slow-model', 'Slow Model', 8192, 1024, 'USD', true, true, 'active', 1)
       RETURNING id`,
      [providerId],
    );
    const modelId = modelRes.rows[0]!.id;
    const grantIds = new Map<string, string>();
    for (const roleId of roleIds) {
      const g = await adminPool.query<{ id: string }>(
        `INSERT INTO abi_resource_grant (subject_type, subject_id, resource_kind, resource_id, action)
         VALUES ('role', $1, 'model', $2, 'use')
         RETURNING id`,
        [roleId, modelId],
      );
      grantIds.set(roleId, g.rows[0]!.id);
    }
    return { providerId, modelId, grantIds };
  }

  async function createConversation(token: string): Promise<string> {
    const res = await fetch(`${baseUrl}/api/v1/conversations`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ clientCreationId: randomUUID(), title: 'test' }),
    });
    expect([200, 201]).toContain(res.status);
    const body = (await res.json()) as { data: { conversation: { id: string } } };
    return body.data.conversation.id;
  }

  async function submitTask(token: string, conversationId: string, modelId: string, content: string) {
    const res = await fetch(`${baseUrl}/api/v1/conversations/${conversationId}/tasks`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        clientRequestId: randomUUID(),
        content,
        modelId,
      }),
    });
    const raw = await res.json();
    return { status: res.status, raw };
  }

  async function cancelTask(token: string, conversationId: string, taskId: string) {
    const res = await fetch(
      `${baseUrl}/api/v1/conversations/${conversationId}/tasks/${taskId}/cancel`,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
      },
    );
    const raw = await res.json();
    return { status: res.status, raw };
  }

  async function waitForTaskStatus(taskId: string, statuses: string[], timeoutMs = 4_000): Promise<string> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const res = await adminPool.query<{ status: string }>(
        'SELECT status FROM abi_agent_task WHERE id = $1',
        [taskId],
      );
      const status = res.rows[0]?.status;
      if (status && statuses.includes(status)) {
        return status;
      }
      await sleep(25);
    }
    const last = await adminPool.query<{ status: string }>(
      'SELECT status FROM abi_agent_task WHERE id = $1',
      [taskId],
    );
    throw new Error(`Task ${taskId} did not reach ${statuses.join('|')} (last=${last.rows[0]?.status})`);
  }

  beforeAll(async () => {
    storageDir = mkdtempSync(join(tmpdir(), 'abi-m3-t9-'));
    adminPool = new Pool({ connectionString: DB_URL });
    await applyMigrations(adminPool, MIGRATIONS_DIR);

    const mockPiAi = {
      stream: (_cfg: unknown, _ctx: unknown, options?: { signal?: AbortSignal }) =>
        streamHandler(options),
    };

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(APP_CONFIG)
      .useValue(makeConfig())
      .overrideProvider(CLOCK)
      .useValue(testClock)
      .overrideProvider(PiAiClientService)
      .useValue(mockPiAi)
      .compile();

    app = moduleRef.createNestApplication();
    app.use(cookieParser());
    app.use(requestContextMiddleware);
    app.setGlobalPrefix('api/v1', {
      exclude: [{ path: 'health', method: RequestMethod.GET }],
    });
    await app.init();
    await app.listen(0, '127.0.0.1');
    const addr = app.getHttpServer().address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;

    passwords = app.get(PasswordService);
    taskAdmission = app.get(TaskAdmissionService);
    runner = app.get(AgentRunnerService);
    invalidation = app.get(SecurityInvalidationService);

    runner.setSecurityRevalidateIntervalMsForTesting(150);
  });

  beforeEach(async () => {
    await resetState();
    taskAdmission.setCancelGraceMsForTesting(5_000);
    streamHandler = () => {
      const out = createAssistantMessageEventStream();
      const msg = makeAssistantMsg('ok reply');
      queueMicrotask(() => {
        out.push({ type: 'text_delta', contentIndex: 0, delta: 'ok reply', partial: msg });
        out.push({ type: 'done', reason: 'stop', message: msg });
        out.end(msg);
      });
      return { stream: out, getLastHttpStatus: () => 200 };
    };
  });

  afterAll(async () => {
    await app?.close();
    await adminPool?.end();
    if (storageDir) rmSync(storageDir, { recursive: true, force: true });
  });

  it('cancels an accepted task directly, returns true state on duplicate cancel, and rejects cross-user / mismatched cancels', async () => {
    const alice = await seedUserAndLogin('alice');
    const bob = await seedUserAndLogin('bob');
    const { modelId } = await seedReadyModel([CREATOR_ROLE_ID]);
    const convA = await createConversation(alice.token);
    const convB = await createConversation(alice.token);

    // Insert a task directly in `accepted` state so it is not yet claimed.
    const taskId = randomUUID();
    await adminPool.query(
      `INSERT INTO abi_agent_task (
         id, conversation_id, owner_user_id, client_request_id,
         request_fingerprint_version, request_fingerprint, action, status,
         model_id, input_snapshot, config_snapshot, next_event_seq
       )
       VALUES ($1, $2, $3, $4, 1, repeat('a', 64), 'send', 'accepted', $5, '{}'::jsonb, '{}'::jsonb, 2)`,
      [taskId, convA, alice.userId, randomUUID(), modelId],
    );

    // Cross-user cancel returns 404 + audit.
    const cross = await cancelTask(bob.token, convA, taskId);
    expect(cross.status).toBe(404);
    const crossAudit = await adminPool.query(
      `SELECT action FROM abi_operation_audit_log WHERE action = 'conversation.cross_user_access_denied' AND resource_id = $1`,
      [convA],
    );
    expect(crossAudit.rows.length).toBe(1);

    // Mismatched conversationId returns 404 and leaves task accepted.
    const mismatch = await cancelTask(alice.token, convB, taskId);
    expect(mismatch.status).toBe(404);

    // Direct cancel of accepted task succeeds atomically.
    const first = await cancelTask(alice.token, convA, taskId);
    expect(first.status).toBe(200);
    const parsedFirst = apiSuccessEnvelopeSchema(CancelTaskResponseSchema).parse(first.raw);
    expect(parsedFirst.data.status).toBe('cancelled');
    expect(parsedFirst.data.previousStatus).toBe('accepted');
    expect(parsedFirst.data.acceptedCancel).toBe(true);
    expect(parsedFirst.data.terminationCategory).toBe('user_cancel');

    // Duplicate cancel returns real terminal state with acceptedCancel=false.
    const dup = await cancelTask(alice.token, convA, taskId);
    expect(dup.status).toBe(200);
    const parsedDup = apiSuccessEnvelopeSchema(CancelTaskResponseSchema).parse(dup.raw);
    expect(parsedDup.data.status).toBe('cancelled');
    expect(parsedDup.data.acceptedCancel).toBe(false);
  });

  it('handles cancel-first race: preserves partial output, blocks next turn while cancelling, and rejects late completion', async () => {
    const alice = await seedUserAndLogin('alice');
    const { modelId } = await seedReadyModel([CREATOR_ROLE_ID]);
    const convId = await createConversation(alice.token);

    const started = createDeferred<void>();
    const release = createDeferred<void>();

    streamHandler = (options) => {
      const out = createAssistantMessageEventStream();
      void (async () => {
        started.resolve();
        const partial = makeAssistantMsg('Partial compliant text');
        out.push({
          type: 'text_delta',
          contentIndex: 0,
          delta: 'Partial compliant text',
          partial,
        });
        await new Promise<void>((res) => {
          if (options?.signal?.aborted) return res();
          options?.signal?.addEventListener('abort', () => res(), { once: true });
          void release.promise.then(res);
        });
        // Even if the mock tries to emit done after abort, executor rejects late success.
        const errMsg = makeAssistantMsg('Partial compliant text', 'aborted');
        errMsg.errorMessage = 'ABORTED';
        out.push({ type: 'error', reason: 'aborted', error: errMsg });
        out.end(errMsg);
      })();
      return { stream: out, getLastHttpStatus: () => 200 };
    };

    const sub = await submitTask(alice.token, convId, modelId, 'SECRET_QUESTION_BODY');
    expect(sub.status).toBe(201);
    const parsedSub = apiSuccessEnvelopeSchema(SubmitTaskResponseSchema).parse(sub.raw);
    const taskA = parsedSub.data.receipt.taskId;

    await started.promise;
    await waitForTaskStatus(taskA, ['running']);

    // Cancel running task -> atomically transitions to `cancelling`.
    const cancelRes = await cancelTask(alice.token, convId, taskA);
    expect(cancelRes.status).toBe(200);
    const parsedCancel = apiSuccessEnvelopeSchema(CancelTaskResponseSchema).parse(cancelRes.raw);
    expect(parsedCancel.data.status).toBe('cancelling');
    expect(parsedCancel.data.acceptedCancel).toBe(true);

    // Wait for graceful cancel finalization.
    await waitForTaskStatus(taskA, ['cancelled']);

    // Partial compliant output is preserved for the owner.
    const msgRes = await fetch(`${baseUrl}/api/v1/conversations/${convId}/messages`, {
      headers: { authorization: `Bearer ${alice.token}` },
    });
    expect(msgRes.status).toBe(200);
    const parsedMsgs = apiSuccessEnvelopeSchema(ConversationMessagesResponseSchema).parse(
      await msgRes.json(),
    );
    const assistantA = parsedMsgs.data.messages.find(
      (m) => m.taskId === taskA && m.role === 'assistant',
    );
    expect(assistantA?.status).toBe('partial');
    expect(assistantA?.content).toBe('Partial compliant text');

    // Audit records contain NO question or answer body.
    const audits = await adminPool.query<{ detail: unknown }>(
      `SELECT detail FROM abi_operation_audit_log WHERE action IN ('task.cancel_requested', 'task.cancelled')`,
    );
    const auditText = JSON.stringify(audits.rows);
    expect(auditText).not.toContain('SECRET_QUESTION_BODY');
    expect(auditText).not.toContain('Partial compliant text');

    // Now start Task B in the same conversation and verify late cancel of Task A does NOT touch Task B.
    const startedB = createDeferred<void>();
    const finishB = createDeferred<void>();
    streamHandler = () => {
      const out = createAssistantMessageEventStream();
      void (async () => {
        startedB.resolve();
        await finishB.promise;
        const msg = makeAssistantMsg('Task B answer');
        out.push({ type: 'text_delta', contentIndex: 0, delta: 'Task B answer', partial: msg });
        out.push({ type: 'done', reason: 'stop', message: msg });
        out.end(msg);
      })();
      return { stream: out, getLastHttpStatus: () => 200 };
    };

    const subB = await submitTask(alice.token, convId, modelId, 'Question B');
    expect(subB.status).toBe(201);
    const taskB = apiSuccessEnvelopeSchema(SubmitTaskResponseSchema).parse(subB.raw).data.receipt
      .taskId;
    await startedB.promise;
    await waitForTaskStatus(taskB, ['running']);

    // Late cancel of Task A must NOT affect Task B.
    const lateCancelA = await cancelTask(alice.token, convId, taskA);
    expect(lateCancelA.status).toBe(200);
    expect(apiSuccessEnvelopeSchema(CancelTaskResponseSchema).parse(lateCancelA.raw).data.status).toBe(
      'cancelled',
    );
    const taskBRow = await adminPool.query<{ status: string }>(
      'SELECT status FROM abi_agent_task WHERE id = $1',
      [taskB],
    );
    expect(taskBRow.rows[0]?.status).toBe('running');

    // Complete-first race: finish Task B, then cancel Task B -> terminal state stays succeeded.
    finishB.resolve();
    await waitForTaskStatus(taskB, ['succeeded']);

    const lateCancelB = await cancelTask(alice.token, convId, taskB);
    expect(lateCancelB.status).toBe(200);
    const parsedLateB = apiSuccessEnvelopeSchema(CancelTaskResponseSchema).parse(lateCancelB.raw);
    expect(parsedLateB.data.status).toBe('succeeded');
    expect(parsedLateB.data.acceptedCancel).toBe(false);
  });

  it('blocks new turn while cancelling and force-finalizes stuck task after grace timeout', async () => {
    taskAdmission.setCancelGraceMsForTesting(120);
    const alice = await seedUserAndLogin('alice');
    const { modelId } = await seedReadyModel([CREATOR_ROLE_ID]);
    const convId = await createConversation(alice.token);

    // Insert a running task directly (simulating a hung upstream executor).
    const hungTaskId = randomUUID();
    await adminPool.query(
      `INSERT INTO abi_agent_task (
         id, conversation_id, owner_user_id, client_request_id,
         request_fingerprint_version, request_fingerprint, action, status,
         execution_id, model_id, input_snapshot, config_snapshot, next_event_seq, started_at
       )
       VALUES ($1, $2, $3, $4, 1, repeat('b', 64), 'send', 'running', $5, $6, '{}'::jsonb, '{}'::jsonb, 3, now())`,
      [hungTaskId, convId, alice.userId, randomUUID(), randomUUID(), modelId],
    );

    const cancelRes = await cancelTask(alice.token, convId, hungTaskId);
    expect(cancelRes.status).toBe(200);
    expect(apiSuccessEnvelopeSchema(CancelTaskResponseSchema).parse(cancelRes.raw).data.status).toBe(
      'cancelling',
    );

    // While `cancelling`, starting next turn is rejected with 409 TASK_ALREADY_ACTIVE.
    const nextTurn = await submitTask(alice.token, convId, modelId, 'Next turn during cancel');
    expect(nextTurn.status).toBe(409);

    // Grace timeout force-finalizes `cancelling -> cancelled`.
    await waitForTaskStatus(hungTaskId, ['cancelled'], 2_000);
  });

  it('keeps running when multi-role user loses one role grant, then terminates & hides entire partial answer on last grant revocation while keeping prior succeeded answer', async () => {
    const extraRoleRes = await adminPool.query<{ id: string }>(
      `INSERT INTO abi_role (code, name, description, is_builtin)
       VALUES ('extra_model_role', 'Extra Role', '', false)
       RETURNING id`,
    );
    const extraRoleId = extraRoleRes.rows[0]!.id;

    const alice = await seedUserAndLogin('alice', [CREATOR_ROLE_ID, extraRoleId]);
    const { modelId, grantIds } = await seedReadyModel([CREATOR_ROLE_ID, extraRoleId]);
    const convId = await createConversation(alice.token);

    // 1. First complete a normal succeeded answer.
    const okSub = await submitTask(alice.token, convId, modelId, 'First normal turn');
    expect(okSub.status).toBe(201);
    const okTaskId = apiSuccessEnvelopeSchema(SubmitTaskResponseSchema).parse(okSub.raw).data.receipt
      .taskId;
    await waitForTaskStatus(okTaskId, ['succeeded']);

    // 2. Start a second slow streaming task.
    const started = createDeferred<void>();
    const hold = createDeferred<void>();
    streamHandler = (options) => {
      const out = createAssistantMessageEventStream();
      void (async () => {
        const partial = makeAssistantMsg('SENSITIVE_PARTIAL_OUTPUT');
        out.push({
          type: 'text_delta',
          contentIndex: 0,
          delta: 'SENSITIVE_PARTIAL_OUTPUT',
          partial,
        });
        started.resolve();
        await new Promise<void>((res) => {
          if (options?.signal?.aborted) return res();
          options?.signal?.addEventListener('abort', () => res(), { once: true });
          void hold.promise.then(res);
        });
        const errMsg = makeAssistantMsg('', 'aborted');
        out.push({ type: 'error', reason: 'aborted', error: errMsg });
        out.end(errMsg);
      })();
      return { stream: out, getLastHttpStatus: () => 200 };
    };

    const slowSub = await submitTask(alice.token, convId, modelId, 'Second slow turn');
    expect(slowSub.status).toBe(201);
    const slowTaskId = apiSuccessEnvelopeSchema(SubmitTaskResponseSchema).parse(slowSub.raw).data
      .receipt.taskId;
    await started.promise;
    await waitForTaskStatus(slowTaskId, ['running']);

    // 3. Revoke ONLY extraRole's grant -> Alice still has CREATOR_ROLE grant -> task MUST keep running!
    await adminPool.query(
      `UPDATE abi_resource_grant SET revoked_at = now(), revoke_reason = 'test' WHERE id = $1`,
      [grantIds.get(extraRoleId)!],
    );
    invalidation.emit({ type: 'model_grant_revoked', modelId, roleId: extraRoleId });
    await sleep(300);

    const stillRunning = await adminPool.query<{ status: string }>(
      'SELECT status FROM abi_agent_task WHERE id = $1',
      [slowTaskId],
    );
    expect(stillRunning.rows[0]?.status).toBe('running');

    // 4. Revoke Alice's LAST remaining grant -> immediate security termination!
    await adminPool.query(
      `UPDATE abi_resource_grant SET revoked_at = now(), revoke_reason = 'revoked_last' WHERE id = $1`,
      [grantIds.get(CREATOR_ROLE_ID)!],
    );
    invalidation.emit({ type: 'model_grant_revoked', modelId, roleId: CREATOR_ROLE_ID });

    await waitForTaskStatus(slowTaskId, ['failed'], 3_000);

    // 5. Verify termination category = security, message is hidden & empty, audit has no body.
    const taskRow = await adminPool.query<{
      status: string;
      termination_category: string;
      reason_code: string;
    }>('SELECT status, termination_category, reason_code FROM abi_agent_task WHERE id = $1', [
      slowTaskId,
    ]);
    expect(taskRow.rows[0]).toEqual({
      status: 'failed',
      termination_category: 'security',
      reason_code: 'MODEL_ACCESS_REVOKED',
    });

    const msgRes = await fetch(`${baseUrl}/api/v1/conversations/${convId}/messages`, {
      headers: { authorization: `Bearer ${alice.token}` },
    });
    expect(msgRes.status).toBe(200);
    const parsedMsgs = apiSuccessEnvelopeSchema(ConversationMessagesResponseSchema).parse(
      await msgRes.json(),
    );

    // Security-terminated partial answer MUST be completely hidden.
    const hiddenMsg = parsedMsgs.data.messages.find(
      (m) => m.taskId === slowTaskId && m.role === 'assistant',
    );
    expect(hiddenMsg?.status).toBe('hidden');
    expect(hiddenMsg?.content).toBe('');
    expect(JSON.stringify(parsedMsgs.data)).not.toContain('SENSITIVE_PARTIAL_OUTPUT');

    // Previously succeeded normal answer MUST remain readable.
    const okMsg = parsedMsgs.data.messages.find(
      (m) => m.taskId === okTaskId && m.role === 'assistant',
    );
    expect(okMsg?.status).toBe('completed');
    expect(okMsg?.content).toBe('ok reply');

    // Security audit MUST exist and contain NO answer body.
    const secAudit = await adminPool.query<{ detail: unknown }>(
      `SELECT detail FROM abi_operation_audit_log WHERE action = 'task.security_terminated' AND resource_id = $1`,
      [slowTaskId],
    );
    expect(secAudit.rows.length).toBe(1);
    expect(JSON.stringify(secAudit.rows)).not.toContain('SENSITIVE_PARTIAL_OUTPUT');
  });

  it('terminates in-flight task with security hidden state on provider disable and config_version change', async () => {
    const alice = await seedUserAndLogin('alice');
    const { providerId, modelId } = await seedReadyModel([CREATOR_ROLE_ID]);
    const convId = await createConversation(alice.token);

    const started = createDeferred<void>();
    streamHandler = (options) => {
      const out = createAssistantMessageEventStream();
      void (async () => {
        const partial = makeAssistantMsg('CONFIG_CHANGE_HIDDEN');
        out.push({
          type: 'text_delta',
          contentIndex: 0,
          delta: 'CONFIG_CHANGE_HIDDEN',
          partial,
        });
        started.resolve();
        await new Promise<void>((res) => {
          if (options?.signal?.aborted) return res();
          options?.signal?.addEventListener('abort', () => res(), { once: true });
        });
        const errMsg = makeAssistantMsg('', 'aborted');
        out.push({ type: 'error', reason: 'aborted', error: errMsg });
        out.end(errMsg);
      })();
      return { stream: out, getLastHttpStatus: () => 200 };
    };

    const sub = await submitTask(alice.token, convId, modelId, 'test config change');
    expect(sub.status).toBe(201);
    const taskId = apiSuccessEnvelopeSchema(SubmitTaskResponseSchema).parse(sub.raw).data.receipt
      .taskId;
    await started.promise;
    await waitForTaskStatus(taskId, ['running']);

    // Simulate invocation-affecting provider config change.
    await adminPool.query(
      'UPDATE abi_model_provider SET config_version = config_version + 1 WHERE id = $1',
      [providerId],
    );
    invalidation.emit({ type: 'provider_changed', providerId, reason: 'config_changed' });

    await waitForTaskStatus(taskId, ['failed'], 3_000);

    const taskRow = await adminPool.query<{
      termination_category: string;
      reason_code: string;
    }>('SELECT termination_category, reason_code FROM abi_agent_task WHERE id = $1', [taskId]);
    expect(taskRow.rows[0]).toEqual({
      termination_category: 'security',
      reason_code: 'PROVIDER_CONFIG_CHANGED',
    });

    const msgRow = await adminPool.query<{ status: string; content: string }>(
      `SELECT status, content FROM abi_agent_message WHERE task_id = $1 AND role = 'assistant'`,
      [taskId],
    );
    expect(msgRow.rows[0]).toEqual({ status: 'hidden', content: '' });
  });
});
