import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ModelSummarySchema,
  RunModelCapabilityProbeResponseSchema,
  apiSuccessEnvelopeSchema,
} from '@abi/shared';
import { RequestMethod, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import cookieParser from 'cookie-parser';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AppModule } from '../../src/app.module.js';
import { CLOCK, type Clock } from '../../src/core/clock/clock.js';
import { APP_CONFIG, type AppConfig } from '../../src/core/config/app-config.js';
import { applyMigrations } from '../../src/core/database/migration-runner.js';
import { PlatformDatabaseService } from '../../src/core/database/platform-database.service.js';
import { requestContextMiddleware } from '../../src/core/http/request-context.middleware.js';
import { PasswordService } from '../../src/identity/password.service.js';
import { ModelProbeRateLimiterService } from '../../src/models/model-probe-rate-limiter.service.js';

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

interface RecordedRequest {
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

async function startMockServer(
  handler: (req: IncomingMessage, res: ServerResponse, body: string, idx: number) => void | Promise<void>,
): Promise<{
  server: Server;
  baseUrl: string;
  requests: RecordedRequest[];
  close: () => Promise<void>;
}> {
  const requests: RecordedRequest[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const idx = requests.length;
      requests.push({ url: req.url ?? '/', headers: req.headers, body });
      void handler(req, res, body, idx);
    });
  });
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const address = server.address() as AddressInfo;
  return {
    server,
    baseUrl: `http://127.0.0.1:${address.port}`,
    requests,
    close: () =>
      new Promise<void>((resolveClose, rejectClose) => {
        server.close((err) => (err ? rejectClose(err) : resolveClose()));
      }),
  };
}

