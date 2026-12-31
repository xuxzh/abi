import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SealRequestResponseSchema,
  SubmitTaskResponseSchema,
  TaskReceiptSchema,
  apiSuccessEnvelopeSchema,
} from '@abi/shared';
import { RequestMethod, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import cookieParser from 'cookie-parser';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { TASK_DISPATCHER, type TaskDispatcher } from '../../src/agent/task-admission.service.js';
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
const TEST_BARRIER_LOCK_KEY = 0x54455337; // 'TES7'

describe('M3-7 Receipt Loss Recovery & Atomic Request Seal (real PG 18)', () => {
  let adminPool: pg.Pool;
  let storageDir: string;
  let app: INestApplication;
  let baseUrl: string;
  let passwords: PasswordService;

  const fixedNow = new Date('2026-12-31T14:00:00.000Z');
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
      jwtSecret: 'm3-t7-integration-jwt-secret-32-chars!!',
      dataSourceSecretKey: Buffer.alloc(32, 7).toString('base64'),
      modelSecretKey: Buffer.alloc(32, 9).toString('base64'),
      bootstrapAdminToken: 'bootstrap-secret-token-for-m3-t7-tests-64-chars-abcdef0123456789',
      accessTokenTtlSeconds: 900,
      authRateLimitEnabled: false,
      authRateLimitWindowSeconds: 300,
      authRateLimitMaxAttempts: 50,
      storagePath: storageDir,
      sandboxStatus: 'placeholder',
      modelConfigured: true,
    };
  }

  async function createAppInstance(): Promise<{
    instance: INestApplication;
    url: string;
  }> {
    const dispatcher: TaskDispatcher = {
      dispatch: async () => undefined,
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

    const instance = moduleRef.createNestApplication();
    instance.use(cookieParser());
    instance.use(requestContextMiddleware);
    instance.setGlobalPrefix('api/v1', {
      exclude: [{ path: 'health', method: RequestMethod.GET }],
    });
    await instance.init();
    await instance.listen(0, '127.0.0.1');
    const addr = instance.getHttpServer().address() as { port: number };
    return { instance, url: `http://127.0.0.1:${addr.port}` };
  }

  async function resetState(): Promise<void> {
    await adminPool.query('DROP TRIGGER IF EXISTS trg_barrier_task ON abi_agent_task');
    await adminPool.query('DROP TRIGGER IF EXISTS trg_barrier_seal ON abi_agent_request_seal');
    await adminPool.query('DROP FUNCTION IF EXISTS wait_on_test_barrier()');
    await adminPool.query(
      'UPDATE abi_instance_meta SET bootstrapped_at = NULL, bootstrapped_by_user_id = NULL, bootstrap_token_hash = NULL WHERE id = 1',
    );
    await adminPool.query('DELETE FROM abi_agent_task_event');
    await adminPool.query('DELETE FROM abi_agent_message');
    await adminPool.query('DELETE FROM abi_agent_task');
    await adminPool.query('DELETE FROM abi_agent_request_seal');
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

  async function createConversation(accessToken: string, title = 'Seal Test'): Promise<string> {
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

  async function seedAuthorizedModel(roleId: string): Promise<{ modelId: string }> {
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

    return { modelId };
  }

  async function waitForBlockedLockCount(expectedMin: number, timeoutMs = 5000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const res = await adminPool.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt
         FROM pg_stat_activity
         WHERE datname = current_database()
           AND wait_event_type = 'Lock'
           AND state = 'active'`,
      );
      if (Number(res.rows[0]?.cnt ?? 0) >= expectedMin) {
        return;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`Timed out waiting for ${expectedMin} Lock-blocked session(s)`);
  }

  async function installBarrierFunction(): Promise<void> {
    await adminPool.query(`
      CREATE OR REPLACE FUNCTION wait_on_test_barrier() RETURNS trigger AS $$
      BEGIN
        PERFORM pg_advisory_xact_lock(${TEST_BARRIER_LOCK_KEY});
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;
    `);
  }

  beforeAll(async () => {
    storageDir = mkdtempSync(join(tmpdir(), 'abi-m3-t7-'));
    adminPool = new Pool({ connectionString: DB_URL });
    await applyMigrations(adminPool, MIGRATIONS_DIR);

    const created = await createAppInstance();
    app = created.instance;
    baseUrl = created.url;
    passwords = app.get(PasswordService);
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

  it('distinguishes not_found, accepted, and sealed receipt outcomes', async () => {
    const { accessToken } = await createUserAndLogin('alice', CREATOR_ROLE_ID);
    const { modelId } = await seedAuthorizedModel(CREATOR_ROLE_ID);
    const convId = await createConversation(accessToken);

    const unknownId = randomUUID();
    const notFoundRes = await fetch(`${baseUrl}/api/v1/conversations/${convId}/receipts/${unknownId}`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    expect(notFoundRes.status).toBe(404);
    const notFoundBody = (await notFoundRes.json()) as { messageKey?: string };
    expect(notFoundBody.messageKey).toBe('task.notFound');

    const acceptedId = randomUUID();
    const submitRes = await fetch(`${baseUrl}/api/v1/conversations/${convId}/tasks`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify({ clientRequestId: acceptedId, content: 'hello', modelId }),
    });
    expect(submitRes.status).toBe(201);

    const receiptRes = await fetch(`${baseUrl}/api/v1/conversations/${convId}/receipts/${acceptedId}`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    expect(receiptRes.status).toBe(200);
    const receiptBody = apiSuccessEnvelopeSchema(TaskReceiptSchema).parse(await receiptRes.json());
    expect(receiptBody.data.clientRequestId).toBe(acceptedId);

    const sealedId = randomUUID();
    const sealRes = await fetch(`${baseUrl}/api/v1/conversations/${convId}/requests/${sealedId}/seal`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    expect(sealRes.status).toBe(200);
    const sealBody = apiSuccessEnvelopeSchema(SealRequestResponseSchema).parse(await sealRes.json());
    expect(sealBody.data.status).toBe('sealed');

    const sealedReceiptRes = await fetch(`${baseUrl}/api/v1/conversations/${convId}/receipts/${sealedId}`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    expect(sealedReceiptRes.status).toBe(409);
    const sealedReceiptBody = (await sealedReceiptRes.json()) as { messageKey?: string };
    expect(sealedReceiptBody.messageKey).toBe('task.requestSealed');
  });

  it('lock race 1: admission commits first -> seal blocks on same conversation lock and returns original receipt', async () => {
    const { accessToken } = await createUserAndLogin('race1', CREATOR_ROLE_ID);
    const { modelId } = await seedAuthorizedModel(CREATOR_ROLE_ID);
    const convId = await createConversation(accessToken);
    const reqId = randomUUID();

    await installBarrierFunction();
    await adminPool.query(`
      CREATE TRIGGER trg_barrier_task
      BEFORE INSERT ON abi_agent_task
      FOR EACH ROW EXECUTE FUNCTION wait_on_test_barrier();
    `);

    const barrierClient = await adminPool.connect();
    try {
      await barrierClient.query('BEGIN');
      await barrierClient.query('SELECT pg_advisory_xact_lock($1)', [TEST_BARRIER_LOCK_KEY]);

      const submitPromise = fetch(`${baseUrl}/api/v1/conversations/${convId}/tasks`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify({ clientRequestId: reqId, content: 'admit first', modelId }),
      });

      // Wait until submitTask holds conversation FOR UPDATE lock and blocks on barrier trigger.
      await waitForBlockedLockCount(1);

      const sealPromise = fetch(`${baseUrl}/api/v1/conversations/${convId}/requests/${reqId}/seal`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${accessToken}` },
      });

      // Wait until sealRequest is ALSO blocked on the same conversation row lock.
      await waitForBlockedLockCount(2);

      // Release barrier: admission commits first!
      await barrierClient.query('COMMIT');

      const [submitRes, sealRes] = await Promise.all([submitPromise, sealPromise]);
      expect(submitRes.status).toBe(201);
      expect(sealRes.status).toBe(200);

      const submitBody = apiSuccessEnvelopeSchema(SubmitTaskResponseSchema).parse(
        await submitRes.json(),
      );
      const sealBody = apiSuccessEnvelopeSchema(SealRequestResponseSchema).parse(
        await sealRes.json(),
      );

      expect(sealBody.data.status).toBe('accepted');
      if (sealBody.data.status === 'accepted') {
        expect(sealBody.data.receipt.taskId).toBe(submitBody.data.receipt.taskId);
      }

      const sealCount = await adminPool.query<{ cnt: string }>(
        'SELECT COUNT(*)::text AS cnt FROM abi_agent_request_seal WHERE conversation_id = $1',
        [convId],
      );
      expect(Number(sealCount.rows[0]?.cnt)).toBe(0);
    } finally {
      await barrierClient.query('ROLLBACK').catch(() => undefined);
      barrierClient.release();
    }
  });

  it('lock race 2: seal commits first -> admission blocks on same conversation lock and is rejected without charging quota', async () => {
    const { accessToken } = await createUserAndLogin('race2', CREATOR_ROLE_ID);
    const { modelId } = await seedAuthorizedModel(CREATOR_ROLE_ID);
    const convId = await createConversation(accessToken);
    const reqId = randomUUID();

    await installBarrierFunction();
    await adminPool.query(`
      CREATE TRIGGER trg_barrier_seal
      BEFORE INSERT ON abi_agent_request_seal
      FOR EACH ROW EXECUTE FUNCTION wait_on_test_barrier();
    `);

    const barrierClient = await adminPool.connect();
    try {
      await barrierClient.query('BEGIN');
      await barrierClient.query('SELECT pg_advisory_xact_lock($1)', [TEST_BARRIER_LOCK_KEY]);

      const sealPromise = fetch(`${baseUrl}/api/v1/conversations/${convId}/requests/${reqId}/seal`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${accessToken}` },
      });

      // Wait until sealRequest holds conversation FOR UPDATE lock and blocks on barrier trigger.
      await waitForBlockedLockCount(1);

      const submitPromise = fetch(`${baseUrl}/api/v1/conversations/${convId}/tasks`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify({ clientRequestId: reqId, content: 'late arrival', modelId }),
      });

      // Wait until submitTask is ALSO blocked on the same conversation row lock.
      await waitForBlockedLockCount(2);

      // Release barrier: seal commits first!
      await barrierClient.query('COMMIT');

      const [sealRes, submitRes] = await Promise.all([sealPromise, submitPromise]);
      expect(sealRes.status).toBe(200);
      expect(submitRes.status).toBe(409);

      const sealBody = apiSuccessEnvelopeSchema(SealRequestResponseSchema).parse(
        await sealRes.json(),
      );
      expect(sealBody.data.status).toBe('sealed');

      const submitErr = (await submitRes.json()) as { errorCode?: string; messageKey?: string };
      expect(submitErr.errorCode).toBe('CONFLICT');
      expect(submitErr.messageKey).toBe('task.requestSealed');

      // No task, message, event, or rate-limit bucket charge.
      const taskCnt = await adminPool.query<{ cnt: string }>('SELECT COUNT(*)::text AS cnt FROM abi_agent_task');
      const msgCnt = await adminPool.query<{ cnt: string }>('SELECT COUNT(*)::text AS cnt FROM abi_agent_message');
      const evtCnt = await adminPool.query<{ cnt: string }>('SELECT COUNT(*)::text AS cnt FROM abi_agent_task_event');
      const bucketCnt = await adminPool.query<{ cnt: string }>('SELECT COUNT(*)::text AS cnt FROM abi_agent_rate_bucket');

      expect(Number(taskCnt.rows[0]?.cnt)).toBe(0);
      expect(Number(msgCnt.rows[0]?.cnt)).toBe(0);
      expect(Number(evtCnt.rows[0]?.cnt)).toBe(0);
      expect(Number(bucketCnt.rows[0]?.cnt)).toBe(0);
    } finally {
      await barrierClient.query('ROLLBACK').catch(() => undefined);
      barrierClient.release();
    }
  });

  it('supports idempotent seal retries (lost response) and rejects late submission after process restart', async () => {
    const { accessToken } = await createUserAndLogin('restart-user', CREATOR_ROLE_ID);
    const { modelId } = await seedAuthorizedModel(CREATOR_ROLE_ID);
    const convId = await createConversation(accessToken);
    const reqId = randomUUID();

    // First seal succeeds (simulate client losing response).
    const seal1 = await fetch(`${baseUrl}/api/v1/conversations/${convId}/requests/${reqId}/seal`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    expect(seal1.status).toBe(200);
    const body1 = apiSuccessEnvelopeSchema(SealRequestResponseSchema).parse(await seal1.json());
    expect(body1.data.status).toBe('sealed');

    // Retry seal with same clientRequestId is idempotent.
    const seal2 = await fetch(`${baseUrl}/api/v1/conversations/${convId}/requests/${reqId}/seal`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    expect(seal2.status).toBe(200);
    const body2 = apiSuccessEnvelopeSchema(SealRequestResponseSchema).parse(await seal2.json());
    expect(body2.data.status).toBe('sealed');
    if (body1.data.status === 'sealed' && body2.data.status === 'sealed') {
      expect(body2.data.sealedAt).toBe(body1.data.sealedAt);
    }

    // Simulate process restart with a brand new NestJS app instance / DB pool.
    const restarted = await createAppInstance();
    try {
      const lateSubmit = await fetch(`${restarted.url}/api/v1/conversations/${convId}/tasks`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify({ clientRequestId: reqId, content: 'after restart', modelId }),
      });
      expect(lateSubmit.status).toBe(409);
      const errBody = (await lateSubmit.json()) as { messageKey?: string };
      expect(errBody.messageKey).toBe('task.requestSealed');

      // Seal remains until conversation deletion, then cascades cleanly.
      await adminPool.query('DELETE FROM abi_agent_conversation WHERE id = $1', [convId]);
      const remaining = await adminPool.query<{ cnt: string }>(
        'SELECT COUNT(*)::text AS cnt FROM abi_agent_request_seal WHERE conversation_id = $1',
        [convId],
      );
      expect(Number(remaining.rows[0]?.cnt)).toBe(0);
    } finally {
      await restarted.instance.close();
    }
  });

  it('rejects cross-user seal attempts with 404 + audit and rejects users without chat.use with 403', async () => {
    const owner = await createUserAndLogin('owner', CREATOR_ROLE_ID);
    const attacker = await createUserAndLogin('attacker', CREATOR_ROLE_ID);
    const viewer = await createUserAndLogin('viewer', VIEWER_ROLE_ID);
    const convId = await createConversation(owner.accessToken);
    const reqId = randomUUID();

    // Viewer lacks chat.use -> 403
    const viewerRes = await fetch(
      `${baseUrl}/api/v1/conversations/${convId}/requests/${reqId}/seal`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${viewer.accessToken}` },
      },
    );
    expect(viewerRes.status).toBe(403);

    // Different user with chat.use -> 404 + audit log
    const crossRes = await fetch(
      `${baseUrl}/api/v1/conversations/${convId}/requests/${reqId}/seal`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${attacker.accessToken}` },
      },
    );
    expect(crossRes.status).toBe(404);

    // No seal created by attacker
    const sealCnt = await adminPool.query<{ cnt: string }>(
      'SELECT COUNT(*)::text AS cnt FROM abi_agent_request_seal WHERE conversation_id = $1',
      [convId],
    );
    expect(Number(sealCnt.rows[0]?.cnt)).toBe(0);

    const auditRows = await adminPool.query<{ action: string; outcome: string; detail: { attemptedAction?: string } }>(
      `SELECT action, outcome, detail
       FROM abi_operation_audit_log
       WHERE actor_user_id = $1 AND action = 'conversation.cross_user_access_denied'`,
      [attacker.userId],
    );
    expect(auditRows.rows.length).toBeGreaterThanOrEqual(1);
    expect(auditRows.rows[0]?.outcome).toBe('denied');
    expect(auditRows.rows[0]?.detail?.attemptedAction).toBe('request.seal');
  });
});
