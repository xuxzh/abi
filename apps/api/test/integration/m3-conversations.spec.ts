import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ConversationDetailSchema,
  ConversationListResponseSchema,
  CreateConversationResponseSchema,
  apiSuccessEnvelopeSchema,
} from '@abi/shared';
import { RequestMethod, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import cookieParser from 'cookie-parser';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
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

const ADMIN_ROLE_ID = 'a1b00000-0000-4000-8000-000000000001';
const CREATOR_ROLE_ID = 'a1b00000-0000-4000-8000-000000000002';
const VIEWER_ROLE_ID = 'a1b00000-0000-4000-8000-000000000003';

describe('M3-3 Private Conversations (real PG 18)', () => {
  let adminPool: pg.Pool;
  let storageDir: string;
  let app: INestApplication;
  let baseUrl: string;
  let passwords: PasswordService;

  const fixedNow = new Date('2026-12-31T12:00:00.000Z');
  const testClock: Clock = {
    now: () => fixedNow,
  };

  function makeConfig(): AppConfig {
    return {
      nodeEnv: 'test',
      port: 0,
      host: '127.0.0.1',
      platformDbUrl: DB_URL,
      platformDbPoolMax: 8,
      jwtSecret: 'm3-t3-integration-jwt-secret-32-chars!!',
      dataSourceSecretKey: Buffer.alloc(32, 7).toString('base64'),
      bootstrapAdminToken: 'bootstrap-secret-token-for-m3-t3-tests-64-chars-abcdef0123456789',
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
    await adminPool.query(
      'UPDATE abi_instance_meta SET bootstrapped_at = NULL, bootstrapped_by_user_id = NULL, bootstrap_token_hash = NULL WHERE id = 1',
    );
    await adminPool.query('DELETE FROM abi_agent_conversation');
    await adminPool.query('DELETE FROM abi_resource_grant');
    await adminPool.query('DELETE FROM abi_user_session');
    await adminPool.query('DELETE FROM abi_role_member');
    await adminPool.query('DELETE FROM abi_role WHERE is_builtin = false');
    await adminPool.query('DELETE FROM abi_operation_audit_log');
    await adminPool.query('DELETE FROM abi_access_log');
    await adminPool.query('DELETE FROM abi_user');
  }

  async function createCustomRole(code: string, permissions: string[]): Promise<string> {
    const res = await adminPool.query<{ id: string }>(
      `INSERT INTO abi_role (code, name, is_builtin)
       VALUES ($1, $2, false)
       RETURNING id`,
      [code, code],
    );
    const roleId = res.rows[0]!.id;
    for (const permission of permissions) {
      await adminPool.query(
        `INSERT INTO abi_role_permission (role_id, permission_code) VALUES ($1, $2)`,
        [roleId, permission],
      );
    }
    return roleId;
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

  beforeAll(async () => {
    storageDir = mkdtempSync(join(tmpdir(), 'abi-m3-t3-'));
    adminPool = new Pool({ connectionString: DB_URL, max: 6 });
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
    const addr = app.getHttpServer().address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;
    passwords = app.get(PasswordService);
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

  it('handles concurrent idempotent creation and retry after lost response', async () => {
    const alice = await createUserAndLogin({
      username: 'alice',
      roleIds: [CREATOR_ROLE_ID],
    });
    const creationId = randomUUID();

    const results = await Promise.all(
      Array.from({ length: 5 }, async () => {
        const res = await fetch(`${baseUrl}/api/v1/conversations`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${alice.accessToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ clientCreationId: creationId, title: 'Concurrent Chat' }),
        });
        expect([200, 201]).toContain(res.status);
        const json = await res.json();
        return apiSuccessEnvelopeSchema(CreateConversationResponseSchema).parse(json).data;
      }),
    );

    const ids = new Set(results.map((r) => r.conversation.id));
    expect(ids.size).toBe(1);
    expect(results.filter((r) => r.created).length).toBe(1);

    // Retry with same creationId returns same identity with created=false (200 OK).
    const retryRes = await fetch(`${baseUrl}/api/v1/conversations`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${alice.accessToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ clientCreationId: creationId, title: 'Different Retry Title' }),
    });
    expect(retryRes.status).toBe(200);
    const retryData = apiSuccessEnvelopeSchema(CreateConversationResponseSchema).parse(
      await retryRes.json(),
    ).data;
    expect(retryData.created).toBe(false);
    expect(retryData.conversation.id).toBe(results[0]!.conversation.id);
    expect(retryData.conversation.title).toBe('Concurrent Chat');

    const countRes = await adminPool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM abi_agent_conversation WHERE owner_user_id = $1`,
      [alice.userId],
    );
    expect(countRes.rows[0]?.count).toBe('1');
  });

  it('isolates identical clientCreationId across different users', async () => {
    const alice = await createUserAndLogin({ username: 'alice', roleIds: [CREATOR_ROLE_ID] });
    const bob = await createUserAndLogin({ username: 'bob', roleIds: [CREATOR_ROLE_ID] });
    const sharedCreationId = randomUUID();

    const aliceRes = await fetch(`${baseUrl}/api/v1/conversations`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${alice.accessToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ clientCreationId: sharedCreationId, title: 'Alice chat' }),
    });
    const bobRes = await fetch(`${baseUrl}/api/v1/conversations`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${bob.accessToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ clientCreationId: sharedCreationId, title: 'Bob chat' }),
    });

    expect(aliceRes.status).toBe(201);
    expect(bobRes.status).toBe(201);

    const aliceConv = apiSuccessEnvelopeSchema(CreateConversationResponseSchema).parse(
      await aliceRes.json(),
    ).data.conversation;
    const bobConv = apiSuccessEnvelopeSchema(CreateConversationResponseSchema).parse(
      await bobRes.json(),
    ).data.conversation;

    expect(aliceConv.id).not.toBe(bobConv.id);
  });

  it('requires chat.use and blocks admin, model manager, and auditor from reading or renaming another user conversation', async () => {
    const modelManagerRoleId = await createCustomRole('model_mgr', ['chat.use', 'model.manage']);
    const auditorRoleId = await createCustomRole('auditor_chat', ['chat.use', 'audit.read']);

    const alice = await createUserAndLogin({ username: 'alice', roleIds: [CREATOR_ROLE_ID] });
    const viewer = await createUserAndLogin({ username: 'viewer', roleIds: [VIEWER_ROLE_ID] });
    const admin = await createUserAndLogin({ username: 'admin', roleIds: [ADMIN_ROLE_ID] });
    const modelMgr = await createUserAndLogin({
      username: 'modelmgr',
      roleIds: [modelManagerRoleId],
    });
    const auditor = await createUserAndLogin({
      username: 'auditor',
      roleIds: [auditorRoleId],
    });

    // Viewer lacks chat.use -> 403 on all endpoints.
    const viewerList = await fetch(`${baseUrl}/api/v1/conversations`, {
      headers: { authorization: `Bearer ${viewer.accessToken}` },
    });
    expect(viewerList.status).toBe(403);

    const createRes = await fetch(`${baseUrl}/api/v1/conversations`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${alice.accessToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ clientCreationId: randomUUID(), title: 'Alice Private Note' }),
    });
    expect(createRes.status).toBe(201);
    const aliceConvId = apiSuccessEnvelopeSchema(CreateConversationResponseSchema).parse(
      await createRes.json(),
    ).data.conversation.id;

    // Admin, model manager, and auditor cannot list, read, or rename Alice's conversation.
    for (const intruder of [admin, modelMgr, auditor]) {
      const listRes = await fetch(`${baseUrl}/api/v1/conversations`, {
        headers: { authorization: `Bearer ${intruder.accessToken}` },
      });
      expect(listRes.status).toBe(200);
      const list = apiSuccessEnvelopeSchema(ConversationListResponseSchema).parse(
        await listRes.json(),
      ).data;
      expect(list.items.some((i) => i.id === aliceConvId)).toBe(false);

      const getRes = await fetch(`${baseUrl}/api/v1/conversations/${aliceConvId}`, {
        headers: { authorization: `Bearer ${intruder.accessToken}` },
      });
      expect(getRes.status).toBe(404);

      const renameRes = await fetch(`${baseUrl}/api/v1/conversations/${aliceConvId}`, {
        method: 'PATCH',
        headers: {
          authorization: `Bearer ${intruder.accessToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ title: 'Intruder overwrite' }),
      });
      expect(renameRes.status).toBe(404);
    }

    // Verify denied audit rows exist and never leak the private title.
    const auditRes = await adminPool.query<{ action: string; detail: unknown }>(
      `SELECT action, detail FROM abi_operation_audit_log
       WHERE action = 'conversation.cross_user_access_denied'`,
    );
    expect(auditRes.rows.length).toBeGreaterThanOrEqual(6);
    expect(JSON.stringify(auditRes.rows)).not.toContain('Alice Private Note');

    // Owner can read and rename successfully.
    const renameOk = await fetch(`${baseUrl}/api/v1/conversations/${aliceConvId}`, {
      method: 'PATCH',
      headers: {
        authorization: `Bearer ${alice.accessToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ title: 'Renamed by Alice' }),
    });
    expect(renameOk.status).toBe(200);
    const updated = apiSuccessEnvelopeSchema(ConversationDetailSchema).parse(
      await renameOk.json(),
    ).data;
    expect(updated.title).toBe('Renamed by Alice');
  });
});
