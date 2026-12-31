import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SubmitTaskResponseSchema,
  TaskReceiptSchema,
  apiSuccessEnvelopeSchema,
} from '@abi/shared';
import { RequestMethod, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import cookieParser from 'cookie-parser';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  TASK_DISPATCHER,
  TaskAdmissionService,
  type TaskDispatcher,
} from '../../src/agent/task-admission.service.js';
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
const VIEWER_ROLE_ID = 'a1b00000-0000-4000-8000-000000000003';

describe('M3-6 Task Admission, Receipt & Concurrency (real PG 18)', () => {
  let adminPool: pg.Pool;
  let storageDir: string;
  let app: INestApplication;
  let baseUrl: string;
  let passwords: PasswordService;
  let taskAdmission: TaskAdmissionService;
  let dispatchedTaskIds: string[] = [];
  let dispatchObservedCommittedRow: boolean[] = [];

  const fixedNow = new Date('2026-12-31T12:00:15.000Z');
  const testClock: Clock = {
    now: () => fixedNow,
  };

  function makeConfig(): AppConfig {
    return {
      nodeEnv: 'test',
      port: 0,
      host: '127.0.0.1',
      platformDbUrl: DB_URL,
      platformDbPoolMax: 16,
      jwtSecret: 'm3-t6-integration-jwt-secret-32-chars!!',
      dataSourceSecretKey: Buffer.alloc(32, 7).toString('base64'),
      modelSecretKey: Buffer.alloc(32, 9).toString('base64'),
      bootstrapAdminToken: 'bootstrap-secret-token-for-m3-t6-tests-64-chars-abcdef0123456789',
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
    dispatchedTaskIds = [];
    dispatchObservedCommittedRow = [];
    await adminPool.query('DROP TRIGGER IF EXISTS trg_fail_task_event ON abi_agent_task_event');
    await adminPool.query('DROP FUNCTION IF EXISTS fail_task_event_for_test()');
    await adminPool.query(
      'UPDATE abi_instance_meta SET bootstrapped_at = NULL, bootstrapped_by_user_id = NULL, bootstrap_token_hash = NULL WHERE id = 1',
    );
    await adminPool.query('DELETE FROM abi_agent_task_event');
    await adminPool.query('DELETE FROM abi_agent_message');
    await adminPool.query('DELETE FROM abi_agent_task');
    await adminPool.query('DELETE FROM abi_agent_rate_bucket');
    await adminPool.query('DELETE FROM abi_agent_conversation');
    await adminPool.query('DELETE FROM abi_resource_grant');
    await adminPool.query('DELETE FROM abi_model');
    await adminPool.query('DELETE FROM abi_model_provider_secret');
    await adminPool.query('DELETE FROM abi_model_provider');
    await adminPool.query('DELETE FROM abi_user_session');
    await adminPool.query('DELETE FROM abi_role_member');
    await adminPool.query('DELETE FROM abi_role WHERE is_builtin = false');
    await adminPool.query('DELETE FROM abi_operation_audit_log');
    await adminPool.query('DELETE FROM abi_access_log');
    await adminPool.query('DELETE FROM abi_user');
  }

  async function createUserAndLogin(username: string, roleId: string): Promise<{
    userId: string;
    accessToken: string;
  }> {
    const hash = await passwords.hashPassword('StrongPass!123');
    const res = await adminPool.query<{ id: string }>(
      `INSERT INTO abi_user (username, display_name, password_hash, status)
       VALUES ($1, $1, $2, 'active')
       RETURNING id`,
      [username, hash],
    );
    const userId = res.rows[0]!.id;
    await adminPool.query(
      `INSERT INTO abi_role_member (role_id, user_id) VALUES ($1, $2)`,
      [roleId, userId],
    );

    const loginRes = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password: 'StrongPass!123' }),
    });
    expect(loginRes.status).toBe(200);
    const loginBody = (await loginRes.json()) as {
      data: { accessToken: string };
    };
    return { userId, accessToken: loginBody.data.accessToken };
  }

  async function createConversation(accessToken: string, title = 'Test Chat'): Promise<string> {
    const res = await fetch(`${baseUrl}/api/v1/conversations`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify({ clientCreationId: randomUUID(), title }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { data: { conversation: { id: string } } };
    return body.data.conversation.id;
  }

  async function seedAuthorizedModel(roleId: string): Promise<{
    providerId: string;
    modelId: string;
  }> {
    const pRes = await adminPool.query<{ id: string }>(
      `INSERT INTO abi_model_provider (name, protocol, base_url, auth_mode, allow_private_http, status, config_version)
       VALUES ('Test OpenAI', 'openai_chat_completions', 'https://api.example.com/v1', 'none', false, 'active', 1)
       RETURNING id`,
    );
    const providerId = pRes.rows[0]!.id;

    const mRes = await adminPool.query<{ id: string }>(
      `INSERT INTO abi_model (
         provider_id, upstream_model_id, display_name,
         context_window_tokens, max_output_tokens, currency,
         input_price_per_million, output_price_per_million,
         text_ready, streaming_ready, status, config_version
       )
       VALUES ($1, 'gpt-test', 'GPT Test', 128000, 8192, 'USD', 1.500000, 6.000000, true, true, 'active', 1)
       RETURNING id`,
      [providerId],
    );
    const modelId = mRes.rows[0]!.id;

    await adminPool.query(
      `INSERT INTO abi_resource_grant (subject_type, subject_id, resource_kind, resource_id, action)
       VALUES ('role', $1, 'model', $2, 'use')`,
      [roleId, modelId],
    );

    return { providerId, modelId };
  }

  beforeAll(async () => {
    storageDir = mkdtempSync(join(tmpdir(), 'abi-m3-t6-'));
    adminPool = new Pool({ connectionString: DB_URL });
    await applyMigrations(adminPool, MIGRATIONS_DIR);

    const dispatcher: TaskDispatcher = {
      dispatch: async (taskId: string) => {
        dispatchedTaskIds.push(taskId);
        // Verify from a separate pool connection that the task row is ALREADY committed!
        const check = await adminPool.query('SELECT status FROM abi_agent_task WHERE id = $1', [
          taskId,
        ]);
        dispatchObservedCommittedRow.push(check.rows.length === 1);
      },
    };

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(APP_CONFIG)
      .useValue(makeConfig())
      .overrideProvider(CLOCK)
      .useValue(testClock)
      .overrideProvider(TASK_DISPATCHER)
      .useValue(dispatcher)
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

  it('admits a task atomically, freezes snapshots, dispatches post-commit, and replays same request id', async () => {
    const alice = await createUserAndLogin('alice', CREATOR_ROLE_ID);
    const { modelId } = await seedAuthorizedModel(CREATOR_ROLE_ID);
    const convId = await createConversation(alice.accessToken);
    const clientRequestId = randomUUID();

    const submitPayload = {
      clientRequestId,
      action: 'send',
      content: '  hello with spaces\n',
      modelId,
      historyMode: 'include_history',
    };

    const firstRes = await fetch(`${baseUrl}/api/v1/conversations/${convId}/tasks`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${alice.accessToken}`,
      },
      body: JSON.stringify(submitPayload),
    });
    expect(firstRes.status).toBe(201);
    const firstBody = apiSuccessEnvelopeSchema(SubmitTaskResponseSchema).parse(
      await firstRes.json(),
    );
    expect(firstBody.data.replayed).toBe(false);
    expect(firstBody.data.receipt.conversationId).toBe(convId);
    expect(firstBody.data.receipt.clientRequestId).toBe(clientRequestId);
    expect(firstBody.data.receipt.status).toBe('accepted');

    // Dispatcher must have run AFTER commit.
    expect(dispatchedTaskIds).toEqual([firstBody.data.receipt.taskId]);
    expect(dispatchObservedCommittedRow).toEqual([true]);

    // Verify user message, task.accepted event, and rate bucket count.
    const msgRows = await adminPool.query<{ content: string; role: string }>(
      'SELECT content, role FROM abi_agent_message WHERE task_id = $1',
      [firstBody.data.receipt.taskId],
    );
    expect(msgRows.rows).toEqual([{ content: '  hello with spaces\n', role: 'user' }]);

    const eventRows = await adminPool.query<{ seq: number; event_type: string }>(
      'SELECT seq, event_type FROM abi_agent_task_event WHERE task_id = $1',
      [firstBody.data.receipt.taskId],
    );
    expect(eventRows.rows).toEqual([{ seq: 1, event_type: 'task.accepted' }]);

    const bucketRows = await adminPool.query<{ count: number }>(
      'SELECT count FROM abi_agent_rate_bucket WHERE subject_key = $1',
      [alice.userId],
    );
    expect(bucketRows.rows[0]?.count).toBe(1);

    // Disable the model AND archive the conversation — idempotent replay & receipt lookup MUST still succeed!
    await adminPool.query(`UPDATE abi_model SET status = 'disabled' WHERE id = $1`, [modelId]);
    await adminPool.query(`UPDATE abi_agent_conversation SET status = 'archived' WHERE id = $1`, [
      convId,
    ]);

    const replayRes = await fetch(`${baseUrl}/api/v1/conversations/${convId}/tasks`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${alice.accessToken}`,
      },
      body: JSON.stringify(submitPayload),
    });
    expect(replayRes.status).toBe(200);
    const replayBody = apiSuccessEnvelopeSchema(SubmitTaskResponseSchema).parse(
      await replayRes.json(),
    );
    expect(replayBody.data.replayed).toBe(true);
    expect(replayBody.data.receipt).toEqual(firstBody.data.receipt);
    expect(dispatchedTaskIds).toHaveLength(1); // Not dispatched again.

    // Rate bucket MUST NOT increment on replay.
    const bucketAfterReplay = await adminPool.query<{ count: number }>(
      'SELECT count FROM abi_agent_rate_bucket WHERE subject_key = $1',
      [alice.userId],
    );
    expect(bucketAfterReplay.rows[0]?.count).toBe(1);

    // Lost-response recovery via GET receipt.
    const receiptRes = await fetch(
      `${baseUrl}/api/v1/conversations/${convId}/receipts/${clientRequestId}`,
      { headers: { Authorization: `Bearer ${alice.accessToken}` } },
    );
    expect(receiptRes.status).toBe(200);
    const receiptBody = apiSuccessEnvelopeSchema(TaskReceiptSchema).parse(await receiptRes.json());
    expect(receiptBody.data).toEqual(firstBody.data.receipt);
  });

  it('rejects same clientRequestId with different content and rejects cross-user / unauthorized access', async () => {
    const alice = await createUserAndLogin('alice', CREATOR_ROLE_ID);
    const bob = await createUserAndLogin('bob', CREATOR_ROLE_ID);
    const viewer = await createUserAndLogin('viewer', VIEWER_ROLE_ID);
    const { modelId } = await seedAuthorizedModel(CREATOR_ROLE_ID);
    const convId = await createConversation(alice.accessToken);
    const clientRequestId = randomUUID();

    // Unauthenticated
    const unauth = await fetch(`${baseUrl}/api/v1/conversations/${convId}/tasks`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientRequestId, content: 'hi', modelId }),
    });
    expect(unauth.status).toBe(401);

    // Missing chat.use
    const noPerm = await fetch(`${baseUrl}/api/v1/conversations/${convId}/tasks`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${viewer.accessToken}`,
      },
      body: JSON.stringify({ clientRequestId, content: 'hi', modelId }),
    });
    expect(noPerm.status).toBe(403);

    // Alice submits
    const ok = await fetch(`${baseUrl}/api/v1/conversations/${convId}/tasks`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${alice.accessToken}`,
      },
      body: JSON.stringify({ clientRequestId, content: 'original', modelId }),
    });
    expect(ok.status).toBe(201);

    // Same request id, different content -> 409 CONFLICT
    const mismatch = await fetch(`${baseUrl}/api/v1/conversations/${convId}/tasks`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${alice.accessToken}`,
      },
      body: JSON.stringify({ clientRequestId, content: 'original ', modelId }),
    });
    expect(mismatch.status).toBe(409);
    const mismatchBody = (await mismatch.json()) as { errorCode: string };
    expect(mismatchBody.errorCode).toBe('CONFLICT');

    // Cross-user submit & receipt query -> 404 + audit log persisted
    const crossSubmit = await fetch(`${baseUrl}/api/v1/conversations/${convId}/tasks`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${bob.accessToken}`,
      },
      body: JSON.stringify({ clientRequestId: randomUUID(), content: 'snooping', modelId }),
    });
    expect(crossSubmit.status).toBe(404);

    const crossReceipt = await fetch(
      `${baseUrl}/api/v1/conversations/${convId}/receipts/${clientRequestId}`,
      { headers: { Authorization: `Bearer ${bob.accessToken}` } },
    );
    expect(crossReceipt.status).toBe(404);

    const auditRows = await adminPool.query<{ action: string; outcome: string }>(
      `SELECT action, outcome
       FROM abi_operation_audit_log
       WHERE actor_user_id = $1 AND action = 'conversation.cross_user_access_denied'`,
      [bob.userId],
    );
    expect(auditRows.rows).toHaveLength(2);
    expect(auditRows.rows.every((r) => r.outcome === 'denied')).toBe(true);
  });

  it('deduplicates concurrent identical submissions and enforces TASK_ALREADY_ACTIVE', async () => {
    const alice = await createUserAndLogin('alice', CREATOR_ROLE_ID);
    const { modelId } = await seedAuthorizedModel(CREATOR_ROLE_ID);
    const convId = await createConversation(alice.accessToken);
    const sameReqId = randomUUID();

    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        fetch(`${baseUrl}/api/v1/conversations/${convId}/tasks`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${alice.accessToken}`,
          },
          body: JSON.stringify({ clientRequestId: sameReqId, content: 'race me', modelId }),
        }).then(async (r) => ({
          status: r.status,
          body: apiSuccessEnvelopeSchema(SubmitTaskResponseSchema).parse(await r.json()).data,
        })),
      ),
    );

    const createdCount = results.filter((r) => r.status === 201).length;
    const replayedCount = results.filter((r) => r.status === 200 && r.body.replayed).length;
    expect(createdCount).toBe(1);
    expect(replayedCount).toBe(4);
    const taskIds = new Set(results.map((r) => r.body.receipt.taskId));
    expect(taskIds.size).toBe(1);
    expect(dispatchedTaskIds).toHaveLength(1);

    const bucketRows = await adminPool.query<{ count: number }>(
      'SELECT count FROM abi_agent_rate_bucket WHERE subject_key = $1',
      [alice.userId],
    );
    expect(bucketRows.rows[0]?.count).toBe(1);

    // Different clientRequestId on the same conversation -> 409 TASK_ALREADY_ACTIVE
    const activeConflict = await fetch(`${baseUrl}/api/v1/conversations/${convId}/tasks`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${alice.accessToken}`,
      },
      body: JSON.stringify({ clientRequestId: randomUUID(), content: 'second turn', modelId }),
    });
    expect(activeConflict.status).toBe(409);
    const conflictBody = (await activeConflict.json()) as { errorCode: string };
    expect(conflictBody.errorCode).toBe('TASK_ALREADY_ACTIVE');

    // Rate bucket still 1!
    const bucketAfterConflict = await adminPool.query<{ count: number }>(
      'SELECT count FROM abi_agent_rate_bucket WHERE subject_key = $1',
      [alice.userId],
    );
    expect(bucketAfterConflict.rows[0]?.count).toBe(1);
  });

  it('enforces per-user (2) and global (8) active task quotas under cross-conversation contention', async () => {
    const { modelId } = await seedAuthorizedModel(CREATOR_ROLE_ID);

    // Per-user limit = 2 across 4 simultaneous conversations
    const alice = await createUserAndLogin('alice', CREATOR_ROLE_ID);
    const aliceConvs = await Promise.all([
      createConversation(alice.accessToken, 'c1'),
      createConversation(alice.accessToken, 'c2'),
      createConversation(alice.accessToken, 'c3'),
      createConversation(alice.accessToken, 'c4'),
    ]);

    const aliceRace = await Promise.all(
      aliceConvs.map((cid) =>
        fetch(`${baseUrl}/api/v1/conversations/${cid}/tasks`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${alice.accessToken}`,
          },
          body: JSON.stringify({ clientRequestId: randomUUID(), content: 'go', modelId }),
        }),
      ),
    );
    expect(aliceRace.filter((r) => r.status === 201)).toHaveLength(2);
    const aliceLimited = aliceRace.filter((r) => r.status === 429);
    expect(aliceLimited).toHaveLength(2);
    for (const res of aliceLimited) {
      expect(Number(res.headers.get('retry-after'))).toBeGreaterThan(0);
    }

    // Global limit = 8 across 5 users (alice already holds 2; 4 more users * 2 each = 8 -> 2 rejected globally)
    const others = await Promise.all([
      createUserAndLogin('u2', CREATOR_ROLE_ID),
      createUserAndLogin('u3', CREATOR_ROLE_ID),
      createUserAndLogin('u4', CREATOR_ROLE_ID),
      createUserAndLogin('u5', CREATOR_ROLE_ID),
    ]);
    const otherTargets: Array<{ token: string; convId: string }> = [];
    for (const u of others) {
      otherTargets.push({ token: u.accessToken, convId: await createConversation(u.accessToken) });
      otherTargets.push({ token: u.accessToken, convId: await createConversation(u.accessToken) });
    }

    const globalRace = await Promise.all(
      otherTargets.map(({ token, convId }) =>
        fetch(`${baseUrl}/api/v1/conversations/${convId}/tasks`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ clientRequestId: randomUUID(), content: 'global', modelId }),
        }),
      ),
    );
    expect(globalRace.filter((r) => r.status === 201)).toHaveLength(6); // 2 + 6 = 8 total
    const globalLimited = globalRace.filter((r) => r.status === 429);
    expect(globalLimited).toHaveLength(2);
    for (const res of globalLimited) {
      expect(Number(res.headers.get('retry-after'))).toBeGreaterThan(0);
    }

    const activeCount = await adminPool.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM abi_agent_task WHERE status IN ('accepted', 'running', 'cancelling')`,
    );
    expect(activeCount.rows[0]?.cnt).toBe(8);
  });

  it('enforces 20 new tasks per user per natural minute with Retry-After and persists across conversation deletion', async () => {
    const alice = await createUserAndLogin('alice', CREATOR_ROLE_ID);
    const { modelId } = await seedAuthorizedModel(CREATOR_ROLE_ID);
    const convId = await createConversation(alice.accessToken);

    for (let i = 0; i < 20; i++) {
      const res = await fetch(`${baseUrl}/api/v1/conversations/${convId}/tasks`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${alice.accessToken}`,
        },
        body: JSON.stringify({ clientRequestId: randomUUID(), content: `msg ${i}`, modelId }),
      });
      expect(res.status).toBe(201);
      const body = apiSuccessEnvelopeSchema(SubmitTaskResponseSchema).parse(await res.json());
      // Complete via controlled executor so next turn can be admitted.
      const execId = randomUUID();
      const claimed = await taskAdmission.claimTask(body.data.receipt.taskId, execId);
      expect(claimed?.executionId).toBe(execId);
      const finished = await taskAdmission.transitionTask({
        taskId: body.data.receipt.taskId,
        executionId: execId,
        expectedStatus: 'running',
        nextStatus: 'succeeded',
        terminationCategory: 'normal',
        eventType: 'task.succeeded',
      });
      expect(finished?.status).toBe('succeeded');
    }

    // 21st request -> 429 with Retry-After
    const limited = await fetch(`${baseUrl}/api/v1/conversations/${convId}/tasks`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${alice.accessToken}`,
      },
      body: JSON.stringify({ clientRequestId: randomUUID(), content: 'over limit', modelId }),
    });
    expect(limited.status).toBe(429);
    // fixedNow is 12:00:15.000Z -> 45s remaining in natural minute
    expect(limited.headers.get('retry-after')).toBe('45');

    // Deleting the conversation MUST NOT reset the user's rate bucket.
    await adminPool.query('DELETE FROM abi_agent_conversation WHERE id = $1', [convId]);
    const newConvId = await createConversation(alice.accessToken, 'after delete');
    const stillLimited = await fetch(`${baseUrl}/api/v1/conversations/${newConvId}/tasks`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${alice.accessToken}`,
      },
      body: JSON.stringify({ clientRequestId: randomUUID(), content: 'still over', modelId }),
    });
    expect(stillLimited.status).toBe(429);
  });

  it('rolls back task, message, event, and rate bucket atomically on mid-transaction failure', async () => {
    const alice = await createUserAndLogin('alice', CREATOR_ROLE_ID);
    const { modelId } = await seedAuthorizedModel(CREATOR_ROLE_ID);
    const convId = await createConversation(alice.accessToken);

    await adminPool.query(`
      CREATE OR REPLACE FUNCTION fail_task_event_for_test()
      RETURNS trigger AS $$
      BEGIN
        RAISE EXCEPTION 'simulated event insert failure';
      END;
      $$ LANGUAGE plpgsql;
    `);
    await adminPool.query(`
      CREATE TRIGGER trg_fail_task_event
      BEFORE INSERT ON abi_agent_task_event
      FOR EACH ROW EXECUTE FUNCTION fail_task_event_for_test();
    `);

    const failedRes = await fetch(`${baseUrl}/api/v1/conversations/${convId}/tasks`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${alice.accessToken}`,
      },
      body: JSON.stringify({ clientRequestId: randomUUID(), content: 'should rollback', modelId }),
    });
    expect(failedRes.status).toBe(500);

    // Everything must be rolled back, and dispatcher must NOT have been called.
    expect((await adminPool.query('SELECT id FROM abi_agent_task')).rows).toHaveLength(0);
    expect((await adminPool.query('SELECT id FROM abi_agent_message')).rows).toHaveLength(0);
    expect((await adminPool.query('SELECT id FROM abi_agent_task_event')).rows).toHaveLength(0);
    expect((await adminPool.query('SELECT count FROM abi_agent_rate_bucket')).rows).toHaveLength(0);
    expect(dispatchedTaskIds).toHaveLength(0);
  });

  it('allows only one executor to claim a task and enforces guarded seven-state transitions', async () => {
    const alice = await createUserAndLogin('alice', CREATOR_ROLE_ID);
    const { modelId } = await seedAuthorizedModel(CREATOR_ROLE_ID);
    const convId = await createConversation(alice.accessToken);

    const res = await fetch(`${baseUrl}/api/v1/conversations/${convId}/tasks`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${alice.accessToken}`,
      },
      body: JSON.stringify({ clientRequestId: randomUUID(), content: 'claim me', modelId }),
    });
    expect(res.status).toBe(201);
    const taskId = apiSuccessEnvelopeSchema(SubmitTaskResponseSchema).parse(await res.json()).data
      .receipt.taskId;

    // 5 concurrent claim attempts -> exactly 1 winner
    const winners = (
      await Promise.all(
        Array.from({ length: 5 }, () => taskAdmission.claimTask(taskId, randomUUID())),
      )
    ).filter((c) => c !== null);
    expect(winners).toHaveLength(1);
    const winner = winners[0]!;

    // Wrong executionId cannot transition
    const wrongExec = await taskAdmission.transitionTask({
      taskId,
      executionId: randomUUID(),
      expectedStatus: 'running',
      nextStatus: 'succeeded',
    });
    expect(wrongExec).toBeNull();

    // Illegal transition running -> cancelled rejected
    await expect(
      taskAdmission.transitionTask({
        taskId,
        executionId: winner.executionId,
        expectedStatus: 'running',
        nextStatus: 'cancelled',
      }),
    ).rejects.toThrow();

    // Valid running -> cancelling -> cancelled
    const cancelling = await taskAdmission.transitionTask({
      taskId,
      executionId: winner.executionId,
      expectedStatus: 'running',
      nextStatus: 'cancelling',
      eventType: 'task.cancelling',
    });
    expect(cancelling?.status).toBe('cancelling');

    const cancelled = await taskAdmission.transitionTask({
      taskId,
      executionId: winner.executionId,
      expectedStatus: 'cancelling',
      nextStatus: 'cancelled',
      terminationCategory: 'user_cancel',
      reasonCode: 'USER_CANCELLED',
      eventType: 'task.cancelled',
    });
    expect(cancelled?.status).toBe('cancelled');
    expect(cancelled?.reasonCode).toBe('USER_CANCELLED');

    const events = await adminPool.query<{ seq: number; event_type: string }>(
      'SELECT seq, event_type FROM abi_agent_task_event WHERE task_id = $1 ORDER BY seq ASC',
      [taskId],
    );
    expect(events.rows).toEqual([
      { seq: 1, event_type: 'task.accepted' },
      { seq: 2, event_type: 'task.cancelling' },
      { seq: 3, event_type: 'task.cancelled' },
    ]);
  });
});
