import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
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
import { TaskEventStreamService } from '../../src/agent/task-event-stream.service.js';
import { AppModule } from '../../src/app.module.js';
import { CLOCK, type Clock } from '../../src/core/clock/clock.js';
import { APP_CONFIG, type AppConfig } from '../../src/core/config/app-config.js';
import { applyMigrations } from '../../src/core/database/migration-runner.js';
import { requestContextMiddleware } from '../../src/core/http/request-context.middleware.js';
import { SecurityInvalidationService } from '../../src/core/runtime/security-invalidation.service.js';
import { PasswordService } from '../../src/identity/password.service.js';
import { SessionService } from '../../src/identity/session.service.js';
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
    model: 'stream-model',
    usage: {
      input: 10,
      output: 12,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 22,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    timestamp: Date.now(),
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((res) => setTimeout(res, ms));
}

async function readSseUntil(
  response: Response,
  predicate: (accumulated: string) => boolean,
  timeoutMs = 5_000,
): Promise<{ text: string; done: boolean }> {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder('utf-8');
  let text = '';
  const deadline = Date.now() + timeoutMs;

  try {
    while (Date.now() < deadline) {
      const remaining = Math.max(20, deadline - Date.now());
      const readResult = await Promise.race([
        reader.read(),
        sleep(remaining).then(() => ({ timeout: true as const })),
      ]);
      if ('timeout' in readResult) {
        break;
      }
      if (readResult.done) {
        text += decoder.decode();
        return { text, done: true };
      }
      text += decoder.decode(readResult.value, { stream: true });
      if (predicate(text)) {
        return { text, done: false };
      }
    }
    return { text, done: false };
  } finally {
    reader.releaseLock();
  }
}

