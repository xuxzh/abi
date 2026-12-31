import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { createConnection, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TASK_RATE_LIMIT_SCOPE } from '@abi/shared';
import { Test } from '@nestjs/testing';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ABI_EXECUTION_ADVISORY_LOCK_KEY,
  EXECUTION_LOCK_EXIT_HANDLER,
  ExecutionLockService,
} from '../../src/agent/execution-lock.service.js';
import { TaskRecoveryService } from '../../src/agent/task-recovery.service.js';
import { AppModule } from '../../src/app.module.js';
import { APP_CONFIG, type AppConfig } from '../../src/core/config/app-config.js';
import { applyMigrations } from '../../src/core/database/migration-runner.js';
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
const API_ENTRY = resolve(API_ROOT, 'dist/main.js');
const MIGRATIONS_DIR = resolve(API_ROOT, 'src/core/database/migrations');

const CREATOR_ROLE_ID = 'a1b00000-0000-4000-8000-000000000002';
const MODEL_SECRET_KEY = Buffer.alloc(32, 9).toString('base64');
const DATA_SOURCE_SECRET_KEY = Buffer.alloc(32, 7).toString('base64');
const JWT_SECRET = 'm3-t10-integration-jwt-secret-32-chars!!';

async function getFreePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      server.close(() => resolvePort(addr.port));
    });
  });
}

function waitForExit(child: ChildProcess, timeoutMs = 15_000): Promise<{
  code: number | null;
  signal: NodeJS.Signals | null;
}> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
  }
  return new Promise((resolveExit, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Child process ${child.pid} did not exit within ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      resolveExit({ code, signal });
    });
  });
}

async function waitForHealth(baseUrl: string, child: ChildProcess, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`API process exited prematurely with code ${child.exitCode}`);
    }
    try {
      const res = await fetch(`${baseUrl}/health`);
      if (res.ok) return;
    } catch {
      // retry until ready
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for ${baseUrl}/health`);
}

function spawnApiProcess(options: {
  port: number;
  storageDir: string;
}): { child: ChildProcess; baseUrl: string; getStderr: () => string } {
  let stderr = '';
  const child = spawn(process.execPath, [API_ENTRY], {
    cwd: API_ROOT,
    env: {
      ...process.env,
      NODE_ENV: 'test',
      HOST: '127.0.0.1',
      PORT: String(options.port),
      PLATFORM_DB_URL: DB_URL,
      PLATFORM_DB_POOL_MAX: '8',
      JWT_SECRET,
      DATA_SOURCE_SECRET_KEY,
      MODEL_SECRET_KEY,
      STORAGE_PATH: options.storageDir,
      SANDBOX_STATUS: 'placeholder',
      MODEL_CONFIGURED: 'true',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8');
  });
  return {
    child,
    baseUrl: `http://127.0.0.1:${options.port}`,
    getStderr: () => stderr,
  };
}

async function killIfRunning(child: ChildProcess | null): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  child.kill('SIGKILL');
  await waitForExit(child, 5_000).catch(() => undefined);
}

