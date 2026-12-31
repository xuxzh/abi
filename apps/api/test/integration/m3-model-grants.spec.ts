import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AvailableModelCatalogResponseSchema,
  DefaultModelSettingResponseSchema,
  ModelProviderSummarySchema,
  ModelSummarySchema,
  ResourceGrantItemSchema,
  ResourceGrantListResponseSchema,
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
import { MODEL_DNS_LOOKUP } from '../../src/models/model-outbound-guard.service.js';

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

describe('M3-4 Model Role Grants & Available Catalog (real PG 18)', () => {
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
      jwtSecret: 'm3-t4-integration-jwt-secret-32-chars!!',
      dataSourceSecretKey: Buffer.alloc(32, 7).toString('base64'),
      modelSecretKey: Buffer.alloc(32, 9).toString('base64'),
      bootstrapAdminToken: 'bootstrap-secret-token-for-m3-t4-tests-64-chars-abcdef0123456789',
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
    await adminPool.query(
      `UPDATE abi_system_setting SET value = 'null'::jsonb, version = 1, updated_by = NULL WHERE key = 'model.defaultModelId'`,
    );
    await adminPool.query('DELETE FROM abi_resource_grant');
    await adminPool.query('DELETE FROM abi_model');
    await adminPool.query('DELETE FROM abi_model_provider_secret');
    await adminPool.query('DELETE FROM abi_model_provider');
    await adminPool.query('DELETE FROM abi_agent_conversation');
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

  async function createUser(username: string, roleIds: string[]): Promise<string> {
    const passwordHash = await passwords.hashPassword('StrongPass!1234');
    const res = await adminPool.query<{ id: string }>(
      `INSERT INTO abi_user (username, display_name, password_hash, status)
       VALUES ($1, $1, $2, 'active')
       RETURNING id`,
      [username, passwordHash],
    );
    const userId = res.rows[0]!.id;
    for (const roleId of roleIds) {
      await adminPool.query(
        `INSERT INTO abi_role_member (role_id, user_id) VALUES ($1, $2)`,
        [roleId, userId],
      );
    }
    return userId;
  }

  async function loginAs(username: string): Promise<string> {
    const res = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password: 'StrongPass!1234' }),
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as { data: { accessToken: string } };
    return json.data.accessToken;
  }

  async function apiRequest(
    path: string,
    token: string,
    init?: RequestInit,
  ): Promise<Response> {
    return fetch(`${baseUrl}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
        ...init?.headers,
      },
    });
  }

  async function createProviderAndModel(
    adminToken: string,
    opts?: { name?: string; upstreamModelId?: string; verified?: boolean },
  ): Promise<{ providerId: string; modelId: string }> {
    const provRes = await apiRequest('/api/v1/model-providers', adminToken, {
      method: 'POST',
      body: JSON.stringify({
        name: opts?.name ?? 'Test OpenAI',
        protocol: 'openai_chat_completions',
        baseUrl: 'https://93.184.216.34/v1',
        authMode: 'api_key',
        apiKey: 'sk-super-secret-do-not-leak',
      }),
    });
    expect(provRes.status, JSON.stringify(provRes.status)).toBe(201);
    const provData = apiSuccessEnvelopeSchema(ModelProviderSummarySchema).parse(
      await provRes.json(),
    ).data;

    const modelRes = await apiRequest(`/api/v1/model-providers/${provData.id}/models`, adminToken, {
      method: 'POST',
      body: JSON.stringify({
        upstreamModelId: opts?.upstreamModelId ?? 'gpt-4o-mini',
        displayName: opts?.upstreamModelId ?? 'GPT-4o Mini',
        contextWindowTokens: 128000,
        maxOutputTokens: 4096,
        currency: 'USD',
        inputPricePerMillion: '0.15',
        outputPricePerMillion: '0.60',
      }),
    });
    expect(modelRes.status).toBe(201);
    const modelData = apiSuccessEnvelopeSchema(ModelSummarySchema).parse(
      await modelRes.json(),
    ).data;

    if (opts?.verified) {
      await adminPool.query(
        `UPDATE abi_model
         SET text_ready = true,
             streaming_ready = true,
             probed_at = now(),
             probed_config_version = config_version
         WHERE id = $1`,
        [modelData.id],
      );
    }

    return { providerId: provData.id, modelId: modelData.id };
  }

  beforeAll(async () => {
    storageDir = mkdtempSync(join(tmpdir(), 'abi-m3-t4-'));
    adminPool = new Pool({ connectionString: DB_URL, max: 4 });
    await applyMigrations(adminPool, MIGRATIONS_DIR);

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(APP_CONFIG)
      .useValue(makeConfig())
      .overrideProvider(CLOCK)
      .useValue(testClock)
      .overrideProvider(MODEL_DNS_LOOKUP)
      .useValue(async () => [{ address: '93.184.216.34', family: 4 }])
      .compile();

    app = moduleRef.createNestApplication();
    app.use(cookieParser());
    app.use(requestContextMiddleware);
    app.setGlobalPrefix('api/v1', {
      exclude: [{ path: 'health', method: RequestMethod.GET }],
    });
    await app.init();
    await app.listen(0, '127.0.0.1');
    const addr = app.getHttpServer().address();
    baseUrl = `http://127.0.0.1:${addr.port}`;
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

  it('enforces PG CHECK constraints for model grants (role-only, concrete UUID, use-only)', async () => {
    await createUser('admin', [ADMIN_ROLE_ID]);
    const adminToken = await loginAs('admin');
    const { modelId } = await createProviderAndModel(adminToken, { verified: true });
    const roleId = await createCustomRole('chat_role', ['chat.use']);
    const userId = await createUser('alice', [roleId]);

    // Reject user subject
    await expect(
      adminPool.query(
        `INSERT INTO abi_resource_grant (subject_type, subject_id, resource_kind, resource_id, action)
         VALUES ('user', $1, 'model', $2, 'use')`,
        [userId, modelId],
      ),
    ).rejects.toThrow();

    // Reject null wildcard
    await expect(
      adminPool.query(
        `INSERT INTO abi_resource_grant (subject_type, subject_id, resource_kind, resource_id, action)
         VALUES ('role', $1, 'model', NULL, 'use')`,
        [roleId],
      ),
    ).rejects.toThrow();

    // Reject '*' wildcard and non-UUID
    for (const badId of ['*', '   ', 'not-a-uuid']) {
      await expect(
        adminPool.query(
          `INSERT INTO abi_resource_grant (subject_type, subject_id, resource_kind, resource_id, action)
           VALUES ('role', $1, 'model', $2, 'use')`,
          [roleId, badId],
        ),
      ).rejects.toThrow();
    }

    // Reject non-use action
    await expect(
      adminPool.query(
        `INSERT INTO abi_resource_grant (subject_type, subject_id, resource_kind, resource_id, action)
         VALUES ('role', $1, 'model', $2, 'manage')`,
        [roleId, modelId],
      ),
    ).rejects.toThrow();

    // Accept valid model role grant
    const inserted = await adminPool.query<{ id: string }>(
      `INSERT INTO abi_resource_grant (subject_type, subject_id, resource_kind, resource_id, action)
       VALUES ('role', $1, 'model', $2, 'use')
       RETURNING id`,
      [roleId, modelId],
    );
    expect(inserted.rows[0]?.id).toBeTruthy();
  });

  it('requires BOTH model.manage and role.manage on model-page and generic grant endpoints', async () => {
    await createUser('admin', [ADMIN_ROLE_ID]);
    const roleManagerOnlyRole = await createCustomRole('role_mgr', ['role.manage']);
    const modelManagerOnlyRole = await createCustomRole('model_mgr', ['model.manage']);
    const dualRole = await createCustomRole('dual_mgr', ['model.manage', 'role.manage']);
    const targetRole = await createCustomRole('analysts', ['chat.use']);

    await createUser('role_mgr_u', [roleManagerOnlyRole]);
    await createUser('model_mgr_u', [modelManagerOnlyRole]);
    await createUser('dual_mgr_u', [dualRole]);

    const adminToken = await loginAs('admin');
    const roleMgrToken = await loginAs('role_mgr_u');
    const modelMgrToken = await loginAs('model_mgr_u');
    const dualMgrToken = await loginAs('dual_mgr_u');

    const { modelId } = await createProviderAndModel(adminToken, { verified: true });

    // role.manage only -> 403 on generic grant create
    const roleOnlyCreate = await apiRequest('/api/v1/resource-grants', roleMgrToken, {
      method: 'POST',
      body: JSON.stringify({
        subjectType: 'role',
        subjectId: targetRole,
        resourceKind: 'model',
        resourceId: modelId,
        action: 'use',
      }),
    });
    expect(roleOnlyCreate.status).toBe(403);

    // model.manage only -> 403 on model grant endpoint
    const modelOnlyCreate = await apiRequest(`/api/v1/models/${modelId}/grants`, modelMgrToken, {
      method: 'POST',
      body: JSON.stringify({ roleId: targetRole }),
    });
    expect(modelOnlyCreate.status).toBe(403);

    // Dual permission user can create via model grant endpoint
    const dualCreate = await apiRequest(`/api/v1/models/${modelId}/grants`, dualMgrToken, {
      method: 'POST',
      body: JSON.stringify({ roleId: targetRole }),
    });
    expect(dualCreate.status).toBe(201);
    const createdGrant = apiSuccessEnvelopeSchema(ResourceGrantItemSchema).parse(
      await dualCreate.json(),
    ).data;

    // role.manage only -> 403 on generic revoke of model grant
    const roleOnlyRevoke = await apiRequest(
      `/api/v1/resource-grants/${createdGrant.id}/revoke`,
      roleMgrToken,
      { method: 'POST', body: JSON.stringify({ reason: 'unauthorized' }) },
    );
    expect(roleOnlyRevoke.status).toBe(403);

    // Dual permission user can list & revoke
    const listRes = await apiRequest(`/api/v1/models/${modelId}/grants`, dualMgrToken);
    expect(listRes.status).toBe(200);
    const listed = apiSuccessEnvelopeSchema(ResourceGrantListResponseSchema).parse(
      await listRes.json(),
    ).data;
    expect(listed.items).toHaveLength(1);

    const dualRevoke = await apiRequest(
      `/api/v1/models/${modelId}/grants/${createdGrant.id}/revoke`,
      dualMgrToken,
      { method: 'POST', body: JSON.stringify({ reason: 'cleanup' }) },
    );
    expect(dualRevoke.status).toBe(200);
  });

  it('enforces multi-role union, chatReady gate, no admin bypass, and zero secret leakage in /models/available', async () => {
    await createUser('admin', [ADMIN_ROLE_ID]);
    const chatRole = await createCustomRole('chat_only', ['chat.use']);
    const modelGrantRole = await createCustomRole('model_grant_only', []);
    const noChatRole = await createCustomRole('no_chat', []);

    await createUser('multi_role_user', [chatRole, modelGrantRole]);
    await createUser('no_chat_user', [noChatRole, modelGrantRole]);

    const adminToken = await loginAs('admin');
    const multiToken = await loginAs('multi_role_user');
    const noChatToken = await loginAs('no_chat_user');

    const verified = await createProviderAndModel(adminToken, {
      name: 'Verified Provider',
      upstreamModelId: 'verified-model',
      verified: true,
    });
    const unverified = await createProviderAndModel(adminToken, {
      name: 'Unverified Provider',
      upstreamModelId: 'unverified-model',
      verified: false,
    });

    // Admin has no implicit model access
    const adminEmpty = await apiRequest('/api/v1/models/available', adminToken);
    expect(adminEmpty.status).toBe(200);
    expect(
      apiSuccessEnvelopeSchema(AvailableModelCatalogResponseSchema).parse(await adminEmpty.json())
        .data.items,
    ).toEqual([]);

    // Grant both models to modelGrantRole (which does NOT have chat.use)
    for (const mid of [verified.modelId, unverified.modelId]) {
      const grantRes = await apiRequest(`/api/v1/models/${mid}/grants`, adminToken, {
        method: 'POST',
        body: JSON.stringify({ roleId: modelGrantRole }),
      });
      expect(grantRes.status).toBe(201);
    }

    // User without chat.use is denied (403)
    const deniedRes = await apiRequest('/api/v1/models/available', noChatToken);
    expect(deniedRes.status).toBe(403);

    // Multi-role user sees ONLY verified model (union of chat.use from chatRole + grant from modelGrantRole)
    const availRes = await apiRequest('/api/v1/models/available', multiToken);
    expect(availRes.status).toBe(200);
    const rawText = await availRes.text();
    expect(rawText).not.toContain('sk-super-secret-do-not-leak');
    expect(rawText).not.toContain('api.example.com');
    expect(rawText).not.toContain('hasApiKey');

    const availData = apiSuccessEnvelopeSchema(AvailableModelCatalogResponseSchema).parse(
      JSON.parse(rawText),
    ).data;
    expect(availData.items.map((m) => m.id)).toEqual([verified.modelId]);

    // Disabling provider hides the model immediately
    await apiRequest(`/api/v1/model-providers/${verified.providerId}/disable`, adminToken, {
      method: 'POST',
    });
    const afterDisable = await apiRequest('/api/v1/models/available', multiToken);
    expect(
      apiSuccessEnvelopeSchema(AvailableModelCatalogResponseSchema).parse(await afterDisable.json())
        .data.items,
    ).toEqual([]);
  });

  it('requires model.manage for default model updates on both /models/default and /system/settings', async () => {
    await createUser('admin', [ADMIN_ROLE_ID]);
    const modelMgrRole = await createCustomRole('model_mgr_only', ['model.manage']);
    const settingsOnlyRole = await createCustomRole('settings_only', [
      'system.settings.read',
      'system.settings.write',
    ]);
    const chatRole = await createCustomRole('chat_users', ['chat.use']);

    await createUser('model_mgr', [modelMgrRole]);
    await createUser('settings_mgr', [settingsOnlyRole]);
    await createUser('chatter', [chatRole]);

    const adminToken = await loginAs('admin');
    const modelMgrToken = await loginAs('model_mgr');
    const settingsMgrToken = await loginAs('settings_mgr');
    const chatterToken = await loginAs('chatter');

    const { modelId } = await createProviderAndModel(adminToken, { verified: true });

    // Settings-only admin cannot change model.defaultModelId via generic settings endpoint
    const genericDenied = await apiRequest('/api/v1/system/settings', settingsMgrToken, {
      method: 'PUT',
      body: JSON.stringify({
        items: [{ key: 'model.defaultModelId', value: modelId, version: 1 }],
      }),
    });
    expect(genericDenied.status).toBe(403);

    // model.manage-only user can read & update via /models/default
    const getRes = await apiRequest('/api/v1/models/default', modelMgrToken);
    expect(getRes.status).toBe(200);
    const current = apiSuccessEnvelopeSchema(DefaultModelSettingResponseSchema).parse(
      await getRes.json(),
    ).data;
    expect(current.modelId).toBeNull();
    expect(current.version).toBe(1);

    const updateRes = await apiRequest('/api/v1/models/default', modelMgrToken, {
      method: 'PUT',
      body: JSON.stringify({ modelId, version: 1 }),
    });
    expect(updateRes.status).toBe(200);
    const updated = apiSuccessEnvelopeSchema(DefaultModelSettingResponseSchema).parse(
      await updateRes.json(),
    ).data;
    expect(updated.modelId).toBe(modelId);
    expect(updated.version).toBe(2);

    // Version conflict returns 409
    const conflictRes = await apiRequest('/api/v1/models/default', modelMgrToken, {
      method: 'PUT',
      body: JSON.stringify({ modelId: null, version: 1 }),
    });
    expect(conflictRes.status).toBe(409);

    // Default model ID is hidden from unauthorized user in /models/available
    const unauthAvail = await apiRequest('/api/v1/models/available', chatterToken);
    expect(
      apiSuccessEnvelopeSchema(AvailableModelCatalogResponseSchema).parse(await unauthAvail.json())
        .data.defaultModelId,
    ).toBeNull();

    // Grant model to chatRole -> now defaultModelId and isDefault: true appear
    await apiRequest(`/api/v1/models/${modelId}/grants`, adminToken, {
      method: 'POST',
      body: JSON.stringify({ roleId: chatRole }),
    });
    const authAvail = await apiRequest('/api/v1/models/available', chatterToken);
    const authData = apiSuccessEnvelopeSchema(AvailableModelCatalogResponseSchema).parse(
      await authAvail.json(),
    ).data;
    expect(authData.defaultModelId).toBe(modelId);
    expect(authData.items[0]?.isDefault).toBe(true);

    // Audit recorded
    const auditRows = await adminPool.query<{ action: string }>(
      `SELECT action FROM abi_operation_audit_log WHERE action = 'system.settings.update' AND resource_id = 'model.defaultModelId'`,
    );
    expect(auditRows.rows).toHaveLength(1);
  });

  it('cascade-revokes active model grants and writes Operation Audit on role delete, model archive, and provider archive', async () => {
    await createUser('admin', [ADMIN_ROLE_ID]);
    const adminToken = await loginAs('admin');

    const roleA = await createCustomRole('role_a', ['chat.use']);
    const roleB = await createCustomRole('role_b', ['chat.use']);

    const p1 = await createProviderAndModel(adminToken, {
      name: 'P1',
      upstreamModelId: 'm1',
      verified: true,
    });
    const p2 = await createProviderAndModel(adminToken, {
      name: 'P2',
      upstreamModelId: 'm2',
      verified: true,
    });

    // Grant m1 to roleA and roleB; grant m2 to roleB
    const g1a = apiSuccessEnvelopeSchema(ResourceGrantItemSchema).parse(
      await (
        await apiRequest(`/api/v1/models/${p1.modelId}/grants`, adminToken, {
          method: 'POST',
          body: JSON.stringify({ roleId: roleA }),
        })
      ).json(),
    ).data;
    const g1b = apiSuccessEnvelopeSchema(ResourceGrantItemSchema).parse(
      await (
        await apiRequest(`/api/v1/models/${p1.modelId}/grants`, adminToken, {
          method: 'POST',
          body: JSON.stringify({ roleId: roleB }),
        })
      ).json(),
    ).data;
    const g2b = apiSuccessEnvelopeSchema(ResourceGrantItemSchema).parse(
      await (
        await apiRequest(`/api/v1/models/${p2.modelId}/grants`, adminToken, {
          method: 'POST',
          body: JSON.stringify({ roleId: roleB }),
        })
      ).json(),
    ).data;

    // 1. Delete roleA -> revokes g1a with reason 'role_deleted'
    const delRoleRes = await apiRequest(`/api/v1/roles/${roleA}`, adminToken, {
      method: 'DELETE',
    });
    expect(delRoleRes.status).toBe(200);
    const g1aRow = await adminPool.query<{ revoked_at: Date | null; revoke_reason: string | null }>(
      `SELECT revoked_at, revoke_reason FROM abi_resource_grant WHERE id = $1`,
      [g1a.id],
    );
    expect(g1aRow.rows[0]?.revoked_at).not.toBeNull();
    expect(g1aRow.rows[0]?.revoke_reason).toBe('role_deleted');

    // 2. Archive model m1 -> revokes g1b with reason 'model_archived'
    const archModelRes = await apiRequest(`/api/v1/models/${p1.modelId}/archive`, adminToken, {
      method: 'POST',
    });
    expect(archModelRes.status).toBe(200);
    const g1bRow = await adminPool.query<{ revoked_at: Date | null; revoke_reason: string | null }>(
      `SELECT revoked_at, revoke_reason FROM abi_resource_grant WHERE id = $1`,
      [g1b.id],
    );
    expect(g1bRow.rows[0]?.revoked_at).not.toBeNull();
    expect(g1bRow.rows[0]?.revoke_reason).toBe('model_archived');

    // 3. Archive provider p2 -> revokes g2b with reason 'provider_archived'
    const archProvRes = await apiRequest(
      `/api/v1/model-providers/${p2.providerId}/archive`,
      adminToken,
      { method: 'POST' },
    );
    expect(archProvRes.status).toBe(200);
    const g2bRow = await adminPool.query<{ revoked_at: Date | null; revoke_reason: string | null }>(
      `SELECT revoked_at, revoke_reason FROM abi_resource_grant WHERE id = $1`,
      [g2b.id],
    );
    expect(g2bRow.rows[0]?.revoked_at).not.toBeNull();
    expect(g2bRow.rows[0]?.revoke_reason).toBe('provider_archived');

    // Verify Operation Audit recorded all three cascade revocations
    const revokeAudits = await adminPool.query<{ detail: { revokeReason?: string } }>(
      `SELECT detail FROM abi_operation_audit_log WHERE action = 'resource_grant.revoke' ORDER BY occurred_at ASC`,
    );
    const reasons = revokeAudits.rows.map((r) => r.detail?.revokeReason).sort();
    expect(reasons).toEqual(['model_archived', 'provider_archived', 'role_deleted']);
  });
});