describe('M3-11 Task-Level SSE Streaming & Continuous Re-Auth (real PG 18)', () => {
  let adminPool: pg.Pool;
  let storageDir: string;
  let app: INestApplication;
  let baseUrl: string;
  let passwords: PasswordService;
  let sessions: SessionService;
  let runner: AgentRunnerService;
  let streams: TaskEventStreamService;
  let invalidation: SecurityInvalidationService;

  const testClock: Clock = { now: () => new Date() };

  let streamHandler: (options?: { signal?: AbortSignal }) => {
    stream: ReturnType<typeof createAssistantMessageEventStream>;
    getLastHttpStatus: () => number | null;
    getRetryAfterHeader: () => string | null;
    isPreConnectFailure: () => boolean;
    hasReceivedResponse: () => boolean;
  } = () => {
    const out = createAssistantMessageEventStream();
    const msg = makeAssistantMsg('default');
    queueMicrotask(() => {
      out.push({ type: 'text_delta', contentIndex: 0, delta: 'default', partial: msg });
      out.push({ type: 'done', reason: 'stop', message: msg });
      out.end(msg);
    });
    return {
      stream: out,
      getLastHttpStatus: () => 200,
      getRetryAfterHeader: () => null,
      isPreConnectFailure: () => false,
      hasReceivedResponse: () => true,
    };
  };

  function makeConfig(): AppConfig {
    return {
      nodeEnv: 'test',
      port: 0,
      host: '127.0.0.1',
      platformDbUrl: DB_URL,
      platformDbPoolMax: 16,
      jwtSecret: 'm3-t11-integration-jwt-secret-32-chars!!',
      dataSourceSecretKey: Buffer.alloc(32, 7).toString('base64'),
      modelSecretKey: Buffer.alloc(32, 9).toString('base64'),
      bootstrapAdminToken: 'bootstrap-secret-token-for-m3-t11-tests-64-chars-abcdef012345678',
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
  ): Promise<{ userId: string; token: string; sessionId: string; refreshCookie: string }> {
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
      await adminPool.query(`INSERT INTO abi_role_member (role_id, user_id) VALUES ($1, $2)`, [
        roleId,
        userId,
      ]);
    }
    const loginRes = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
    expect(loginRes.status).toBe(200);
    const setCookie = loginRes.headers.get('set-cookie') ?? '';
    const refreshCookie = setCookie.split(';')[0] ?? '';
    const body = (await loginRes.json()) as {
      data: { accessToken: string; sessionId: string };
    };
    return {
      userId,
      token: body.data.accessToken,
      sessionId: body.data.sessionId,
      refreshCookie,
    };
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
       VALUES ($1, 'stream-model', 'Stream Model', 8192, 1024, 'USD', true, true, 'active', 1)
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
      body: JSON.stringify({ clientCreationId: randomUUID(), title: 'sse test' }),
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
    expect([200, 201]).toContain(res.status);
    const parsed = apiSuccessEnvelopeSchema(SubmitTaskResponseSchema).parse(await res.json());
    return parsed.data.receipt;
  }

  beforeAll(async () => {
    storageDir = mkdtempSync(join(tmpdir(), 'abi-m3-t11-'));
    adminPool = new Pool({ connectionString: DB_URL });
    await applyMigrations(adminPool, MIGRATIONS_DIR);

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(APP_CONFIG)
      .useValue(makeConfig())
      .overrideProvider(CLOCK)
      .useValue(testClock)
      .overrideProvider(PiAiClientService)
      .useValue({
        stream: (_target: unknown, _ctx: unknown, opts?: { signal?: AbortSignal }) =>
          streamHandler(opts),
      })
      .compile();

    app = moduleRef.createNestApplication();
    app.use(cookieParser());
    app.use(requestContextMiddleware);
    app.setGlobalPrefix('api/v1', {
      exclude: [{ path: 'health', method: RequestMethod.GET }],
    });
    await app.init();
    await app.listen(0, '127.0.0.1');

    const address = app.getHttpServer().address() as { port: number };
    baseUrl = `http://127.0.0.1:${address.port}`;
    passwords = app.get(PasswordService);
    sessions = app.get(SessionService);
    runner = app.get(AgentRunnerService);
    streams = app.get(TaskEventStreamService);
    invalidation = app.get(SecurityInvalidationService);

    runner.setSecurityRevalidateIntervalMsForTesting(40);
    streams.setIntervalsForTesting({ heartbeatMs: 120, revalidateMs: 50 });
  });

  afterAll(async () => {
    await app?.close();
    await adminPool?.end();
    if (storageDir) {
      rmSync(storageDir, { recursive: true, force: true });
    }
  });

  beforeEach(async () => {
    await resetState();
  });

  it('streams first message.delta before terminal task.succeeded with X-Accel-Buffering: no and no per-token DB writes', async () => {
    const user = await seedUserAndLogin('alice');
    const { modelId } = await seedReadyModel([CREATOR_ROLE_ID]);
    const convId = await createConversation(user.token);

    const releaseFinal = createDeferred<void>();
    const firstChunkEmitted = createDeferred<void>();

    streamHandler = () => {
      const out = createAssistantMessageEventStream();
      const partial = makeAssistantMsg('你好');
      void (async () => {
        await sleep(80);
        out.push({ type: 'text_delta', contentIndex: 0, delta: '你好', partial });
        firstChunkEmitted.resolve();
        await releaseFinal.promise;
        const doneMsg = makeAssistantMsg('你好，世界！');
        out.push({ type: 'text_delta', contentIndex: 0, delta: '，世界！', partial: doneMsg });
        out.push({ type: 'done', reason: 'stop', message: doneMsg });
        out.end(doneMsg);
      })();
      return {
      stream: out,
      getLastHttpStatus: () => 200,
      getRetryAfterHeader: () => null,
      isPreConnectFailure: () => false,
      hasReceivedResponse: () => true,
    };
    };

    const receipt = await submitTask(user.token, convId, modelId, 'say hello');

    const res = await fetch(
      `${baseUrl}/api/v1/conversations/${convId}/tasks/${receipt.taskId}/events`,
      {
        headers: {
          authorization: `Bearer ${user.token}`,
          accept: 'text/event-stream',
        },
      },
    );

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/event-stream; charset=utf-8');
    expect(res.headers.get('cache-control')).toBe('no-cache, no-transform');
    expect(res.headers.get('x-accel-buffering')).toBe('no');

    // First chunk must arrive BEFORE we release the terminal event!
    const early = await readSseUntil(res, (txt) => txt.includes('"delta":"你好"'), 4_000);
    expect(early.text).toContain('event: message.delta');
    expect(early.text).toContain('"delta":"你好"');
    expect(early.text).not.toContain('event: task.succeeded');
    expect(early.text).not.toContain('"success":true');

    // Release completion and read until stream closes.
    releaseFinal.resolve();
    const rest = await readSseUntil(res, (txt) => txt.includes('event: task.succeeded'), 4_000);
    expect(rest.text).toContain('"delta":"，世界！"');
    expect(rest.text).toContain('event: task.succeeded');
    expect(rest.text).not.toContain('"thinking"');

    // Verify per-token message.delta was NOT persisted to PG abi_agent_task_event.
    const dbEvents = await adminPool.query<{ event_type: string; seq: number }>(
      `SELECT event_type, seq FROM abi_agent_task_event WHERE task_id = $1 ORDER BY seq ASC`,
      [receipt.taskId],
    );
    const eventTypes = dbEvents.rows.map((r) => r.event_type);
    expect(eventTypes).not.toContain('message.delta');
    expect(eventTypes).toContain('task.accepted');
    expect(eventTypes).toContain('task.started');
    expect(eventTypes).toContain('message.started');
    expect(eventTypes).toContain('task.succeeded');

    // Verify seq values are strictly increasing across persisted events.
    const seqs = dbEvents.rows.map((r) => Number(r.seq));
    for (let i = 1; i < seqs.length; i++) {
      expect(seqs[i]!).toBeGreaterThan(seqs[i - 1]!);
    }

    // Reconnect with Last-Event-ID = last seq must not replay duplicates.
    const maxSeq = seqs[seqs.length - 1]!;
    const replayRes = await fetch(
      `${baseUrl}/api/v1/conversations/${convId}/tasks/${receipt.taskId}/events`,
      {
        headers: {
          authorization: `Bearer ${user.token}`,
          accept: 'text/event-stream',
          'last-event-id': String(maxSeq),
        },
      },
    );
    expect(replayRes.status).toBe(200);
    const replayText = await replayRes.text();
    expect(replayText.trim()).toBe('');
  });

  it('rejects credentials in URL and cross-user / wrong-conversation subscriptions', async () => {
    const alice = await seedUserAndLogin('alice');
    const bob = await seedUserAndLogin('bob');
    const { modelId } = await seedReadyModel([CREATOR_ROLE_ID]);
    const convId = await createConversation(alice.token);
    const conv2Id = await createConversation(alice.token);
    const receipt = await submitTask(alice.token, convId, modelId, 'private');

    // Credential in query string -> 400
    const urlCredRes = await fetch(
      `${baseUrl}/api/v1/conversations/${convId}/tasks/${receipt.taskId}/events?token=${alice.token}`,
      {
        headers: { authorization: `Bearer ${alice.token}`, accept: 'text/event-stream' },
      },
    );
    expect(urlCredRes.status).toBe(400);

    // Cross-user access -> 404
    const bobRes = await fetch(
      `${baseUrl}/api/v1/conversations/${convId}/tasks/${receipt.taskId}/events`,
      {
        headers: { authorization: `Bearer ${bob.token}`, accept: 'text/event-stream' },
      },
    );
    expect(bobRes.status).toBe(404);

    // Mismatched conversationId -> 404
    const wrongConvRes = await fetch(
      `${baseUrl}/api/v1/conversations/${conv2Id}/tasks/${receipt.taskId}/events`,
      {
        headers: { authorization: `Bearer ${alice.token}`, accept: 'text/event-stream' },
      },
    );
    expect(wrongConvRes.status).toBe(404);
  });

  it('keeps sid stable on normal refresh without disconnecting active tab; closes stream on session revoke without cancelling task', async () => {
    const user = await seedUserAndLogin('alice');
    const { modelId } = await seedReadyModel([CREATOR_ROLE_ID]);
    const convId = await createConversation(user.token);
    const releaseTask = createDeferred<void>();

    streamHandler = () => {
      const out = createAssistantMessageEventStream();
      const partial = makeAssistantMsg('alive');
      void (async () => {
        await sleep(50);
        out.push({ type: 'text_delta', contentIndex: 0, delta: 'alive', partial });
        await releaseTask.promise;
        const doneMsg = makeAssistantMsg('alive and complete');
        out.push({ type: 'text_delta', contentIndex: 0, delta: ' and complete', partial: doneMsg });
        out.push({ type: 'done', reason: 'stop', message: doneMsg });
        out.end(doneMsg);
      })();
      return {
      stream: out,
      getLastHttpStatus: () => 200,
      getRetryAfterHeader: () => null,
      isPreConnectFailure: () => false,
      hasReceivedResponse: () => true,
    };
    };

    const receipt = await submitTask(user.token, convId, modelId, 'long task');
    const abortCtrl = new AbortController();
    const sseRes = await fetch(
      `${baseUrl}/api/v1/conversations/${convId}/tasks/${receipt.taskId}/events`,
      {
        headers: { authorization: `Bearer ${user.token}`, accept: 'text/event-stream' },
        signal: abortCtrl.signal,
      },
    );
    expect(sseRes.status).toBe(200);

    // Wait for first delta and verify heartbeat does not break stream.
    const initial = await readSseUntil(sseRes, (t) => t.includes('"delta":"alive"'), 3_000);
    expect(initial.text).toContain('"delta":"alive"');

    // Normal refresh in another tab keeps sid stable!
    const refreshRes = await fetch(`${baseUrl}/api/v1/auth/refresh`, {
      method: 'POST',
      headers: { cookie: user.refreshCookie },
    });
    expect(refreshRes.status).toBe(200);
    const refreshBody = (await refreshRes.json()) as { data: { sessionId: string } };
    expect(refreshBody.data.sessionId).toBe(user.sessionId);

    // Revoking the session closes the SSE stream with auth_expired, while task keeps running!
    await sessions.revokeSession(user.sessionId, 'logout');
    const closedChunk = await readSseUntil(
      sseRes,
      (t) => t.includes('"reason":"auth_expired"'),
      3_000,
    );
    expect(closedChunk.text).toContain('event: stream.control');
    expect(closedChunk.text).toContain('"reason":"auth_expired"');

    // Release task and confirm it still succeeded cleanly (session revoke != task cancel).
    releaseTask.resolve();
    let finalStatus = '';
    for (let i = 0; i < 40; i++) {
      const q = await adminPool.query<{ status: string }>(
        `SELECT status FROM abi_agent_task WHERE id = $1`,
        [receipt.taskId],
      );
      finalStatus = q.rows[0]?.status ?? '';
      if (finalStatus === 'succeeded') break;
      await sleep(50);
    }
    expect(finalStatus).toBe('succeeded');
  });

  it('closes stream with forbidden on chat.use revoke and security_terminated on model grant revoke without replaying hidden content', async () => {
    const alice = await seedUserAndLogin('alice');
    const { modelId } = await seedReadyModel([CREATOR_ROLE_ID]);
    const convId = await createConversation(alice.token);
    const releaseTask = createDeferred<void>();

    streamHandler = (opts) => {
      const out = createAssistantMessageEventStream();
      const partial = makeAssistantMsg('sensitive-partial');
      const onAbort = () => {
        const aborted = makeAssistantMsg('', 'aborted');
        out.push({ type: 'error', reason: 'aborted', error: aborted });
        out.end(aborted);
        releaseTask.resolve();
      };
      opts?.signal?.addEventListener('abort', onAbort, { once: true });
      void (async () => {
        await sleep(50);
        if (opts?.signal?.aborted) return;
        out.push({ type: 'text_delta', contentIndex: 0, delta: 'sensitive-partial', partial });
        await releaseTask.promise;
        if (opts?.signal?.aborted) return;
        const doneMsg = makeAssistantMsg('sensitive-partial-end');
        out.push({ type: 'done', reason: 'stop', message: doneMsg });
        out.end(doneMsg);
      })();
      return {
      stream: out,
      getLastHttpStatus: () => 200,
      getRetryAfterHeader: () => null,
      isPreConnectFailure: () => false,
      hasReceivedResponse: () => true,
    };
    };

    const receipt = await submitTask(alice.token, convId, modelId, 'guarded');
    const sseRes = await fetch(
      `${baseUrl}/api/v1/conversations/${convId}/tasks/${receipt.taskId}/events`,
      {
        headers: { authorization: `Bearer ${alice.token}`, accept: 'text/event-stream' },
      },
    );
    expect(sseRes.status).toBe(200);
    const initial = await readSseUntil(
      sseRes,
      (t) => t.includes('"delta":"sensitive-partial"'),
      3_000,
    );
    expect(initial.text).toContain('sensitive-partial');

    // Revoke model grant mid-stream -> security termination!
    await adminPool.query(
      `UPDATE abi_resource_grant SET revoked_at = now()
       WHERE resource_kind = 'model' AND resource_id = $1`,
      [modelId],
    );
    invalidation.emit({ type: 'model_grant_revoked', modelId, roleId: CREATOR_ROLE_ID });

    const terminated = await readSseUntil(
      sseRes,
      (t) => t.includes('"reason":"security_terminated"'),
      4_000,
    );
    expect(terminated.text).toContain('"reason":"security_terminated"');
    releaseTask.resolve();

    // Wait for DB finalization and confirm hidden content is never replayed on reconnect.
    for (let i = 0; i < 40; i++) {
      const q = await adminPool.query<{ termination_category: string | null }>(
        `SELECT termination_category FROM abi_agent_task WHERE id = $1`,
        [receipt.taskId],
      );
      if (q.rows[0]?.termination_category === 'security') break;
      await sleep(50);
    }

    const replay = await fetch(
      `${baseUrl}/api/v1/conversations/${convId}/tasks/${receipt.taskId}/events`,
      {
        headers: { authorization: `Bearer ${alice.token}`, accept: 'text/event-stream' },
      },
    );
    expect(replay.status).toBe(200);
    const replayText = await replay.text();
    expect(replayText).not.toContain('sensitive-partial');
    expect(replayText).toContain('"reason":"security_terminated"');

    // Also verify revoking chat.use closes an active stream with forbidden.
    const bob = await seedUserAndLogin('bob');
    const customRoleRes = await adminPool.query<{ id: string }>(
      `INSERT INTO abi_role (code, name, is_builtin) VALUES ('chat_temp', 'Chat Temp', false) RETURNING id`,
    );
    const tempRoleId = customRoleRes.rows[0]!.id;
    await adminPool.query(
      `INSERT INTO abi_role_permission (role_id, permission_code) VALUES ($1, 'chat.use')`,
      [tempRoleId],
    );
    await adminPool.query(`DELETE FROM abi_role_member WHERE user_id = $1`, [bob.userId]);
    await adminPool.query(`INSERT INTO abi_role_member (role_id, user_id) VALUES ($1, $2)`, [
      tempRoleId,
      bob.userId,
    ]);
    await adminPool.query(
      `INSERT INTO abi_resource_grant (subject_type, subject_id, resource_kind, resource_id, action)
       VALUES ('role', $1, 'model', $2, 'use')`,
      [tempRoleId, modelId],
    );

    const bobConvId = await createConversation(bob.token);
    const bobRelease = createDeferred<void>();
    streamHandler = () => {
      const out = createAssistantMessageEventStream();
      void (async () => {
        await bobRelease.promise;
        const doneMsg = makeAssistantMsg('done');
        out.push({ type: 'done', reason: 'stop', message: doneMsg });
        out.end(doneMsg);
      })();
      return {
      stream: out,
      getLastHttpStatus: () => 200,
      getRetryAfterHeader: () => null,
      isPreConnectFailure: () => false,
      hasReceivedResponse: () => true,
    };
    };
    const bobReceipt = await submitTask(bob.token, bobConvId, modelId, 'bob');
    const bobSse = await fetch(
      `${baseUrl}/api/v1/conversations/${bobConvId}/tasks/${bobReceipt.taskId}/events`,
      {
        headers: { authorization: `Bearer ${bob.token}`, accept: 'text/event-stream' },
      },
    );
    expect(bobSse.status).toBe(200);

    await adminPool.query(
      `DELETE FROM abi_role_permission WHERE role_id = $1 AND permission_code = 'chat.use'`,
      [tempRoleId],
    );
    invalidation.emit({ type: 'role_permissions_changed', roleId: tempRoleId });
    const bobClosed = await readSseUntil(
      bobSse,
      (t) =>
        t.includes('"reason":"forbidden"') || t.includes('"reason":"security_terminated"'),
      3_000,
    );
    expect(bobClosed.text).toMatch(/"reason":"(forbidden|security_terminated)"/);
    bobRelease.resolve();
  });
});