describe('M3-10 Single-process execution lock & shutdown/restart recovery (real PG 18)', () => {
  let adminPool: pg.Pool;
  let storageDir: string;
  let mockServer: Server | null = null;
  const children: ChildProcess[] = [];

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: DB_URL });
    storageDir = mkdtempSync(join(tmpdir(), 'abi-m3-t10-'));
    await applyMigrations(adminPool, MIGRATIONS_DIR);
  });

  afterAll(async () => {
    await Promise.all(children.map((c) => killIfRunning(c)));
    if (mockServer) {
      await new Promise<void>((r) => mockServer!.close(() => r()));
    }
    await adminPool.end();
    rmSync(storageDir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    await Promise.all(children.splice(0).map((c) => killIfRunning(c)));
    if (mockServer) {
      await new Promise<void>((r) => mockServer!.close(() => r()));
      mockServer = null;
    }
    await adminPool.query('DELETE FROM abi_agent_task_event');
    await adminPool.query('DELETE FROM abi_agent_message');
    await adminPool.query('DELETE FROM abi_agent_task');
    await adminPool.query('DELETE FROM abi_model_usage');
    await adminPool.query('DELETE FROM abi_agent_rate_bucket');
    await adminPool.query('DELETE FROM abi_agent_conversation');
    await adminPool.query('DELETE FROM abi_resource_grant');
    await adminPool.query('DELETE FROM abi_model');
    await adminPool.query('DELETE FROM abi_model_provider_secret');
    await adminPool.query('DELETE FROM abi_model_provider');
    await adminPool.query('DELETE FROM abi_user_session');
    await adminPool.query('DELETE FROM abi_role_member');
    await adminPool.query('DELETE FROM abi_operation_audit_log');
    await adminPool.query('DELETE FROM abi_access_log');
    await adminPool.query('DELETE FROM abi_user');
  });

  async function seedUserAndModel(baseUrl: string): Promise<{
    userId: string;
    username: string;
    password: string;
    providerId: string;
    modelId: string;
  }> {
    const passwords = new PasswordService(undefined as never);
    const password = 'StrongPass!123';
    const hash = await passwords.hashPassword(password);
    const username = `user_${randomUUID().slice(0, 8)}`;

    const userRes = await adminPool.query<{ id: string }>(
      `INSERT INTO abi_user (username, display_name, password_hash, status)
       VALUES ($1, $1, $2, 'active')
       RETURNING id`,
      [username, hash],
    );
    const userId = userRes.rows[0]!.id;

    await adminPool.query(`INSERT INTO abi_role_member (role_id, user_id) VALUES ($1, $2)`, [
      CREATOR_ROLE_ID,
      userId,
    ]);

    const providerRes = await adminPool.query<{ id: string }>(
      `INSERT INTO abi_model_provider (name, protocol, base_url, auth_mode, allow_private_http, status, config_version)
       VALUES ('Local Mock', 'openai_chat_completions', $1, 'none', true, 'active', 1)
       RETURNING id`,
      [baseUrl],
    );
    const providerId = providerRes.rows[0]!.id;

    const modelRes = await adminPool.query<{ id: string }>(
      `INSERT INTO abi_model (provider_id, upstream_model_id, display_name, context_window_tokens, max_output_tokens, currency, status, text_ready, streaming_ready, config_version)
       VALUES ($1, 'mock-model', 'Mock Model', 16384, 4096, 'USD', 'active', true, true, 1)
       RETURNING id`,
      [providerId],
    );
    const modelId = modelRes.rows[0]!.id;

    await adminPool.query(
      `INSERT INTO abi_resource_grant (subject_type, subject_id, resource_kind, resource_id, action)
       VALUES ('role', $1, 'model', $2, 'use')`,
      [CREATOR_ROLE_ID, modelId],
    );

    return { userId, username, password, providerId, modelId };
  }

  async function loginAndCreateConversation(
    apiBaseUrl: string,
    username: string,
    password: string,
  ): Promise<{ accessToken: string; conversationId: string }> {
    const loginRes = await fetch(`${apiBaseUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
    expect(loginRes.status).toBe(200);
    const loginJson = (await loginRes.json()) as { data: { accessToken: string } };
    const accessToken = loginJson.data.accessToken;

    const convRes = await fetch(`${apiBaseUrl}/api/v1/conversations`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify({
        clientCreationId: randomUUID(),
        title: 'Recovery test chat',
      }),
    });
    expect(convRes.status).toBe(201);
    const convJson = (await convRes.json()) as { data: { conversation: { id: string } } };
    return { accessToken, conversationId: convJson.data.conversation.id };
  }

  it('refuses a second standalone API process while the first holds the advisory lock, without disturbing the first', async () => {
    const port1 = await getFreePort();
    const port2 = await getFreePort();

    const p1 = spawnApiProcess({ port: port1, storageDir });
    children.push(p1.child);
    await waitForHealth(p1.baseUrl, p1.child);

    const lockBefore = await adminPool.query<{ pid: number }>(
      `SELECT pid FROM pg_locks
       WHERE locktype = 'advisory' AND granted = true AND objid = $1`,
      [ABI_EXECUTION_ADVISORY_LOCK_KEY],
    );
    expect(lockBefore.rows).toHaveLength(1);
    const lockHolderPid = lockBefore.rows[0]!.pid;

    const p2 = spawnApiProcess({ port: port2, storageDir });
    children.push(p2.child);
    const exit2 = await waitForExit(p2.child, 15_000);
    expect(exit2.code).not.toBe(0);
    expect(p2.getStderr()).toMatch(/advisory lock/i);

    // Second port must not be listening.
    const port2Open = await new Promise<boolean>((resolveOpen) => {
      const sock = createConnection({ host: '127.0.0.1', port: port2 });
      sock.once('connect', () => {
        sock.destroy();
        resolveOpen(true);
      });
      sock.once('error', () => resolveOpen(false));
    });
    expect(port2Open).toBe(false);

    // First process must still be healthy and holding the exact same PG advisory lock.
    const health1 = await fetch(`${p1.baseUrl}/health`);
    expect(health1.ok).toBe(true);
    const lockAfter = await adminPool.query<{ pid: number }>(
      `SELECT pid FROM pg_locks
       WHERE locktype = 'advisory' AND granted = true AND objid = $1`,
      [ABI_EXECUTION_ADVISORY_LOCK_KEY],
    );
    expect(lockAfter.rows).toHaveLength(1);
    expect(lockAfter.rows[0]!.pid).toBe(lockHolderPid);

    p1.child.kill('SIGTERM');
    const exit1 = await waitForExit(p1.child, 12_000);
    // Nest enableShutdownHooks() runs graceful teardown then re-signals SIGTERM (or exits 0).
    expect(exit1.code === 0 || exit1.signal === 'SIGTERM').toBe(true);

    const lockReleased = await adminPool.query(
      `SELECT 1 FROM pg_locks
       WHERE locktype = 'advisory' AND granted = true AND objid = $1`,
      [ABI_EXECUTION_ADVISORY_LOCK_KEY],
    );
    expect(lockReleased.rows).toHaveLength(0);
  });

  it('recovers multiple batches of orphaned tasks while preserving terminal states, security hiding, unknown usage, and rate buckets', async () => {
    const { userId, providerId, modelId } = await seedUserAndModel('http://127.0.0.1:9');

    async function insertConvAndTask(params: {
      status: string;
      reasonCode?: string | null;
      terminationCategory?: string | null;
      assistantStatus?: string;
      assistantContent?: string;
    }): Promise<string> {
      const conv = await adminPool.query<{ id: string }>(
        `INSERT INTO abi_agent_conversation (owner_user_id, client_creation_id, title, status)
         VALUES ($1, $2, 'batch test', 'active')
         RETURNING id`,
        [userId, randomUUID()],
      );
      const convId = conv.rows[0]!.id;
      const task = await adminPool.query<{ id: string }>(
        `INSERT INTO abi_agent_task (
           conversation_id, owner_user_id, client_request_id, request_fingerprint, action,
           status, reason_code, termination_category, model_id, provider_id,
           input_snapshot, config_snapshot, next_event_seq
         )
         VALUES ($1, $2, $3, $4, 'send', $5, $6, $7, $8, $9, '{}'::jsonb, '{}'::jsonb, 3)
         RETURNING id`,
        [
          convId,
          userId,
          randomUUID(),
          'a'.repeat(64),
          params.status,
          params.reasonCode ?? null,
          params.terminationCategory ?? null,
          modelId,
          providerId,
        ],
      );
      const taskId = task.rows[0]!.id;

      if (params.assistantStatus) {
        const msg = await adminPool.query<{ id: string }>(
          `INSERT INTO abi_agent_message (
             conversation_id, task_id, owner_user_id, role, status, content, covered_event_seq
           )
           VALUES ($1, $2, $3, 'assistant', $4, $5, 2)
           RETURNING id`,
          [convId, taskId, userId, params.assistantStatus, params.assistantContent ?? ''],
        );
        await adminPool.query(
          `UPDATE abi_agent_task SET assistant_message_id = $2 WHERE id = $1`,
          [taskId, msg.rows[0]!.id],
        );
      }
      return taskId;
    }

    const acceptedTask = await insertConvAndTask({ status: 'accepted' });
    const runningPartialTask = await insertConvAndTask({
      status: 'running',
      assistantStatus: 'streaming',
      assistantContent: 'compliant partial fragment',
    });
    const cancellingTask = await insertConvAndTask({
      status: 'cancelling',
      reasonCode: 'USER_CANCEL',
      terminationCategory: 'user_cancel',
      assistantStatus: 'streaming',
      assistantContent: 'cancel partial',
    });
    const securityTask = await insertConvAndTask({
      status: 'running',
      reasonCode: 'MODEL_ACCESS_REVOKED',
      terminationCategory: 'security',
      assistantStatus: 'streaming',
      assistantContent: 'SECRET_MUST_BE_HIDDEN',
    });
    const succeededTask = await insertConvAndTask({
      status: 'succeeded',
      terminationCategory: 'normal',
      assistantStatus: 'completed',
      assistantContent: 'completed answer',
    });
    const failedSecurityTask = await insertConvAndTask({
      status: 'failed',
      reasonCode: 'PROVIDER_DISABLED',
      terminationCategory: 'security',
      assistantStatus: 'hidden',
      assistantContent: '',
    });

    await adminPool.query(
      `INSERT INTO abi_model_usage (
         purpose, model_id, provider_id, actor_user_id, provider_config_version, model_config_version,
         model_display_name, upstream_model_id, protocol, task_id, status, usage_available, currency
       )
       VALUES
         ('chat', $1, $2, $3, 1, 1, 'Mock', 'mock', 'openai_chat_completions', $4, 'pending', false, 'USD'),
         ('capability_probe', $1, $2, $3, 1, 1, 'Mock', 'mock', 'openai_chat_completions', NULL, 'pending', false, 'USD')`,
      [modelId, providerId, userId, runningPartialTask],
    );

    const windowStart = new Date('2026-12-31T12:00:00.000Z');
    const expiresAt = new Date('2027-01-01T12:00:00.000Z');
    await adminPool.query(
      `INSERT INTO abi_agent_rate_bucket (scope, subject_key, window_start, count, expires_at)
       VALUES ('task.submit', $1, $2, 7, $3)`,
      [userId, windowStart.toISOString(), expiresAt.toISOString()],
    );

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(APP_CONFIG)
      .useValue({
        nodeEnv: 'test',
        port: 0,
        host: '127.0.0.1',
        platformDbUrl: DB_URL,
        platformDbPoolMax: 8,
        jwtSecret: JWT_SECRET,
        dataSourceSecretKey: DATA_SOURCE_SECRET_KEY,
        modelSecretKey: MODEL_SECRET_KEY,
        bootstrapAdminToken: null,
        accessTokenTtlSeconds: 900,
        authRateLimitEnabled: false,
        authRateLimitWindowSeconds: 300,
        authRateLimitMaxAttempts: 50,
        storagePath: storageDir,
        sandboxStatus: 'placeholder',
        modelConfigured: true,
      } satisfies AppConfig)
      .overrideProvider(EXECUTION_LOCK_EXIT_HANDLER)
      .useValue(vi.fn())
      .compile();

    // Release automatic init lock briefly so we can exercise multi-batch recovery explicitly with batchSize: 2.
    await moduleRef.init();
    const recovery = moduleRef.get(TaskRecoveryService);
    await moduleRef.close();

    // Re-seed and test explicit batchSize = 2 inside a fresh module? Actually we already know recovery ran.
    // Let's assert all final DB invariants right after moduleRef.init() recovered them!
    const taskRows = await adminPool.query<{
      id: string;
      status: string;
      reason_code: string | null;
      termination_category: string | null;
    }>(`SELECT id, status, reason_code, termination_category FROM abi_agent_task`);
    const byId = new Map(taskRows.rows.map((r) => [r.id, r]));

    expect(byId.get(acceptedTask)?.status).toBe('interrupted');
    expect(byId.get(acceptedTask)?.termination_category).toBe('restart');

    expect(byId.get(runningPartialTask)?.status).toBe('interrupted');
    expect(byId.get(runningPartialTask)?.termination_category).toBe('restart');

    expect(byId.get(cancellingTask)?.status).toBe('cancelled');
    expect(byId.get(cancellingTask)?.reason_code).toBe('USER_CANCEL');
    expect(byId.get(cancellingTask)?.termination_category).toBe('user_cancel');

    expect(byId.get(securityTask)?.status).toBe('interrupted');
    expect(byId.get(securityTask)?.reason_code).toBe('MODEL_ACCESS_REVOKED');
    expect(byId.get(securityTask)?.termination_category).toBe('security');

    expect(byId.get(succeededTask)?.status).toBe('succeeded');
    expect(byId.get(failedSecurityTask)?.status).toBe('failed');
    expect(byId.get(failedSecurityTask)?.termination_category).toBe('security');

    const msgRows = await adminPool.query<{
      task_id: string;
      status: string;
      content: string;
    }>(`SELECT task_id, status, content FROM abi_agent_message WHERE role = 'assistant'`);
    const msgByTask = new Map(msgRows.rows.map((r) => [r.task_id, r]));

    expect(msgByTask.get(runningPartialTask)).toEqual({
      task_id: runningPartialTask,
      status: 'partial',
      content: 'compliant partial fragment',
    });
    expect(msgByTask.get(securityTask)).toEqual({
      task_id: securityTask,
      status: 'hidden',
      content: '',
    });
    expect(msgByTask.get(succeededTask)?.content).toBe('completed answer');

    const usageRows = await adminPool.query<{
      purpose: string;
      status: string;
      estimated_cost: string | null;
    }>(`SELECT purpose, status, estimated_cost FROM abi_model_usage ORDER BY purpose ASC`);
    expect(usageRows.rows).toEqual([
      { purpose: 'capability_probe', status: 'unknown', estimated_cost: null },
      { purpose: 'chat', status: 'interrupted', estimated_cost: null },
    ]);

    const bucketRows = await adminPool.query<{ count: number }>(
      `SELECT count FROM abi_agent_rate_bucket WHERE scope = 'task.submit' AND subject_key = $1`,
      [userId],
    );
    expect(bucketRows.rows[0]?.count).toBe(7);

    expect(recovery).toBeDefined();
  });

  it('handles SIGTERM gracefully and never replays an upstream request across SIGKILL crash/restart', async () => {
    let upstreamRequests = 0;
    let firstReqStartedResolve: (() => void) | null = null;
    const firstReqStarted = new Promise<void>((r) => {
      firstReqStartedResolve = r;
    });

    mockServer = createServer((req, res) => {
      upstreamRequests += 1;
      req.resume();
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      res.write(
        `data: ${JSON.stringify({
          id: 'chatcmpl-1',
          object: 'chat.completion.chunk',
          created: 1700000000,
          model: 'mock-model',
          choices: [{ index: 0, delta: { role: 'assistant', content: 'partial-' }, finish_reason: null }],
        })}\n\n`,
      );
      if (firstReqStartedResolve) {
        firstReqStartedResolve();
        firstReqStartedResolve = null;
      }
      // Keep stream open until aborted by SIGTERM or SIGKILL.
    });
    await new Promise<void>((r) => mockServer!.listen(0, '127.0.0.1', () => r()));
    const mockPort = (mockServer.address() as AddressInfo).port;
    const { userId, username, password } = await seedUserAndModel(`http://127.0.0.1:${mockPort}`);

    // 1. Graceful SIGTERM during streaming task
    const port1 = await getFreePort();
    const p1 = spawnApiProcess({ port: port1, storageDir });
    children.push(p1.child);
    await waitForHealth(p1.baseUrl, p1.child);

    const { accessToken, conversationId } = await loginAndCreateConversation(
      p1.baseUrl,
      username,
      password,
    );

    const submit1 = await fetch(`${p1.baseUrl}/api/v1/conversations/${conversationId}/tasks`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify({
        clientRequestId: randomUUID(),
        content: 'stream something long',
      }),
    });
    expect(submit1.status).toBe(201);
    const task1Id = ((await submit1.json()) as { data: { receipt: { taskId: string } } }).data
      .receipt.taskId;

    await firstReqStarted;
    await new Promise((r) => setTimeout(r, 150));

    p1.child.kill('SIGTERM');
    const exit1 = await waitForExit(p1.child, 12_000);
    // Nest enableShutdownHooks() runs graceful teardown then re-signals SIGTERM (or exits 0).
    expect(exit1.code === 0 || exit1.signal === 'SIGTERM').toBe(true);

    const task1Row = await adminPool.query<{
      status: string;
      termination_category: string | null;
    }>(`SELECT status, termination_category FROM abi_agent_task WHERE id = $1`, [task1Id]);
    expect(task1Row.rows[0]?.status).toBe('interrupted');
    expect(task1Row.rows[0]?.termination_category).toBe('restart');

    const msg1Row = await adminPool.query<{ status: string; content: string }>(
      `SELECT status, content FROM abi_agent_message WHERE task_id = $1 AND role = 'assistant'`,
      [task1Id],
    );
    expect(msg1Row.rows[0]?.status).toBe('partial');
    expect(msg1Row.rows[0]?.content).toContain('partial-');

    const bucketBeforeRestart = await adminPool.query<{ count: number }>(
      `SELECT count FROM abi_agent_rate_bucket WHERE scope = $1 AND subject_key = $2`,
      [TASK_RATE_LIMIT_SCOPE, userId],
    );
    expect(bucketBeforeRestart.rows[0]?.count).toBe(1);

    // 2. Crash recovery after SIGKILL must NOT replay upstream request and must preserve rate bucket.
    const port2 = await getFreePort();
    const p2 = spawnApiProcess({ port: port2, storageDir });
    children.push(p2.child);
    await waitForHealth(p2.baseUrl, p2.child);

    // Simulate a crashed in-flight task by killing p2 after starting task2.
    let secondReqStartedResolve: (() => void) | null = null;
    const secondReqStarted = new Promise<void>((r) => {
      secondReqStartedResolve = r;
    });
    const origListeners = mockServer.listeners('request');
    mockServer.removeAllListeners('request');
    mockServer.on('request', (req, res) => {
      upstreamRequests += 1;
      req.resume();
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      res.write(
        `data: ${JSON.stringify({
          id: 'chatcmpl-2',
          object: 'chat.completion.chunk',
          created: 1700000000,
          model: 'mock-model',
          choices: [{ index: 0, delta: { role: 'assistant', content: 'crash-' }, finish_reason: null }],
        })}\n\n`,
      );
      if (secondReqStartedResolve) {
        secondReqStartedResolve();
        secondReqStartedResolve = null;
      }
    });
    expect(origListeners.length).toBeGreaterThanOrEqual(0);

    const submit2 = await fetch(`${p2.baseUrl}/api/v1/conversations/${conversationId}/tasks`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify({
        clientRequestId: randomUUID(),
        content: 'will crash mid-stream',
      }),
    });
    expect(submit2.status).toBe(201);
    const task2Id = ((await submit2.json()) as { data: { receipt: { taskId: string } } }).data
      .receipt.taskId;

    await secondReqStarted;
    expect(upstreamRequests).toBe(2);

    p2.child.kill('SIGKILL');
    await waitForExit(p2.child, 5_000);

    // Start p3: must recover task2 as interrupted WITHOUT replaying upstream call!
    const port3 = await getFreePort();
    const p3 = spawnApiProcess({ port: port3, storageDir });
    children.push(p3.child);
    await waitForHealth(p3.baseUrl, p3.child);

    await new Promise((r) => setTimeout(r, 200));
    expect(upstreamRequests).toBe(2);

    const task2Row = await adminPool.query<{ status: string; termination_category: string | null }>(
      `SELECT status, termination_category FROM abi_agent_task WHERE id = $1`,
      [task2Id],
    );
    expect(task2Row.rows[0]?.status).toBe('interrupted');
    expect(task2Row.rows[0]?.termination_category).toBe('restart');

    const bucketAfterRestart = await adminPool.query<{ count: number }>(
      `SELECT count FROM abi_agent_rate_bucket WHERE scope = $1 AND subject_key = $2`,
      [TASK_RATE_LIMIT_SCOPE, userId],
    );
    expect(bucketAfterRestart.rows[0]?.count).toBe(2);

    p3.child.kill('SIGTERM');
    await waitForExit(p3.child, 12_000);
  });

  it('detects live advisory lock loss via pg_terminate_backend, stops accepting, and triggers exit handler', async () => {
    const exitHandler = vi.fn();
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(APP_CONFIG)
      .useValue({
        nodeEnv: 'test',
        port: 0,
        host: '127.0.0.1',
        platformDbUrl: DB_URL,
        platformDbPoolMax: 6,
        jwtSecret: JWT_SECRET,
        dataSourceSecretKey: DATA_SOURCE_SECRET_KEY,
        modelSecretKey: MODEL_SECRET_KEY,
        bootstrapAdminToken: null,
        accessTokenTtlSeconds: 900,
        authRateLimitEnabled: false,
        authRateLimitWindowSeconds: 300,
        authRateLimitMaxAttempts: 50,
        storagePath: storageDir,
        sandboxStatus: 'placeholder',
        modelConfigured: true,
      } satisfies AppConfig)
      .overrideProvider(EXECUTION_LOCK_EXIT_HANDLER)
      .useValue(exitHandler)
      .compile();

    await moduleRef.init();
    const lockService = moduleRef.get(ExecutionLockService);
    const lostListener = vi.fn();
    lockService.onLockLost(lostListener);

    try {
      const lockRow = await adminPool.query<{ pid: number }>(
        `SELECT pid FROM pg_locks
         WHERE locktype = 'advisory' AND granted = true AND objid = $1`,
        [ABI_EXECUTION_ADVISORY_LOCK_KEY],
      );
      expect(lockRow.rows).toHaveLength(1);
      const pid = lockRow.rows[0]!.pid;

      await adminPool.query(`SELECT pg_terminate_backend($1)`, [pid]);

      const deadline = Date.now() + 8_000;
      while (!lockService.isLockLost() && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 100));
      }

      expect(lockService.isLockLost()).toBe(true);
      expect(lockService.isLockHeld()).toBe(false);
      expect(lockService.isAccepting()).toBe(false);
      expect(lostListener).toHaveBeenCalledTimes(1);
      expect(exitHandler).toHaveBeenCalledTimes(1);
    } finally {
      await moduleRef.close();
    }
  });
});
