import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ConversationMessagesResponseSchema,
  SubmitTaskResponseSchema,
  TASK_SSE_BUFFER_MAX_ITEMS,
  TaskSnapshotResponseSchema,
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
    model: 'resume-model',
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

function extractDeltaEvents(rawSse: string): Array<{ seq: number; delta: string }> {
  const out: Array<{ seq: number; delta: string }> = [];
  for (const block of rawSse.split('\n\n')) {
    if (!block.includes('event: message.delta')) continue;
    const dataLine = block.split('\n').find((line) => line.startsWith('data: '));
    if (!dataLine) continue;
    const parsed = JSON.parse(dataLine.slice(6)) as {
      seq: number;
      payload: { delta: string };
    };
    out.push({ seq: parsed.seq, delta: parsed.payload.delta });
  }
  return out;
}

describe('M3-12 SSE Snapshot, Overflow Recovery & Degradation (real PG 18)', () => {
  let adminPool: pg.Pool;
  let storageDir: string;
  let app: INestApplication;
  let baseUrl: string;
  let passwords: PasswordService;
  let runner: AgentRunnerService;
  let streams: TaskEventStreamService;

  const testClock: Clock = { now: () => new Date() };

  let streamHandler: (options?: { signal?: AbortSignal }) => {
    stream: ReturnType<typeof createAssistantMessageEventStream>;
    getLastHttpStatus: () => number | null;
  } = () => {
    const out = createAssistantMessageEventStream();
    const msg = makeAssistantMsg('default');
    queueMicrotask(() => {
      out.push({ type: 'text_delta', contentIndex: 0, delta: 'default', partial: msg });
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
      jwtSecret: 'm3-t12-integration-jwt-secret-32-chars!!',
      dataSourceSecretKey: Buffer.alloc(32, 7).toString('base64'),
      modelSecretKey: Buffer.alloc(32, 9).toString('base64'),
      bootstrapAdminToken: 'bootstrap-secret-token-for-m3-t12-tests-64-chars-abcdef012345678',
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
    const body = (await loginRes.json()) as { data: { accessToken: string } };
    return { userId, token: body.data.accessToken };
  }

  async function seedReadyModel(roleIds: string[]): Promise<{ modelId: string }> {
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
       VALUES ($1, 'resume-model', 'Resume Model', 8192, 1024, 'USD', true, true, 'active', 1)
       RETURNING id`,
      [providerId],
    );
    const modelId = modelRes.rows[0]!.id;
    for (const roleId of roleIds) {
      await adminPool.query(
        `INSERT INTO abi_resource_grant (subject_type, subject_id, resource_kind, resource_id, action)
         VALUES ('role', $1, 'model', $2, 'use')`,
        [roleId, modelId],
      );
    }
    return { modelId };
  }

  async function createConversation(token: string): Promise<string> {
    const res = await fetch(`${baseUrl}/api/v1/conversations`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ clientCreationId: randomUUID(), title: 'resume test' }),
    });
    expect([200, 201]).toContain(res.status);
    const body = (await res.json()) as { data: { conversation: { id: string } } };
    return body.data.conversation.id;
  }

  async function submitTask(token: string, conversationId: string, modelId: string, content: string) {
    const res = await fetch(`${baseUrl}/api/v1/conversations/${conversationId}/tasks`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({ clientRequestId: randomUUID(), content, modelId }),
    });
    expect([200, 201]).toContain(res.status);
    const parsed = apiSuccessEnvelopeSchema(SubmitTaskResponseSchema).parse(await res.json());
    return parsed.data.receipt;
  }

  beforeAll(async () => {
    storageDir = mkdtempSync(join(tmpdir(), 'abi-m3-t12-'));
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
    runner = app.get(AgentRunnerService);
    streams = app.get(TaskEventStreamService);

    runner.setSecurityRevalidateIntervalMsForTesting(100);
    streams.setIntervalsForTesting({ heartbeatMs: 200, revalidateMs: 100 });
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

  it('recovers from mid-stream disconnect via Last-Event-ID with zero duplicates or missing chars', async () => {
    const user = await seedUserAndLogin('alice');
    const { modelId } = await seedReadyModel([CREATOR_ROLE_ID]);
    const convId = await createConversation(user.token);
    const releaseSecondHalf = createDeferred<void>();

    streamHandler = () => {
      const out = createAssistantMessageEventStream();
      void (async () => {
        await sleep(30);
        const part1 = 'ABCDEF';
        out.push({
          type: 'text_delta',
          contentIndex: 0,
          delta: part1,
          partial: makeAssistantMsg(part1),
        });
        await releaseSecondHalf.promise;
        const part2 = 'GHIJKL';
        out.push({
          type: 'text_delta',
          contentIndex: 0,
          delta: part2,
          partial: makeAssistantMsg(part1 + part2),
        });
        const doneMsg = makeAssistantMsg(part1 + part2);
        out.push({ type: 'done', reason: 'stop', message: doneMsg });
        out.end(doneMsg);
      })();
      return { stream: out, getLastHttpStatus: () => 200 };
    };

    const receipt = await submitTask(user.token, convId, modelId, 'alphabet');

    // First subscriber reads part 1 then disconnects mid-stream.
    const abort1 = new AbortController();
    const res1 = await fetch(
      `${baseUrl}/api/v1/conversations/${convId}/tasks/${receipt.taskId}/events`,
      {
        headers: { authorization: `Bearer ${user.token}`, accept: 'text/event-stream' },
        signal: abort1.signal,
      },
    );
    expect(res1.status).toBe(200);
    const reader1 = res1.body!.getReader();
    const dec = new TextDecoder();
    let seen1 = '';
    while (!seen1.includes('ABCDEF')) {
      const { value, done } = await reader1.read();
      if (done) break;
      seen1 += dec.decode(value, { stream: true });
    }
    reader1.releaseLock();
    abort1.abort();

    const deltas1 = extractDeltaEvents(seen1);
    const lastSeq1 = deltas1[deltas1.length - 1]!.seq;
    expect(deltas1.map((d) => d.delta).join('')).toBe('ABCDEF');

    // Release second half while client is disconnected, then resume with Last-Event-ID.
    releaseSecondHalf.resolve();
    await sleep(100);

    const res2 = await fetch(
      `${baseUrl}/api/v1/conversations/${convId}/tasks/${receipt.taskId}/events`,
      {
        headers: {
          authorization: `Bearer ${user.token}`,
          accept: 'text/event-stream',
          'last-event-id': String(lastSeq1),
        },
      },
    );
    expect(res2.status).toBe(200);
    const seen2 = await res2.text();
    const deltas2 = extractDeltaEvents(seen2);
    expect(deltas2.map((d) => d.delta).join('')).toBe('GHIJKL');
    expect(deltas1.map((d) => d.delta).join('') + deltas2.map((d) => d.delta).join('')).toBe(
      'ABCDEFGHIJKL',
    );
  });

  it('recovers from 512-item ring-buffer overflow via snapshot_required control event and GET /snapshot', async () => {
    const user = await seedUserAndLogin('alice');
    const { modelId } = await seedReadyModel([CREATOR_ROLE_ID]);
    const convId = await createConversation(user.token);
    const releaseDone = createDeferred<void>();
    const totalChunks = TASK_SSE_BUFFER_MAX_ITEMS + 20;

    streamHandler = () => {
      const out = createAssistantMessageEventStream();
      void (async () => {
        let acc = '';
        for (let i = 1; i <= totalChunks; i++) {
          const piece = i <= totalChunks ? 'a' : '';
          acc += piece;
          out.push({
            type: 'text_delta',
            contentIndex: 0,
            delta: piece,
            partial: makeAssistantMsg(acc),
          });
        }
        await releaseDone.promise;
        const doneMsg = makeAssistantMsg(acc);
        out.push({ type: 'done', reason: 'stop', message: doneMsg });
        out.end(doneMsg);
      })();
      return { stream: out, getLastHttpStatus: () => 200 };
    };

    const receipt = await submitTask(user.token, convId, modelId, 'overflow');
    // Wait until all 532 deltas are emitted and evicted (> 512 buffer cap).
    await sleep(250);

    // Reconnecting with stale Last-Event-ID = 1 MUST receive snapshot_required.
    const staleRes = await fetch(
      `${baseUrl}/api/v1/conversations/${convId}/tasks/${receipt.taskId}/events`,
      {
        headers: {
          authorization: `Bearer ${user.token}`,
          accept: 'text/event-stream',
          'last-event-id': '1',
        },
      },
    );
    expect(staleRes.status).toBe(200);
    const staleText = await staleRes.text();
    expect(staleText).toContain('event: stream.control');
    expect(staleText).toContain('"reason":"snapshot_required"');

    // Authorized snapshot returns persisted coveredEventSeq & message content.
    releaseDone.resolve();
    let finalSnapshot = null;
    for (let i = 0; i < 40; i++) {
      const snapRes = await fetch(
        `${baseUrl}/api/v1/conversations/${convId}/tasks/${receipt.taskId}/snapshot`,
        { headers: { authorization: `Bearer ${user.token}` } },
      );
      expect(snapRes.status).toBe(200);
      const parsed = apiSuccessEnvelopeSchema(TaskSnapshotResponseSchema).parse(
        await snapRes.json(),
      );
      finalSnapshot = parsed.data;
      if (finalSnapshot.status === 'succeeded') break;
      await sleep(50);
    }

    expect(finalSnapshot?.status).toBe('succeeded');
    expect(finalSnapshot?.message?.content.length).toBe(totalChunks);
    expect(finalSnapshot?.coveredEventSeq).toBeGreaterThan(totalChunks);

    // Messages endpoint also includes coveredEventSeq.
    const msgsRes = await fetch(`${baseUrl}/api/v1/conversations/${convId}/messages`, {
      headers: { authorization: `Bearer ${user.token}` },
    });
    expect(msgsRes.status).toBe(200);
    const msgs = apiSuccessEnvelopeSchema(ConversationMessagesResponseSchema).parse(
      await msgsRes.json(),
    );
    const assistantMsg = msgs.data.messages.find(
      (m) => m.taskId === receipt.taskId && m.role === 'assistant',
    );
    expect(assistantMsg?.coveredEventSeq).toBe(finalSnapshot?.coveredEventSeq);
  });

  it('hides security-terminated content on snapshot and returns 404 after conversation deletion or cross-user access', async () => {
    const alice = await seedUserAndLogin('alice');
    const bob = await seedUserAndLogin('bob');
    const { modelId } = await seedReadyModel([CREATOR_ROLE_ID]);
    const convId = await createConversation(alice.token);

    const receipt = await submitTask(alice.token, convId, modelId, 'guarded');
    for (let i = 0; i < 40; i++) {
      const q = await adminPool.query<{ status: string }>(
        `SELECT status FROM abi_agent_task WHERE id = $1`,
        [receipt.taskId],
      );
      if (q.rows[0]?.status === 'succeeded') break;
      await sleep(50);
    }

    // Mark task as security-terminated with partial text in DB to verify defense-in-depth.
    await adminPool.query(
      `UPDATE abi_agent_task SET status = 'failed', termination_category = 'security' WHERE id = $1`,
      [receipt.taskId],
    );
    await adminPool.query(
      `UPDATE abi_agent_message SET status = 'partial', content = 'secret-leak' WHERE task_id = $1 AND role = 'assistant'`,
      [receipt.taskId],
    );

    const aliceSnap = await fetch(
      `${baseUrl}/api/v1/conversations/${convId}/tasks/${receipt.taskId}/snapshot`,
      { headers: { authorization: `Bearer ${alice.token}` } },
    );
    expect(aliceSnap.status).toBe(200);
    const parsed = apiSuccessEnvelopeSchema(TaskSnapshotResponseSchema).parse(
      await aliceSnap.json(),
    );
    expect(parsed.data.message?.status).toBe('hidden');
    expect(parsed.data.message?.content).toBe('');
    expect(parsed.data.coveredEventSeq).toBe(0);

    // Cross-user -> 404
    const bobSnap = await fetch(
      `${baseUrl}/api/v1/conversations/${convId}/tasks/${receipt.taskId}/snapshot`,
      { headers: { authorization: `Bearer ${bob.token}` } },
    );
    expect(bobSnap.status).toBe(404);

    // After conversation deletion -> 404 on snapshot and SSE
    const delRes = await fetch(`${baseUrl}/api/v1/conversations/${convId}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${alice.token}` },
    });
    expect([200, 204]).toContain(delRes.status);

    const deletedSnap = await fetch(
      `${baseUrl}/api/v1/conversations/${convId}/tasks/${receipt.taskId}/snapshot`,
      { headers: { authorization: `Bearer ${alice.token}` } },
    );
    expect(deletedSnap.status).toBe(404);

    const deletedSse = await fetch(
      `${baseUrl}/api/v1/conversations/${convId}/tasks/${receipt.taskId}/events`,
      { headers: { authorization: `Bearer ${alice.token}`, accept: 'text/event-stream' } },
    );
    expect(deletedSse.status).toBe(404);
  });
});
