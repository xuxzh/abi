import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ConversationDetailSchema,
  ConversationListResponseSchema,
  CreateConversationResponseSchema,
  DataRetentionPurgeResponseSchema,
  DeleteConversationResponseSchema,
  SubmitTaskResponseSchema,
  SystemSettingsResponseSchema,
  TaskReceiptSchema,
  apiSuccessEnvelopeSchema,
} from '@abi/shared';
import { RequestMethod, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import cookieParser from 'cookie-parser';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DataRetentionService } from '../../src/agent/data-retention.service.js';
import { AppModule } from '../../src/app.module.js';
import { CLOCK, type Clock } from '../../src/core/clock/clock.js';
import { APP_CONFIG, type AppConfig } from '../../src/core/config/app-config.js';
import { applyMigrations } from '../../src/core/database/migration-runner.js';
import { PlatformDatabaseService } from '../../src/core/database/platform-database.service.js';
import { requestContextMiddleware } from '../../src/core/http/request-context.middleware.js';
import { PasswordService } from '../../src/identity/password.service.js';
import { AuditWriteService } from '../../src/system/audit/audit-write.service.js';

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
const VIEWER_ROLE_ID = 'a1b00000-0000-4000-8000-000000000003';
const DAY_MS = 86_400_000;

describe('M3-17 Conversation archive, delete cascade & tiered retention (real PG 18)', () => {
  let adminPool: pg.Pool;
  let storageDir: string;
  let app: INestApplication;
  let baseUrl: string;
  let passwords: PasswordService;
  let retentionService: DataRetentionService;
  let dbService: PlatformDatabaseService;
  let auditService: AuditWriteService;

  let currentNow = new Date('2026-12-31T12:00:00.000Z');
  const testClock: Clock = {
    now: () => new Date(currentNow.getTime()),
  };

  function makeConfig(nodeEnv: AppConfig['nodeEnv'] = 'test'): AppConfig {
    return {
      nodeEnv,
      port: 0,
      host: '127.0.0.1',
      platformDbUrl: DB_URL,
      platformDbPoolMax: 10,
      jwtSecret: 'm3-t17-integration-jwt-secret-32-chars!!',
      dataSourceSecretKey: Buffer.alloc(32, 17).toString('base64'),
      bootstrapAdminToken: 'bootstrap-secret-token-for-m3-t17-tests-64-chars-abcdef0123456789',
      accessTokenTtlSeconds: 900,
      authRateLimitEnabled: false,
      authRateLimitWindowSeconds: 300,
      authRateLimitMaxAttempts: 50,
      storagePath: storageDir,
      sandboxStatus: 'placeholder',
      modelConfigured: false,
    };
  }

  async function resetState(): Promise<void> {
    currentNow = new Date('2026-12-31T12:00:00.000Z');
    await adminPool.query(
      'UPDATE abi_instance_meta SET bootstrapped_at = NULL, bootstrapped_by_user_id = NULL, bootstrap_token_hash = NULL WHERE id = 1',
    );
    await adminPool.query('DELETE FROM abi_model_usage');
    await adminPool.query('DELETE FROM abi_agent_rate_bucket');
    await adminPool.query('DELETE FROM abi_agent_request_seal');
    await adminPool.query('DELETE FROM abi_agent_task_event');
    await adminPool.query('DELETE FROM abi_agent_message');
    await adminPool.query('DELETE FROM abi_agent_task');
    await adminPool.query('DELETE FROM abi_agent_conversation');
    await adminPool.query('DELETE FROM abi_resource_grant');
    await adminPool.query('DELETE FROM abi_model');
    await adminPool.query('DELETE FROM abi_model_provider');
    await adminPool.query('DELETE FROM abi_user_session');
    await adminPool.query('DELETE FROM abi_role_member');
    await adminPool.query('DELETE FROM abi_role WHERE is_builtin = false');
    await adminPool.query('DELETE FROM abi_operation_audit_log');
    await adminPool.query('DELETE FROM abi_access_log');
    await adminPool.query('DELETE FROM abi_user');
    await adminPool.query(
      `INSERT INTO abi_system_setting (key, value, version, updated_by, updated_at)
       VALUES
         ('conversation.retentionDays', '180'::jsonb, 1, NULL, now()),
         ('taskEvent.retentionDays', '30'::jsonb, 1, NULL, now()),
         ('modelUsage.retentionDays', '365'::jsonb, 1, NULL, now())
       ON CONFLICT (key) DO UPDATE SET
         value = EXCLUDED.value,
         version = 1,
         updated_by = NULL,
         updated_at = now()`,
    );
  }

  async function createUserAndLogin(params: {
    username: string;
    roleIds: string[];
  }): Promise<{ userId: string; accessToken: string }> {
    const password = 'Password123!';
    const hash = await passwords.hashPassword(password);
    const res = await adminPool.query<{ id: string }>(
      `INSERT INTO abi_user (username, display_name, password_hash, status)
       VALUES ($1, $2, $3, 'active')
       RETURNING id`,
      [params.username, params.username, hash],
    );
    const userId = res.rows[0]!.id;
    for (const roleId of params.roleIds) {
      await adminPool.query(
        `INSERT INTO abi_role_member (user_id, role_id) VALUES ($1, $2)`,
        [userId, roleId],
      );
    }

    const loginRes = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: params.username, password }),
    });
    expect(loginRes.status).toBe(200);
    const loginBody = (await loginRes.json()) as { data: { accessToken: string } };
    return { userId, accessToken: loginBody.data.accessToken };
  }

  async function seedAuthorizedModel(roleIds: string[]): Promise<{
    providerId: string;
    modelId: string;
  }> {
    const providerRes = await adminPool.query<{ id: string }>(
      `INSERT INTO abi_model_provider (name, protocol, base_url, auth_mode, status, config_version)
       VALUES ('Test Provider', 'openai_chat_completions', 'https://api.example.com/v1', 'none', 'active', 1)
       RETURNING id`,
    );
    const providerId = providerRes.rows[0]!.id;

    const modelRes = await adminPool.query<{ id: string }>(
      `INSERT INTO abi_model (
         provider_id, upstream_model_id, display_name,
         context_window_tokens, max_output_tokens, currency,
         text_ready, streaming_ready, status, config_version, probed_config_version
       )
       VALUES ($1, 'gpt-test', 'GPT Test', 8192, 1024, 'USD', true, true, 'active', 1, 1)
       RETURNING id`,
      [providerId],
    );
    const modelId = modelRes.rows[0]!.id;

    for (const roleId of roleIds) {
      await adminPool.query(
        `INSERT INTO abi_resource_grant (resource_kind, resource_id, subject_type, subject_id, action)
         VALUES ('model', $1, 'role', $2, 'use')`,
        [modelId, roleId],
      );
    }

    return { providerId, modelId };
  }

  async function createConversation(
    token: string,
    title: string,
  ): Promise<{ id: string; lastActivityAt: string }> {
    const res = await fetch(`${baseUrl}/api/v1/conversations`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ clientCreationId: randomUUID(), title }),
    });
    expect(res.status).toBe(201);
    const data = apiSuccessEnvelopeSchema(CreateConversationResponseSchema).parse(
      await res.json(),
    ).data;
    return { id: data.conversation.id, lastActivityAt: data.conversation.lastActivityAt };
  }

  async function submitTask(token: string, conversationId: string, modelId: string, content: string) {
    return fetch(`${baseUrl}/api/v1/conversations/${conversationId}/tasks`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        clientRequestId: randomUUID(),
        content,
        modelId,
      }),
    });
  }

  beforeAll(async () => {
    storageDir = mkdtempSync(join(tmpdir(), 'abi-m3-t17-'));
    adminPool = new Pool({ connectionString: DB_URL, max: 6 });
    await applyMigrations(adminPool, MIGRATIONS_DIR);

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(APP_CONFIG)
      .useValue(makeConfig('test'))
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
    const addr = app.getHttpServer().address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;
    passwords = app.get(PasswordService);
    retentionService = app.get(DataRetentionService);
    dbService = app.get(PlatformDatabaseService);
    auditService = app.get(AuditWriteService);
  });

  beforeEach(async () => {
    await resetState();
  });

  afterAll(async () => {
    await app?.close();
    await adminPool?.end();
    if (storageDir) {
      rmSync(storageDir, { recursive: true, force: true });
    }
  });

  it('supports archive (readable, blocks send) and restore (resumes send) without bumping lastActivityAt', async () => {
    const alice = await createUserAndLogin({ username: 'alice', roleIds: [CREATOR_ROLE_ID] });
    const { modelId } = await seedAuthorizedModel([CREATOR_ROLE_ID]);
    const conv = await createConversation(alice.accessToken, 'Quarterly Review');

    const beforeArchive = new Date(conv.lastActivityAt).toISOString();

    // Archive succeeds and is idempotent.
    const archiveRes = await fetch(`${baseUrl}/api/v1/conversations/${conv.id}/archive`, {
      method: 'POST',
      headers: { authorization: `Bearer ${alice.accessToken}` },
    });
    expect(archiveRes.status).toBe(200);
    const archived = apiSuccessEnvelopeSchema(ConversationDetailSchema).parse(
      await archiveRes.json(),
    ).data;
    expect(archived.status).toBe('archived');
    expect(new Date(archived.lastActivityAt).toISOString()).toBe(beforeArchive);

    const archiveAgain = await fetch(`${baseUrl}/api/v1/conversations/${conv.id}/archive`, {
      method: 'POST',
      headers: { authorization: `Bearer ${alice.accessToken}` },
    });
    expect(archiveAgain.status).toBe(200);

    // Filter by status returns archived conversation.
    const listArchivedRes = await fetch(`${baseUrl}/api/v1/conversations?status=archived`, {
      headers: { authorization: `Bearer ${alice.accessToken}` },
    });
    expect(listArchivedRes.status).toBe(200);
    const listArchived = apiSuccessEnvelopeSchema(ConversationListResponseSchema).parse(
      await listArchivedRes.json(),
    ).data;
    expect(listArchived.items.map((i) => i.id)).toEqual([conv.id]);

    // Archived conversation is readable, but rejects new task submissions.
    const readRes = await fetch(`${baseUrl}/api/v1/conversations/${conv.id}`, {
      headers: { authorization: `Bearer ${alice.accessToken}` },
    });
    expect(readRes.status).toBe(200);

    const blockedSend = await submitTask(alice.accessToken, conv.id, modelId, 'Hello archived');
    expect(blockedSend.status).toBe(409);

    // Restore re-enables task submission.
    const restoreRes = await fetch(`${baseUrl}/api/v1/conversations/${conv.id}/restore`, {
      method: 'POST',
      headers: { authorization: `Bearer ${alice.accessToken}` },
    });
    expect(restoreRes.status).toBe(200);
    const restored = apiSuccessEnvelopeSchema(ConversationDetailSchema).parse(
      await restoreRes.json(),
    ).data;
    expect(restored.status).toBe('active');
    expect(new Date(restored.lastActivityAt).toISOString()).toBe(beforeArchive);

    const resumedSend = await submitTask(alice.accessToken, conv.id, modelId, 'Hello restored');
    expect(resumedSend.status).toBe(201);
  });

  it('enforces chat.use and ownership for archive, restore, and delete', async () => {
    const alice = await createUserAndLogin({ username: 'alice', roleIds: [CREATOR_ROLE_ID] });
    const admin = await createUserAndLogin({ username: 'admin', roleIds: [ADMIN_ROLE_ID] });
    const viewer = await createUserAndLogin({ username: 'viewer', roleIds: [VIEWER_ROLE_ID] });
    const conv = await createConversation(alice.accessToken, 'Confidential Roadmap');

    // Viewer lacks chat.use -> 403.
    const viewerArchive = await fetch(`${baseUrl}/api/v1/conversations/${conv.id}/archive`, {
      method: 'POST',
      headers: { authorization: `Bearer ${viewer.accessToken}` },
    });
    expect(viewerArchive.status).toBe(403);

    // Admin (not owner) gets 404 on archive, restore, and delete.
    for (const [method, path] of [
      ['POST', `/api/v1/conversations/${conv.id}/archive`],
      ['POST', `/api/v1/conversations/${conv.id}/restore`],
      ['DELETE', `/api/v1/conversations/${conv.id}`],
    ] as const) {
      const res = await fetch(`${baseUrl}${path}`, {
        method,
        headers: { authorization: `Bearer ${admin.accessToken}` },
      });
      expect(res.status).toBe(404);
    }

    const deniedAudits = await adminPool.query<{ detail: unknown }>(
      `SELECT detail FROM abi_operation_audit_log WHERE action = 'conversation.cross_user_access_denied'`,
    );
    expect(deniedAudits.rows).toHaveLength(3);
    expect(JSON.stringify(deniedAudits.rows)).not.toContain('Confidential Roadmap');
  });

  it('allows rename during active task while rejecting archive and delete, and serializes concurrent submit vs archive/delete', async () => {
    const alice = await createUserAndLogin({ username: 'alice', roleIds: [CREATOR_ROLE_ID] });
    const { modelId } = await seedAuthorizedModel([CREATOR_ROLE_ID]);
    const conv = await createConversation(alice.accessToken, 'Active Thread');

    const submitRes = await submitTask(alice.accessToken, conv.id, modelId, 'Run task');
    expect(submitRes.status).toBe(201);
    const taskId = apiSuccessEnvelopeSchema(SubmitTaskResponseSchema).parse(
      await submitRes.json(),
    ).data.receipt.taskId;

    // Rename allowed during active task.
    const renameRes = await fetch(`${baseUrl}/api/v1/conversations/${conv.id}`, {
      method: 'PATCH',
      headers: {
        authorization: `Bearer ${alice.accessToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ title: 'Renamed While Active' }),
    });
    expect(renameRes.status).toBe(200);

    // Archive and delete rejected during active task.
    const archiveRes = await fetch(`${baseUrl}/api/v1/conversations/${conv.id}/archive`, {
      method: 'POST',
      headers: { authorization: `Bearer ${alice.accessToken}` },
    });
    expect(archiveRes.status).toBe(409);

    const deleteRes = await fetch(`${baseUrl}/api/v1/conversations/${conv.id}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${alice.accessToken}` },
    });
    expect(deleteRes.status).toBe(409);

    // Concurrency: finish task, then race submit vs archive on a new conversation.
    await adminPool.query(
      `UPDATE abi_agent_task SET status = 'succeeded', finished_at = now() WHERE id = $1`,
      [taskId],
    );

    const raceConv = await createConversation(alice.accessToken, 'Race Archive');
    const [raceSubmit, raceArchive] = await Promise.all([
      submitTask(alice.accessToken, raceConv.id, modelId, 'Racing task'),
      fetch(`${baseUrl}/api/v1/conversations/${raceConv.id}/archive`, {
        method: 'POST',
        headers: { authorization: `Bearer ${alice.accessToken}` },
      }),
    ]);
    // Invariant: NEVER both archived and having an active task.
    const statusRow = await adminPool.query<{ status: string }>(
      `SELECT status FROM abi_agent_conversation WHERE id = $1`,
      [raceConv.id],
    );
    const activeCountRow = await adminPool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM abi_agent_task WHERE conversation_id = $1 AND status IN ('accepted', 'running', 'cancelling')`,
      [raceConv.id],
    );
    expect([201, 409]).toContain(raceSubmit.status);
    expect([200, 409]).toContain(raceArchive.status);
    expect(statusRow.rows[0]?.status === 'archived' && Number(activeCountRow.rows[0]?.cnt) > 0).toBe(
      false,
    );

    // Concurrency: race submit vs delete on another conversation.
    const raceDelConv = await createConversation(alice.accessToken, 'Race Delete');
    const [delSubmit, delReq] = await Promise.all([
      submitTask(alice.accessToken, raceDelConv.id, modelId, 'Racing delete'),
      fetch(`${baseUrl}/api/v1/conversations/${raceDelConv.id}`, {
        method: 'DELETE',
        headers: { authorization: `Bearer ${alice.accessToken}` },
      }),
    ]);
    expect([201, 404]).toContain(delSubmit.status);
    expect([200, 409]).toContain(delReq.status);
    const delConvExists = await adminPool.query(
      `SELECT 1 FROM abi_agent_conversation WHERE id = $1`,
      [raceDelConv.id],
    );
    const delTaskCnt = await adminPool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM abi_agent_task WHERE conversation_id = $1`,
      [raceDelConv.id],
    );
    if (delConvExists.rowCount === 0) {
      expect(Number(delTaskCnt.rows[0]?.cnt)).toBe(0);
    }
  });

  it('cascades delete to tasks, messages, events, and seals while keeping usage, audit, and rate buckets', async () => {
    const alice = await createUserAndLogin({ username: 'alice', roleIds: [CREATOR_ROLE_ID] });
    const { providerId, modelId } = await seedAuthorizedModel([CREATOR_ROLE_ID]);
    const conv = await createConversation(alice.accessToken, 'Top Secret Budget');

    const submitRes = await submitTask(alice.accessToken, conv.id, modelId, 'Secret prompt body');
    expect(submitRes.status).toBe(201);
    const taskId = apiSuccessEnvelopeSchema(SubmitTaskResponseSchema).parse(
      await submitRes.json(),
    ).data.receipt.taskId;

    // Mark task terminal and add seal + usage record.
    await adminPool.query(
      `UPDATE abi_agent_task SET status = 'succeeded', finished_at = now() WHERE id = $1`,
      [taskId],
    );
    await adminPool.query(
      `INSERT INTO abi_agent_request_seal (conversation_id, client_request_id, owner_user_id)
       VALUES ($1, $2, $3)`,
      [conv.id, randomUUID(), alice.userId],
    );
    const usageRes = await adminPool.query<{ id: string }>(
      `INSERT INTO abi_model_usage (
         purpose, model_id, provider_id, actor_user_id,
         provider_config_version, model_config_version,
         model_display_name, upstream_model_id, protocol,
         task_id, status, usage_available, input_tokens, output_tokens, currency,
         started_at, finished_at
       )
       VALUES (
         'chat', $1, $2, $3, 1, 1, 'GPT Test', 'gpt-test', 'openai_chat_completions',
         $4, 'succeeded', true, 120, 45, 'USD', now(), now()
       )
       RETURNING id`,
      [modelId, providerId, alice.userId, taskId],
    );
    const usageId = usageRes.rows[0]!.id;

    const bucketBefore = await adminPool.query<{ count: number }>(
      `SELECT count FROM abi_agent_rate_bucket WHERE subject_key = $1`,
      [alice.userId],
    );
    expect(bucketBefore.rows[0]?.count).toBe(1);

    // Delete conversation.
    const deleteRes = await fetch(`${baseUrl}/api/v1/conversations/${conv.id}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${alice.accessToken}` },
    });
    expect(deleteRes.status).toBe(200);
    const deleted = apiSuccessEnvelopeSchema(DeleteConversationResponseSchema).parse(
      await deleteRes.json(),
    ).data;
    expect(deleted).toEqual({
      deleted: true,
      conversationId: conv.id,
      deletedTasks: 1,
      deletedMessages: 1,
      deletedEvents: 1,
      deletedSeals: 1,
    });

    // Verify all conversation content tables are empty.
    for (const table of [
      'abi_agent_conversation',
      'abi_agent_task',
      'abi_agent_message',
      'abi_agent_task_event',
      'abi_agent_request_seal',
    ]) {
      const cnt = await adminPool.query<{ cnt: string }>(`SELECT COUNT(*)::text AS cnt FROM ${table}`);
      expect(cnt.rows[0]?.cnt).toBe('0');
    }

    // Usage retained independently and cannot reconstruct content.
    const usageAfter = await adminPool.query(`SELECT id FROM abi_model_usage WHERE id = $1`, [
      usageId,
    ]);
    expect(usageAfter.rowCount).toBe(1);

    // Rate limit bucket NOT refunded.
    const bucketAfter = await adminPool.query<{ count: number }>(
      `SELECT count FROM abi_agent_rate_bucket WHERE subject_key = $1`,
      [alice.userId],
    );
    expect(bucketAfter.rows[0]?.count).toBe(1);

    // Audit recorded without leaking title or prompt content.
    const auditAfter = await adminPool.query<{ detail: Record<string, unknown> }>(
      `SELECT detail FROM abi_operation_audit_log WHERE action = 'conversation.delete' AND resource_id = $1`,
      [conv.id],
    );
    expect(auditAfter.rowCount).toBe(1);
    const serialized = JSON.stringify(auditAfter.rows[0]?.detail);
    expect(serialized).not.toContain('Top Secret Budget');
    expect(serialized).not.toContain('Secret prompt body');
  });

  it('requires system.settings.write for retention settings with version conflict and audit', async () => {
    const alice = await createUserAndLogin({ username: 'alice', roleIds: [CREATOR_ROLE_ID] });
    const admin = await createUserAndLogin({ username: 'admin', roleIds: [ADMIN_ROLE_ID] });

    // Non-admin rejected with 403.
    const aliceUpdate = await fetch(`${baseUrl}/api/v1/system/settings`, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${alice.accessToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        items: [{ key: 'conversation.retentionDays', value: 90, version: 1 }],
      }),
    });
    expect(aliceUpdate.status).toBe(403);

    const alicePurge = await fetch(`${baseUrl}/api/v1/system/retention/purge`, {
      method: 'POST',
      headers: { authorization: `Bearer ${alice.accessToken}` },
    });
    expect(alicePurge.status).toBe(403);

    // Admin updates retention settings.
    const updateRes = await fetch(`${baseUrl}/api/v1/system/settings`, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${admin.accessToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        items: [
          { key: 'conversation.retentionDays', value: 60, version: 1 },
          { key: 'taskEvent.retentionDays', value: 14, version: 1 },
          { key: 'modelUsage.retentionDays', value: 90, version: 1 },
        ],
      }),
    });
    expect(updateRes.status).toBe(200);
    const settings = apiSuccessEnvelopeSchema(SystemSettingsResponseSchema).parse(
      await updateRes.json(),
    ).data;
    expect(settings.items.find((i) => i.key === 'conversation.retentionDays')?.value).toBe(60);
    expect(settings.items.find((i) => i.key === 'taskEvent.retentionDays')?.value).toBe(14);
    expect(settings.items.find((i) => i.key === 'modelUsage.retentionDays')?.value).toBe(90);

    // Stale version rejected with 409.
    const conflictRes = await fetch(`${baseUrl}/api/v1/system/settings`, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${admin.accessToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        items: [{ key: 'conversation.retentionDays', value: 45, version: 1 }],
      }),
    });
    expect(conflictRes.status).toBe(409);

    // Out-of-range value rejected with 400.
    const invalidRes = await fetch(`${baseUrl}/api/v1/system/settings`, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${admin.accessToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        items: [{ key: 'modelUsage.retentionDays', value: 3651, version: 1 }],
      }),
    });
    expect(invalidRes.status).toBe(400);
  });

  it('purges expired tiers with controlled clock, skips active tasks, preserves receipt after event expiry, and batches cleanly', async () => {
    const alice = await createUserAndLogin({ username: 'alice', roleIds: [CREATOR_ROLE_ID] });
    const admin = await createUserAndLogin({ username: 'admin', roleIds: [ADMIN_ROLE_ID] });
    const { providerId, modelId } = await seedAuthorizedModel([CREATOR_ROLE_ID]);

    const t0 = new Date('2026-01-01T00:00:00.000Z');
    currentNow = t0;

    // 1. Expired active conversation (no active task) -> will be deleted at +181d.
    const expiredActive = await createConversation(alice.accessToken, 'Old Active');
    // 2. Expired archived conversation (no active task) -> will be deleted at +181d.
    const expiredArchived = await createConversation(alice.accessToken, 'Old Archived');
    await fetch(`${baseUrl}/api/v1/conversations/${expiredArchived.id}/archive`, {
      method: 'POST',
      headers: { authorization: `Bearer ${alice.accessToken}` },
    });
    // Align created conversations' last_activity_at with the controlled clock (createOrGetConversation uses PG now()).
    await adminPool.query(
      `UPDATE abi_agent_conversation SET last_activity_at = $1 WHERE id IN ($2, $3)`,
      [t0.toISOString(), expiredActive.id, expiredArchived.id],
    );
    // 3. Expired conversation WITH active task -> MUST be skipped!
    const expiredWithActive = await createConversation(alice.accessToken, 'Old With Active Task');
    const activeSubmit = await submitTask(
      alice.accessToken,
      expiredWithActive.id,
      modelId,
      'Still running',
    );
    expect(activeSubmit.status).toBe(201);

    // 4. Recent conversation with a task whose events expire after 30 days.
    currentNow = new Date(t0.getTime() + 140 * DAY_MS);
    const recentConv = await createConversation(alice.accessToken, 'Recent Conv');
    const recentClientReqId = randomUUID();
    const recentTaskRes = await fetch(`${baseUrl}/api/v1/conversations/${recentConv.id}/tasks`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${alice.accessToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        clientRequestId: recentClientReqId,
        content: 'Keep receipt after event purge',
        modelId,
      }),
    });
    expect(recentTaskRes.status).toBe(201);
    const recentTaskId = apiSuccessEnvelopeSchema(SubmitTaskResponseSchema).parse(
      await recentTaskRes.json(),
    ).data.receipt.taskId;
    await adminPool.query(
      `UPDATE abi_agent_task SET status = 'succeeded', finished_at = $2 WHERE id = $1`,
      [recentTaskId, currentNow.toISOString()],
    );

    // Reading expiredActive later MUST NOT extend last_activity_at.
    currentNow = new Date(t0.getTime() + 181 * DAY_MS);
    await fetch(`${baseUrl}/api/v1/conversations/${expiredActive.id}`, {
      headers: { authorization: `Bearer ${alice.accessToken}` },
    });

    // Seed expired and fresh model usage rows.
    const oldUsageFinished = new Date(currentNow.getTime() - 400 * DAY_MS).toISOString();
    const oldInterruptedStarted = new Date(currentNow.getTime() - 380 * DAY_MS).toISOString();
    await adminPool.query(
      `INSERT INTO abi_model_usage (
         purpose, model_id, provider_id, actor_user_id,
         provider_config_version, model_config_version,
         model_display_name, upstream_model_id, protocol,
         status, usage_available, currency, started_at, finished_at
       )
       VALUES
         ('chat', $1, $2, $3, 1, 1, 'GPT Test', 'gpt-test', 'openai_chat_completions', 'succeeded', false, 'USD', $4, $4),
         ('chat', $1, $2, $3, 1, 1, 'GPT Test', 'gpt-test', 'openai_chat_completions', 'interrupted', false, 'USD', $5, NULL),
         ('chat', $1, $2, $3, 1, 1, 'GPT Test', 'gpt-test', 'openai_chat_completions', 'pending', false, 'USD', $4, NULL),
         ('chat', $1, $2, $3, 1, 1, 'GPT Test', 'gpt-test', 'openai_chat_completions', 'succeeded', false, 'USD', $6, $6)`,
      [modelId, providerId, alice.userId, oldUsageFinished, oldInterruptedStarted, currentNow.toISOString()],
    );

    // Run purge via HTTP admin endpoint with batchSize=1 directly on service first to verify batching.
    const purgeResult = await retentionService.purgeExpiredData({
      nowOverride: currentNow,
      batchSize: 1,
    });
    expect(DataRetentionPurgeResponseSchema.parse(purgeResult)).toMatchObject({
      conversationRetentionDays: 180,
      deletedConversations: 2,
      skippedActiveConversations: 1,
      taskEventRetentionDays: 30,
      deletedTaskEvents: 1, // recentTask event expired (41d > 30d); active task event skipped!
      modelUsageRetentionDays: 365,
      deletedModelUsage: 2, // succeeded old + interrupted old; pending & fresh kept!
    });
    expect(purgeResult.deletedRateBuckets).toBeGreaterThanOrEqual(1);

    // Receipt for recentTask is STILL queryable after its events were purged!
    const receiptRes = await fetch(
      `${baseUrl}/api/v1/conversations/${recentConv.id}/receipts/${recentClientReqId}`,
      { headers: { authorization: `Bearer ${alice.accessToken}` } },
    );
    expect(receiptRes.status).toBe(200);
    const receipt = apiSuccessEnvelopeSchema(TaskReceiptSchema).parse(
      await receiptRes.json(),
    ).data;
    expect(receipt.taskId).toBe(recentTaskId);
    expect(receipt.status).toBe('succeeded');

    // Admin purge endpoint records audit.
    const httpPurgeRes = await fetch(`${baseUrl}/api/v1/system/retention/purge`, {
      method: 'POST',
      headers: { authorization: `Bearer ${admin.accessToken}` },
    });
    expect(httpPurgeRes.status).toBe(200);
    const purgeAudit = await adminPool.query(
      `SELECT 1 FROM abi_operation_audit_log WHERE action = 'retention.purge'`,
    );
    expect(purgeAudit.rowCount).toBe(1);
  });

  it('rolls back deletions when a transactional batch fails and triggers startup purge on non-test boot', async () => {
    const alice = await createUserAndLogin({ username: 'alice', roleIds: [CREATOR_ROLE_ID] });
    const conv = await createConversation(alice.accessToken, 'Must Survive Rollback');
    await adminPool.query(
      `UPDATE abi_agent_conversation SET last_activity_at = $2 WHERE id = $1`,
      [conv.id, new Date(currentNow.getTime() - 200 * DAY_MS).toISOString()],
    );

    // Simulated failure inside a transactional delete batch rolls back cleanly.
    await expect(
      dbService.runInTransaction(async (manager) => {
        await manager.query(`DELETE FROM abi_agent_conversation WHERE id = $1`, [conv.id]);
        throw new Error('simulated mid-batch failure');
      }),
    ).rejects.toThrow('simulated mid-batch failure');

    const survived = await adminPool.query(
      `SELECT id FROM abi_agent_conversation WHERE id = $1`,
      [conv.id],
    );
    expect(survived.rowCount).toBe(1);

    // Startup check in non-test mode cleans up expired data automatically.
    const startupService = new DataRetentionService(
      dbService,
      testClock,
      makeConfig('production'),
      auditService,
    );
    startupService.onModuleInit();
    try {
      await expect
        .poll(async () => {
          const check = await adminPool.query(
            `SELECT id FROM abi_agent_conversation WHERE id = $1`,
            [conv.id],
          );
          return check.rowCount;
        })
        .toBe(0);
    } finally {
      startupService.onModuleDestroy();
    }
  });
});