describe('M3-5 Pi AI dual-protocol & Capability Probe (real PG 18)', () => {
  let adminPool: pg.Pool;
  let storageDir: string;
  let app: INestApplication;
  let baseUrl: string;
  let passwords: PasswordService;
  let dbService: PlatformDatabaseService;
  const mockServers: Array<{ close: () => Promise<void> }> = [];

  const fixedNow = new Date('2026-12-31T14:00:10.000Z');
  const testClock: Clock = { now: () => fixedNow };

  function makeConfig(): AppConfig {
    return {
      nodeEnv: 'test',
      port: 0,
      host: '127.0.0.1',
      platformDbUrl: DB_URL,
      platformDbPoolMax: 8,
      jwtSecret: 'm3-t5-integration-jwt-secret-32-chars!!',
      dataSourceSecretKey: Buffer.alloc(32, 7).toString('base64'),
      modelSecretKey: Buffer.alloc(32, 9).toString('base64'),
      bootstrapAdminToken: null,
      accessTokenTtlSeconds: 900,
      authRateLimitEnabled: false,
      authRateLimitWindowSeconds: 300,
      authRateLimitMaxAttempts: 100,
      storagePath: storageDir,
      sandboxStatus: 'placeholder',
      modelConfigured: true,
    };
  }

  async function loginAs(username: string, password: string): Promise<string> {
    const res = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as { data: { accessToken: string } };
    return json.data.accessToken;
  }

  async function ensureRole(code: string, permissions: string[]): Promise<string> {
    const existing = await adminPool.query<{ id: string }>(
      `SELECT id FROM abi_role WHERE code = $1`,
      [code],
    );
    if (existing.rows[0]) {
      return existing.rows[0].id;
    }
    const inserted = await adminPool.query<{ id: string }>(
      `INSERT INTO abi_role (code, name, is_builtin) VALUES ($1, $2, false) RETURNING id`,
      [code, code],
    );
    const roleId = inserted.rows[0]!.id;
    for (const permission of permissions) {
      await adminPool.query(
        `INSERT INTO abi_role_permission (role_id, permission_code) VALUES ($1, $2)`,
        [roleId, permission],
      );
    }
    return roleId;
  }

  async function createUserWithRole(
    username: string,
    password: string,
    roleCode: 'admin' | 'viewer',
  ): Promise<string> {
    const userId = randomUUID();
    const hash = await passwords.hashPassword(password);
    const roleId =
      roleCode === 'admin'
        ? await ensureRole('probe_admin_role', ['model.manage', 'chat.use'])
        : await ensureRole('probe_viewer_role', ['page.view']);
    await adminPool.query(
      `INSERT INTO abi_user (id, username, display_name, password_hash, status)
       VALUES ($1, $2, $3, $4, 'active')`,
      [userId, username, username, hash],
    );
    await adminPool.query(
      `INSERT INTO abi_role_member (user_id, role_id) VALUES ($1, $2)`,
      [userId, roleId],
    );
    return userId;
  }

  async function createProviderAndModel(
    token: string,
    input: {
      protocol: 'openai_chat_completions' | 'anthropic_messages';
      baseUrl: string;
      apiKey: string;
      upstreamModelId: string;
    },
  ): Promise<{ providerId: string; modelId: string }> {
    const provRes = await fetch(`${baseUrl}/api/v1/model-providers`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        name: `Probe ${input.protocol}`,
        protocol: input.protocol,
        baseUrl: input.baseUrl,
        authMode: 'api_key',
        apiKey: input.apiKey,
        allowPrivateHttp: true,
      }),
    });
    expect(provRes.status).toBe(201);
    const provJson = (await provRes.json()) as { data: { id: string } };
    const providerId = provJson.data.id;

    const modelRes = await fetch(`${baseUrl}/api/v1/model-providers/${providerId}/models`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        upstreamModelId: input.upstreamModelId,
        displayName: `Model ${input.upstreamModelId}`,
        contextWindowTokens: 8192,
        maxOutputTokens: 1024,
        currency: 'USD',
        inputPricePerMillion: '1.00',
        outputPricePerMillion: '2.00',
      }),
    });
    expect(modelRes.status).toBe(201);
    const modelJson = apiSuccessEnvelopeSchema(ModelSummarySchema).parse(await modelRes.json());
    expect(modelJson.data.chatReady).toBe(false);
    return { providerId, modelId: modelJson.data.id };
  }

  beforeAll(async () => {
    storageDir = mkdtempSync(join(tmpdir(), 'abi-m3-t5-'));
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
    dbService = app.get(PlatformDatabaseService);
  });

  beforeEach(async () => {
    await adminPool.query(
      `TRUNCATE abi_model_usage, abi_agent_rate_bucket, abi_agent_conversation, abi_model_provider_secret, abi_model, abi_model_provider, abi_operation_audit_log, abi_access_log, abi_user_session_refresh_history, abi_user_session, abi_role_member, abi_role_permission, abi_role, abi_user CASCADE`,
    );
  });

  afterEach(async () => {
    while (mockServers.length > 0) {
      await mockServers.pop()!.close();
    }
  });

  afterAll(async () => {
    await app?.close();
    await adminPool?.end();
    if (storageDir) {
      rmSync(storageDir, { recursive: true, force: true });
    }
  });

  it('probes OpenAI Chat Completions (text, streaming, tool, usage, cancel), records usage & audit, creates no conversation', async () => {
    const adminId = await createUserWithRole('probe-admin', 'StrongPass#123', 'admin');
    const viewerUser = await createUserWithRole('probe-viewer', 'StrongPass#123', 'viewer');
    const adminToken = await loginAs('probe-admin', 'StrongPass#123');
    const viewerToken = await loginAs('probe-viewer', 'StrongPass#123');
    expect(viewerUser).toBeTruthy();

    const mock = await startMockServer((_req, res, body) => {
      const parsed = JSON.parse(body) as { tools?: Array<{ function?: { name?: string } }>; messages?: Array<{ content?: string }> };
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });

      if (parsed.tools && parsed.tools.length > 0) {
        res.write(
          `data: ${JSON.stringify({
            id: 'c-tool',
            object: 'chat.completion.chunk',
            model: 'gpt-test',
            choices: [
              {
                index: 0,
                delta: {
                  role: 'assistant',
                  tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'abi_probe_echo', arguments: '{"value":"ok"}' } }],
                },
                finish_reason: null,
              },
            ],
          })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({
            id: 'c-tool',
            object: 'chat.completion.chunk',
            model: 'gpt-test',
            choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
            usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 },
          })}\n\n`,
        );
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }

      const content = String(parsed.messages?.[0]?.content ?? '');
      if (content.includes('numbered list')) {
        res.write(
          `data: ${JSON.stringify({
            id: 'c-cancel',
            object: 'chat.completion.chunk',
            model: 'gpt-test',
            choices: [{ index: 0, delta: { content: '1. ' }, finish_reason: null }],
          })}\n\n`,
        );
        // keep open until client aborts
        return;
      }

      res.write(
        `data: ${JSON.stringify({
          id: 'c-text',
          object: 'chat.completion.chunk',
          model: 'gpt-test',
          choices: [{ index: 0, delta: { content: 'OK' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 },
        })}\n\n`,
      );
      res.write('data: [DONE]\n\n');
      res.end();
    });
    mockServers.push(mock);

    const { modelId } = await createProviderAndModel(adminToken, {
      protocol: 'openai_chat_completions',
      baseUrl: `${mock.baseUrl}/v1`,
      apiKey: 'sk-openai-super-secret-value',
      upstreamModelId: 'gpt-test',
    });

    // Non-admin without model.manage must be denied
    const forbiddenRes = await fetch(`${baseUrl}/api/v1/models/${modelId}/probe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${viewerToken}` },
      body: JSON.stringify({}),
    });
    expect(forbiddenRes.status).toBe(403);

    const probeRes = await fetch(`${baseUrl}/api/v1/models/${modelId}/probe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ includeCancelCheck: true }),
    });
    expect(probeRes.status).toBe(200);
    const probeText = await probeRes.text();
    expect(probeText).not.toContain('sk-openai-super-secret-value');

    const envelope = apiSuccessEnvelopeSchema(RunModelCapabilityProbeResponseSchema).parse(
      JSON.parse(probeText),
    );
    const data = envelope.data;

    expect(data.callsExecuted).toBe(3);
    expect(data.text.status).toBe('passed');
    expect(data.streaming.status).toBe('passed');
    expect(data.toolCalling.status).toBe('passed');
    expect(data.usage.status).toBe('passed');
    expect(data.usage.inputTokens).toBe(10);
    expect(data.usage.outputTokens).toBe(1);
    expect(data.cancel.localStopped).toBe(true);
    expect(data.cancel.upstreamStopped).toBe(true);
    expect(data.evidenceApplied).toBe(true);
    expect(data.staleConfigChanged).toBe(false);
    expect(data.chatReady).toBe(true);
    expect(mock.requests).toHaveLength(3);

    const usageRows = await adminPool.query<{ purpose: string; actor_user_id: string }>(
      `SELECT purpose, actor_user_id FROM abi_model_usage WHERE model_id = $1 ORDER BY attempt_number`,
      [modelId],
    );
    expect(usageRows.rows).toHaveLength(3);
    expect(usageRows.rows.every((r) => r.purpose === 'capability_probe' && r.actor_user_id === adminId)).toBe(true);

    const auditRows = await adminPool.query<{ action: string; detail: unknown }>(
      `SELECT action, detail FROM abi_operation_audit_log WHERE action = 'model.capability_probed'`,
    );
    expect(auditRows.rows).toHaveLength(1);
    expect(JSON.stringify(auditRows.rows[0]!.detail)).not.toContain('sk-openai-super-secret-value');

    const convRows = await adminPool.query(`SELECT COUNT(*)::int AS c FROM abi_agent_conversation`);
    expect(convRows.rows[0]!.c).toBe(0);
  });

  it('probes Anthropic Messages with missing usage (unknown) and unsupported tools without blocking plain chat', async () => {
    await createUserWithRole('ant-admin', 'StrongPass#123', 'admin');
    const adminToken = await loginAs('ant-admin', 'StrongPass#123');

    const mock = await startMockServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(
        `event: message_start\ndata: ${JSON.stringify({
          type: 'message_start',
          message: {
            id: 'msg_1',
            type: 'message',
            role: 'assistant',
            content: [],
            model: 'claude-test',
            stop_reason: null,
            usage: { input_tokens: 0, output_tokens: 0 },
          },
        })}\n\n`,
      );
      res.write(
        `event: content_block_start\ndata: ${JSON.stringify({
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'text', text: '' },
        })}\n\n`,
      );
      res.write(
        `event: content_block_delta\ndata: ${JSON.stringify({
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: 'OK' },
        })}\n\n`,
      );
      res.write(
        `event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`,
      );
      res.write(
        `event: message_delta\ndata: ${JSON.stringify({
          type: 'message_delta',
          delta: { stop_reason: 'end_turn', stop_sequence: null },
          usage: { output_tokens: 0 },
        })}\n\n`,
      );
      res.write(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
      res.end();
    });
    mockServers.push(mock);

    const { modelId } = await createProviderAndModel(adminToken, {
      protocol: 'anthropic_messages',
      baseUrl: mock.baseUrl,
      apiKey: 'sk-ant-secret-key',
      upstreamModelId: 'claude-test',
    });

    const probeRes = await fetch(`${baseUrl}/api/v1/models/${modelId}/probe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ includeCancelCheck: false }),
    });
    expect(probeRes.status).toBe(200);
    const envelope = apiSuccessEnvelopeSchema(RunModelCapabilityProbeResponseSchema).parse(
      await probeRes.json(),
    );

    expect(envelope.data.callsExecuted).toBe(2);
    expect(envelope.data.text.status).toBe('passed');
    expect(envelope.data.streaming.status).toBe('passed');
    expect(envelope.data.toolCalling.status).toBe('failed');
    expect(envelope.data.usage.status).toBe('unknown');
    expect(envelope.data.usage.inputTokens).toBeNull();
    expect(envelope.data.chatReady).toBe(true);
    expect(mock.requests).toHaveLength(2);
  });

  it('prevents stale probe results from enabling a config changed during the probe', async () => {
    await createUserWithRole('race-admin', 'StrongPass#123', 'admin');
    const adminToken = await loginAs('race-admin', 'StrongPass#123');
    let mutated = false;
    let targetProviderId = '';

    const mock = await startMockServer(async (_req, res) => {
      if (!mutated && targetProviderId) {
        mutated = true;
        await adminPool.query(
          `UPDATE abi_model_provider SET config_version = config_version + 1 WHERE id = $1`,
          [targetProviderId],
        );
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(
        `data: ${JSON.stringify({
          id: 'c1',
          object: 'chat.completion.chunk',
          model: 'gpt-race',
          choices: [{ index: 0, delta: { content: 'OK' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 },
        })}\n\n`,
      );
      res.write('data: [DONE]\n\n');
      res.end();
    });
    mockServers.push(mock);

    const { providerId, modelId } = await createProviderAndModel(adminToken, {
      protocol: 'openai_chat_completions',
      baseUrl: `${mock.baseUrl}/v1`,
      apiKey: 'sk-race-secret',
      upstreamModelId: 'gpt-race',
    });
    targetProviderId = providerId;

    const probeRes = await fetch(`${baseUrl}/api/v1/models/${modelId}/probe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ includeCancelCheck: false }),
    });
    expect(probeRes.status).toBe(200);
    const envelope = apiSuccessEnvelopeSchema(RunModelCapabilityProbeResponseSchema).parse(
      await probeRes.json(),
    );
    expect(envelope.data.evidenceApplied).toBe(false);
    expect(envelope.data.staleConfigChanged).toBe(true);
    expect(envelope.data.chatReady).toBe(false);

    const modelDb = await adminPool.query<{ text_ready: boolean; streaming_ready: boolean }>(
      `SELECT text_ready, streaming_ready FROM abi_model WHERE id = $1`,
      [modelId],
    );
    expect(modelDb.rows[0]!.text_ready).toBe(false);
    expect(modelDb.rows[0]!.streaming_ready).toBe(false);
  });

  it('persists per-admin minute rate limit (5/min) in PG across service restart and does not auto-disable on 503', async () => {
    const adminId = await createUserWithRole('limit-admin', 'StrongPass#123', 'admin');
    const adminToken = await loginAs('limit-admin', 'StrongPass#123');

    const mock = await startMockServer((_req, res) => {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'RAW_UPSTREAM_LEAK_SECRET_999' } }));
    });
    mockServers.push(mock);

    const { modelId } = await createProviderAndModel(adminToken, {
      protocol: 'openai_chat_completions',
      baseUrl: `${mock.baseUrl}/v1`,
      apiKey: 'sk-limit-secret',
      upstreamModelId: 'gpt-fail',
    });

    for (let i = 0; i < 5; i += 1) {
      const res = await fetch(`${baseUrl}/api/v1/models/${modelId}/probe`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ includeCancelCheck: false }),
      });
      expect(res.status).toBe(200);
      const raw = await res.text();
      expect(raw).not.toContain('RAW_UPSTREAM_LEAK_SECRET_999');
      expect(raw).not.toContain('sk-limit-secret');
    }

    // Transient failures must NOT auto-disable the model
    const modelDb = await adminPool.query<{ status: string }>(
      `SELECT status FROM abi_model WHERE id = $1`,
      [modelId],
    );
    expect(modelDb.rows[0]!.status).toBe('active');

    // Exactly 2 requests per probe * 5 probes = 10 requests (zero implicit retries!)
    expect(mock.requests).toHaveLength(10);

    // 6th probe rejected via HTTP with 429
    const limitedRes = await fetch(`${baseUrl}/api/v1/models/${modelId}/probe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ includeCancelCheck: false }),
    });
    expect(limitedRes.status).toBe(429);

    // Fresh service instance simulates process restart: limit must still hold in PG
    const restartedLimiter = new ModelProbeRateLimiterService(dbService, testClock);
    await expect(restartedLimiter.acquireSlot(adminId)).rejects.toMatchObject({
      status: 429,
    });
  });
});
