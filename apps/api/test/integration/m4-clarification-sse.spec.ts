import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ClearConfirmedContextResponseSchema,
  ConfirmedContextResponseSchema,
  SubmitTaskResponseSchema,
  apiSuccessEnvelopeSchema,
  parseTaskSseEvent,
  type TaskSseEvent,
} from '@abi/shared';
import { RequestMethod, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import cookieParser from 'cookie-parser';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AgentRunnerService } from '../../src/agent/agent-runner.service.js';
import { TASK_DISPATCHER, type TaskDispatcher } from '../../src/agent/task-admission.service.js';
import { computeLegacyV1TaskRequestFingerprint } from '../../src/agent/task-fingerprint.js';
import { AppModule } from '../../src/app.module.js';
import { CLOCK, type Clock } from '../../src/core/clock/clock.js';
import { APP_CONFIG, type AppConfig, type DemoDbConfig } from '../../src/core/config/app-config.js';
import { applyMigrations } from '../../src/core/database/migration-runner.js';
import { requestContextMiddleware } from '../../src/core/http/request-context.middleware.js';
import { DNS_LOOKUP, type DnsLookup } from '../../src/data/connection-security-guard.service.js';
import { DemoSourceService } from '../../src/data/demo-source.service.js';
import type { AuthContext } from '../../src/identity/index.js';
import { PasswordService } from '../../src/identity/password.service.js';
import {
  startScriptedMockAnthropicServer,
  startScriptedMockOpenAiServer,
  type ScriptedMockProtocolServer,
} from '../../src/models/eval/mock-protocol-servers.js';
import { resetPlatformTables } from './helpers/reset-m3-tables.js';

const { Pool } = pg;
const TEST_DB_URL = process.env.ABI_TEST_DB_URL?.trim();
if (!TEST_DB_URL) {
  throw new Error('ABI_TEST_DB_URL must be explicitly set to an isolated PostgreSQL 18 database.');
}
const DB_URL: string = TEST_DB_URL;

function resolveDemoDbFromEnv(): DemoDbConfig {
  const host = process.env.DEMO_DB_HOST?.trim();
  const port = Number.parseInt(process.env.DEMO_DB_PORT?.trim() ?? '', 10);
  const database = process.env.DEMO_DB_NAME?.trim();
  const ownerUser = process.env.DEMO_OWNER_USER?.trim();
  const ownerPassword = process.env.DEMO_OWNER_PASSWORD?.trim();
  const roUser = process.env.DEMO_RO_USER?.trim();
  const roPassword = process.env.DEMO_RO_PASSWORD?.trim();
  if (
    !host ||
    !Number.isInteger(port) ||
    !database ||
    !ownerUser ||
    !ownerPassword ||
    !roUser ||
    !roPassword
  ) {
    throw new Error('DEMO_DB_* env vars must be set (run via scripts/with-ephemeral-pg.mjs).');
  }
  return { host, port, database, ownerUser, ownerPassword, roUser, roPassword };
}

const DEMO_DB = resolveDemoDbFromEnv();
const API_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const MIGRATIONS_DIR = resolve(API_ROOT, 'src/core/database/migrations');

const ADMIN_ROLE_ID = 'a1b00000-0000-4000-8000-000000000001';
const CREATOR_ROLE_ID = 'a1b00000-0000-4000-8000-000000000002';

const MONTHLY_EFFECTIVE_SALES_SQL = `
SELECT
  TO_CHAR(o.order_date, 'YYYY-MM') AS month,
  o.currency AS currency,
  SUM(o.total_amount) AS net_sales
FROM public.orders o
WHERE o.status = 'completed'
GROUP BY TO_CHAR(o.order_date, 'YYYY-MM'), o.currency
ORDER BY month ASC, o.currency ASC
`.trim();

function parseSseFrames(raw: string): TaskSseEvent[] {
  const blocks = raw.split('\n\n');
  const events: TaskSseEvent[] = [];
  for (const block of blocks) {
    const trimmed = block.trim();
    if (!trimmed || trimmed.startsWith(':')) continue;
    let eventName = '';
    let dataStr = '';
    for (const line of trimmed.split('\n')) {
      if (line.startsWith('event:')) {
        eventName = line.slice('event:'.length).trim();
      } else if (line.startsWith('data:')) {
        dataStr = line.slice('data:'.length).trim();
      }
    }
    if (!eventName || !dataStr || eventName === 'stream.control') continue;
    const parsed = parseTaskSseEvent(eventName, JSON.parse(dataStr));
    if (parsed) events.push(parsed);
  }
  return events;
}

const TEST_META = {
  httpMethod: 'POST',
  httpPath: '/api/v1/test',
  ipAddress: '127.0.0.1',
  userAgent: 'vitest',
};

describe('M4-7 clarification terminal flow, SSE events, v2 fingerprint & multi-turn context security (real PG 18)', () => {
  let pool: pg.Pool;
  let storageDir: string;
  let app: INestApplication;
  let baseUrl: string;
  let passwords: PasswordService;
  let runner: AgentRunnerService;
  let demoSource: DemoSourceService;
  let openAiMock: ScriptedMockProtocolServer;
  let anthropicMock: ScriptedMockProtocolServer;

  let currentNow = new Date('2026-12-31T15:00:00.000Z');
  const testClock: Clock = { now: () => new Date(currentNow.getTime()) };
  const stubDnsLookup: DnsLookup = async (hostname) => {
    if (hostname === '127.0.0.1') return [{ address: '127.0.0.1', family: 4 }];
    return [{ address: '10.20.30.40', family: 4 }];
  };

  function makeConfig(): AppConfig {
    return {
      nodeEnv: 'test',
      port: 0,
      host: '127.0.0.1',
      platformDbUrl: DB_URL,
      platformDbPoolMax: 12,
      jwtSecret: 'm4-t46-integration-jwt-secret-32-chars!!',
      dataSourceSecretKey: Buffer.alloc(32, 46).toString('base64'),
      bootstrapAdminToken: 'bootstrap-secret-token-for-m4-t46-tests-64-chars-abcdef0123456789',
      accessTokenTtlSeconds: 900,
      authRateLimitEnabled: false,
      authRateLimitWindowSeconds: 300,
      authRateLimitMaxAttempts: 50,
      storagePath: storageDir,
      sandboxStatus: 'placeholder',
      modelConfigured: true,
      dmdbModulePath: null,
      demoDb: DEMO_DB,
    };
  }

  async function seedUserAndLogin(username: string, roleIds: string[]): Promise<{
    auth: AuthContext;
    accessToken: string;
  }> {
    const hash = await passwords.hashPassword('StrongPass!123');
    const res = await pool.query<{ id: string }>(
      `INSERT INTO abi_user (username, display_name, password_hash, status)
       VALUES ($1, $1, $2, 'active')
       RETURNING id`,
      [username, hash],
    );
    const userId = res.rows[0]!.id;
    for (const roleId of roleIds) {
      await pool.query(
        `INSERT INTO abi_role_member (role_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
        [roleId, userId],
      );
    }

    const loginRes = await fetch(`${baseUrl}/api/v1/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password: 'StrongPass!123' }),
    });
    expect(loginRes.status).toBe(200);
    const body = (await loginRes.json()) as { data: { accessToken: string } };
    const auth: AuthContext = {
      userId,
      sessionId: randomUUID(),
      tokenFamilyId: randomUUID(),
      username,
      displayName: username,
      email: null,
      status: 'active',
      locale: null,
      roles: [],
      permissions: [],
    };
    return { auth, accessToken: body.data.accessToken };
  }

  async function seedModel(params: {
    protocol: 'openai_chat_completions' | 'anthropic_messages';
    baseUrl: string;
    roleId: string;
    createdBy: string;
    name?: string;
  }): Promise<{ providerId: string; modelId: string }> {
    const prov = await pool.query<{ id: string }>(
      `INSERT INTO abi_model_provider (
         name, protocol, base_url, auth_mode, allow_private_http, status, config_version, created_by, updated_by
       )
       VALUES ($1, $2, $3, 'none', true, 'active', 1, $4, $4)
       RETURNING id`,
      [
        params.name ?? `mock-${params.protocol}-${randomUUID().slice(0, 6)}`,
        params.protocol,
        params.baseUrl,
        params.createdBy,
      ],
    );
    const providerId = prov.rows[0]!.id;
    const mod = await pool.query<{ id: string }>(
      `INSERT INTO abi_model (
         provider_id, upstream_model_id, display_name, status, config_version,
         context_window_tokens, max_output_tokens, text_ready, streaming_ready, currency, created_by, updated_by
       )
       VALUES ($1, 'mock-model', 'Mock Model', 'active', 1, 32768, 4096, true, true, 'USD', $2, $2)
       RETURNING id`,
      [providerId, params.createdBy],
    );
    const modelId = mod.rows[0]!.id;
    await pool.query(
      `INSERT INTO abi_resource_grant (subject_type, subject_id, resource_kind, resource_id, action, created_by)
       VALUES ('role', $1, 'model', $2, 'use', $3)`,
      [params.roleId, modelId, params.createdBy],
    );
    return { providerId, modelId };
  }

  async function grantDataSourceUse(userId: string, dataSourceId: string, grantedBy: string) {
    const res = await pool.query<{ id: string }>(
      `INSERT INTO abi_resource_grant (subject_type, subject_id, resource_kind, resource_id, action, created_by)
       VALUES ('user', $1, 'data_source', $2, 'use', $3)
       RETURNING id`,
      [userId, dataSourceId, grantedBy],
    );
    return res.rows[0]!.id;
  }

  async function ensureDataSourceUsePermission(roleId: string): Promise<void> {
    await pool.query(
      `INSERT INTO abi_role_permission (role_id, permission_code)
       VALUES ($1, 'data_source.use')
       ON CONFLICT DO NOTHING`,
      [roleId],
    );
  }

  async function createConversation(token: string, title = 'M4 Exploration'): Promise<string> {
    const res = await fetch(`${baseUrl}/api/v1/conversations`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ clientCreationId: randomUUID(), title }),
    });
    expect(res.status).toBe(201);
    const json = (await res.json()) as { data: { conversation: { id: string } } };
    return json.data.conversation.id;
  }

  async function submitTask(token: string, conversationId: string, payload: Record<string, unknown>) {
    return fetch(`${baseUrl}/api/v1/conversations/${conversationId}/tasks`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(payload),
    });
  }

  async function fetchSseEvents(
    token: string,
    conversationId: string,
    taskId: string,
    lastEventId?: number,
  ): Promise<TaskSseEvent[]> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      Accept: 'text/event-stream',
    };
    if (lastEventId !== undefined) {
      headers['Last-Event-ID'] = String(lastEventId);
    }
    const res = await fetch(
      `${baseUrl}/api/v1/conversations/${conversationId}/tasks/${taskId}/events`,
      { headers },
    );
    expect(res.status).toBe(200);
    const raw = await res.text();
    return parseSseFrames(raw);
  }

  beforeAll(async () => {
    storageDir = mkdtempSync(join(tmpdir(), 'abi-m4-t46-'));
    pool = new Pool({ connectionString: DB_URL });
    await applyMigrations(pool, MIGRATIONS_DIR);

    openAiMock = await startScriptedMockOpenAiServer();
    anthropicMock = await startScriptedMockAnthropicServer();

    const manualDispatcher: TaskDispatcher = {
      dispatch: async () => undefined,
    };

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(APP_CONFIG)
      .useValue(makeConfig())
      .overrideProvider(CLOCK)
      .useValue(testClock)
      .overrideProvider(DNS_LOOKUP)
      .useValue(stubDnsLookup)
      .overrideProvider(TASK_DISPATCHER)
      .useValue(manualDispatcher)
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
    runner = app.get(AgentRunnerService);
    demoSource = app.get(DemoSourceService);
  });

  beforeEach(async () => {
    currentNow = new Date('2026-12-31T15:00:00.000Z');
    openAiMock.setScript([]);
    anthropicMock.setScript([]);
    await resetPlatformTables(pool);
  });

  afterAll(async () => {
    await pool?.query(
      `DELETE FROM abi_role_permission WHERE role_id = $1 AND permission_code = 'data_source.use'`,
      [CREATOR_ROLE_ID],
    );
    await app?.close();
    await openAiMock?.close();
    await anthropicMock?.close();
    await pool?.end();
    if (storageDir) {
      rmSync(storageDir, { recursive: true, force: true });
    }
  });

  it('upgrades request fingerprint to v2, keeps v1 history idempotent, and rejects mismatched scope/clarification with 409', async () => {
    const admin = await seedUserAndLogin('admin_fp', [ADMIN_ROLE_ID]);
    await ensureDataSourceUsePermission(CREATOR_ROLE_ID);
    const creator = await seedUserAndLogin('creator_fp', [CREATOR_ROLE_ID]);
    const demo = (await demoSource.provision(admin.auth, TEST_META)).dataSource;
    await grantDataSourceUse(creator.auth.userId, demo.id, admin.auth.userId);
    const model = await seedModel({
      protocol: 'openai_chat_completions',
      baseUrl: `${openAiMock.baseUrl}/v1`,
      roleId: CREATOR_ROLE_ID,
      createdBy: admin.auth.userId,
    });

    const convId = await createConversation(creator.accessToken);

    // 1. Insert a historical v1 task row directly into PG and confirm retry replays idempotently.
    const v1ReqId = randomUUID();
    const v1Payload = {
      clientRequestId: v1ReqId,
      content: 'legacy plain question',
      modelId: model.modelId,
    };
    const v1Fp = computeLegacyV1TaskRequestFingerprint(v1Payload);
    const v1TaskInsert = await pool.query<{ id: string }>(
      `INSERT INTO abi_agent_task (
         conversation_id, owner_user_id, client_request_id, request_fingerprint_version,
         request_fingerprint, action, status, model_id, provider_id,
         input_snapshot, config_snapshot, next_event_seq, accepted_at, created_at, updated_at
       )
       VALUES (
         $1, $2, $3, 1, $4, 'send', 'succeeded', $5, $6,
         '{}'::jsonb, '{}'::jsonb, 2, now(), now(), now()
       )
       RETURNING id`,
      [convId, creator.auth.userId, v1ReqId, v1Fp.hash, model.modelId, model.providerId],
    );

    const v1ReplayRes = await submitTask(creator.accessToken, convId, v1Payload);
    expect(v1ReplayRes.status).toBe(200);
    const v1ReplayParsed = apiSuccessEnvelopeSchema(SubmitTaskResponseSchema).parse(
      await v1ReplayRes.json(),
    );
    expect(v1ReplayParsed.data.replayed).toBe(true);
    expect(v1ReplayParsed.data.receipt.taskId).toBe(v1TaskInsert.rows[0]!.id);

    // Same v1 clientRequestId with explicit v2 dataSourceScope must return 409 CONFLICT.
    const v1MismatchRes = await submitTask(creator.accessToken, convId, {
      ...v1Payload,
      dataSourceScope: { mode: 'none' },
    });
    expect(v1MismatchRes.status).toBe(409);

    // 2. New v2 submission persists request_fingerprint_version = 2 and enforces idempotency on dataSourceScope.
    const v2ReqId = randomUUID();
    const v2Payload = {
      clientRequestId: v2ReqId,
      content: 'explore demo',
      modelId: model.modelId,
      dataSourceScope: { mode: 'single', dataSourceId: demo.id },
    };
    const v2FirstRes = await submitTask(creator.accessToken, convId, v2Payload);
    expect(v2FirstRes.status).toBe(201);
    const v2First = apiSuccessEnvelopeSchema(SubmitTaskResponseSchema).parse(
      await v2FirstRes.json(),
    );
    expect(v2First.data.replayed).toBe(false);

    const storedRow = await pool.query<{ request_fingerprint_version: number }>(
      `SELECT request_fingerprint_version FROM abi_agent_task WHERE id = $1`,
      [v2First.data.receipt.taskId],
    );
    expect(storedRow.rows[0]!.request_fingerprint_version).toBe(2);

    const v2ReplayRes = await submitTask(creator.accessToken, convId, v2Payload);
    expect(v2ReplayRes.status).toBe(200);
    const v2Replay = apiSuccessEnvelopeSchema(SubmitTaskResponseSchema).parse(
      await v2ReplayRes.json(),
    );
    expect(v2Replay.data.replayed).toBe(true);
    expect(v2Replay.data.receipt.taskId).toBe(v2First.data.receipt.taskId);

    const v2ConflictRes = await submitTask(creator.accessToken, convId, {
      ...v2Payload,
      dataSourceScope: { mode: 'authorized_all' },
    });
    expect(v2ConflictRes.status).toBe(409);
  });

  it('persists redacted exploration SSE events (v=1, monotonic seq, zero cell values), terminates clarification cleanly, and reuses confirmed_context with view/clear API', async () => {
    const admin = await seedUserAndLogin('admin_clar', [ADMIN_ROLE_ID]);
    await ensureDataSourceUsePermission(CREATOR_ROLE_ID);
    const creator = await seedUserAndLogin('creator_clar', [CREATOR_ROLE_ID]);
    const otherUser = await seedUserAndLogin('other_clar', [CREATOR_ROLE_ID]);
    const demo = (await demoSource.provision(admin.auth, TEST_META)).dataSource;
    await grantDataSourceUse(creator.auth.userId, demo.id, admin.auth.userId);
    const model = await seedModel({
      protocol: 'openai_chat_completions',
      baseUrl: `${openAiMock.baseUrl}/v1`,
      roleId: CREATOR_ROLE_ID,
      createdBy: admin.auth.userId,
    });

    const convId = await createConversation(creator.accessToken);

    // Turn 1: Trigger request_clarification -> succeeds with clarification_required and emits exploration.clarification_requested
    openAiMock.setScript([
      {
        type: 'tool_calls',
        calls: [
          {
            id: 'call_clar_1',
            name: 'request_clarification',
            arguments: {
              question: 'Which order status counts toward effective sales?',
              ambiguityTags: ['status', 'metric'],
              options: [
                { id: 'completed_only', label: 'Completed orders only' },
                { id: 'all_orders', label: 'All orders including cancelled' },
              ],
              allowFreeText: true,
            },
          },
        ],
      },
    ]);

    const t1Res = await submitTask(creator.accessToken, convId, {
      clientRequestId: randomUUID(),
      content: 'Show monthly sales',
      modelId: model.modelId,
      dataSourceScope: { mode: 'single', dataSourceId: demo.id },
    });
    expect(t1Res.status).toBe(201);
    const t1TaskId = apiSuccessEnvelopeSchema(SubmitTaskResponseSchema).parse(
      await t1Res.json(),
    ).data.receipt.taskId;

    const t1Status = await runner.runTask(t1TaskId);
    expect(t1Status).toBe('succeeded');

    const t1Row = await pool.query<{ status: string; reason_code: string | null }>(
      `SELECT status, reason_code FROM abi_agent_task WHERE id = $1`,
      [t1TaskId],
    );
    expect(t1Row.rows[0]).toEqual({ status: 'succeeded', reason_code: 'clarification_required' });

    // Confirm zero active task slot occupied after clarification terminal state.
    const activeCount = await pool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM abi_agent_task WHERE owner_user_id = $1 AND status IN ('accepted', 'running', 'cancelling')`,
      [creator.auth.userId],
    );
    expect(activeCount.rows[0]!.cnt).toBe('0');

    const t1Events = await fetchSseEvents(creator.accessToken, convId, t1TaskId);
    const clarEvent = t1Events.find((e) => e.event === 'exploration.clarification_requested');
    expect(clarEvent).toBeDefined();
    expect(clarEvent?.v).toBe(1);
    const t1Seqs = t1Events.map((e) => e.seq);
    expect(t1Seqs).toEqual([...t1Seqs].sort((a, b) => a - b));
    expect(new Set(t1Seqs).size).toBe(t1Seqs.length);

    const clarificationId =
      clarEvent?.event === 'exploration.clarification_requested'
        ? clarEvent.payload.clarificationId
        : '';
    expect(clarificationId).toMatch(/^[0-9a-f-]{36}$/);

    // Turn 2: Answer clarification without re-specifying dataSourceScope (tests scope inheritance!)
    // Execute a real query + presentation to emit exploration.query_executed and exploration.presentation_ready.
    openAiMock.setScript([
      {
        type: 'tool_calls',
        calls: [
          {
            id: 'call_q_1',
            name: 'run_readonly_query',
            arguments: {
              dataSourceId: demo.id,
              sql: MONTHLY_EFFECTIVE_SALES_SQL,
              purpose: 'Monthly effective sales by currency',
              intent: 'aggregate',
            },
          },
        ],
      },
      {
        type: 'text',
        text: 'Completed sales query executed.',
      },
    ]);

    const t2Res = await submitTask(creator.accessToken, convId, {
      clientRequestId: randomUUID(),
      content: 'Use completed orders only and split by currency',
      modelId: model.modelId,
      clarificationResponse: {
        clarificationId,
        selectedOptionIds: ['completed_only'],
        freeText: 'Split by CNY/USD',
      },
    });
    expect(t2Res.status).toBe(201);
    const t2TaskId = apiSuccessEnvelopeSchema(SubmitTaskResponseSchema).parse(
      await t2Res.json(),
    ).data.receipt.taskId;

    const t2Status = await runner.runTask(t2TaskId);
    expect(t2Status).toBe('succeeded');

    // Outbound HTTP body of Turn 2 must carry the confirmed clarification context!
    const t2Bodies = openAiMock.getCapturedBodies();
    expect(t2Bodies.length).toBeGreaterThanOrEqual(1);
    expect(t2Bodies[0]!).toContain('Completed orders only');
    expect(t2Bodies[0]!).toContain('Split by CNY/USD');

    // Verify clarification row marked answered.
    const clarDb = await pool.query<{ status: string; answered_by_task_id: string }>(
      `SELECT status, answered_by_task_id FROM abi_exploration_clarification WHERE id = $1`,
      [clarificationId],
    );
    expect(clarDb.rows[0]).toEqual({ status: 'answered', answered_by_task_id: t2TaskId });

    // Verify exploration.query_executed event persisted with v=1, monotonic seq, and zero cell values.
    const t2Events = await fetchSseEvents(creator.accessToken, convId, t2TaskId);
    const qEvent = t2Events.find((e) => e.event === 'exploration.query_executed');
    expect(qEvent).toBeDefined();
    expect(qEvent?.v).toBe(1);
    const t2Seqs = t2Events.map((e) => e.seq);
    expect(t2Seqs).toEqual([...t2Seqs].sort((a, b) => a - b));
    expect(new Set(t2Seqs).size).toBe(t2Seqs.length);

    // Grab the actual query result value from DB and verify zero cell value in persisted SSE events!
    const resRow = await pool.query<{ id: string; rows: Array<Array<string | number>> }>(
      `SELECT id, rows FROM abi_exploration_query_result WHERE task_id = $1 LIMIT 1`,
      [t2TaskId],
    );
    expect(resRow.rows.length).toBe(1);
    const sampleCell = String(resRow.rows[0]!.rows[0]![2]);
    expect(JSON.stringify(qEvent)).not.toContain(sampleCell);

    // Verify Last-Event-ID SSE resume returns only strictly newer events.
    const resumed = await fetchSseEvents(creator.accessToken, convId, t2TaskId, qEvent!.seq);
    expect(resumed.every((e) => e.seq > qEvent!.seq)).toBe(true);

    // Turn 3: Follow-up "Split by customer" confirms confirmed_context is reused on outbound HTTP body.
    const t3Res = await submitTask(creator.accessToken, convId, {
      clientRequestId: randomUUID(),
      content: 'Split by customer',
      modelId: model.modelId,
    });
    expect(t3Res.status).toBe(201);
    const t3TaskId = apiSuccessEnvelopeSchema(SubmitTaskResponseSchema).parse(
      await t3Res.json(),
    ).data.receipt.taskId;

    openAiMock.setScript([{ type: 'text', text: 'Reused confirmed context.' }]);
    const t3Status = await runner.runTask(t3TaskId);
    expect(t3Status).toBe('succeeded');
    expect(openAiMock.getCapturedBodies()[0]!).toContain('Completed orders only');
    expect(openAiMock.getCapturedBodies()[0]!).toContain('Split by CNY/USD');

    // Verify GET/DELETE confirmed-context API + cross-user 404.
    const crossGet = await fetch(
      `${baseUrl}/api/v1/conversations/${convId}/exploration/confirmed-context`,
      { headers: { Authorization: `Bearer ${otherUser.accessToken}` } },
    );
    expect(crossGet.status).toBe(404);

    const viewRes = await fetch(
      `${baseUrl}/api/v1/conversations/${convId}/exploration/confirmed-context`,
      { headers: { Authorization: `Bearer ${creator.accessToken}` } },
    );
    expect(viewRes.status).toBe(200);
    const viewed = apiSuccessEnvelopeSchema(ConfirmedContextResponseSchema).parse(
      await viewRes.json(),
    );
    expect(viewed.data.confirmedContext.confirmedClarifications).toHaveLength(1);

    const clearRes = await fetch(
      `${baseUrl}/api/v1/conversations/${convId}/exploration/confirmed-context`,
      {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${creator.accessToken}` },
      },
    );
    expect(clearRes.status).toBe(200);
    const cleared = apiSuccessEnvelopeSchema(ClearConfirmedContextResponseSchema).parse(
      await clearRes.json(),
    );
    expect(cleared.data.cleared).toBe(true);
    expect(cleared.data.confirmedContext).toEqual({});

    // Re-run a clean task where present_analysis emits exploration.presentation_ready using real resultId.
    const t4Res = await submitTask(creator.accessToken, convId, {
      clientRequestId: randomUUID(),
      content: 'Generate presentation card',
      modelId: model.modelId,
    });
    expect(t4Res.status).toBe(201);
    const t4TaskId = apiSuccessEnvelopeSchema(SubmitTaskResponseSchema).parse(
      await t4Res.json(),
    ).data.receipt.taskId;

    // Emit presentation event using a dedicated query -> present flow via mock server hook on persisted result.
    const presMock = await startScriptedMockOpenAiServer();
    try {
      const presModel = await seedModel({
        protocol: 'openai_chat_completions',
        baseUrl: `${presMock.baseUrl}/v1`,
        roleId: CREATOR_ROLE_ID,
        createdBy: admin.auth.userId,
        name: 'mock-pres-provider',
      });
      await pool.query(
        `UPDATE abi_agent_task
         SET model_id = $2::uuid,
             provider_id = $3::uuid,
             config_snapshot = jsonb_set(jsonb_set(config_snapshot, '{modelId}', to_jsonb($2::text)), '{providerId}', to_jsonb($3::text))
         WHERE id = $1::uuid`,
        [t4TaskId, presModel.modelId, presModel.providerId],
      );
      const t4ResultId = randomUUID();
      // Pre-insert a valid query result owned by t4TaskId so the deterministic mock can reference its exact UUID.
      await pool.query(
        `INSERT INTO abi_exploration_query_result (
           id, conversation_id, task_id, owner_user_id, data_source_id, data_source_name,
           dialect, sql_text, sql_fingerprint, param_names, referenced_columns, columns,
           rows, row_count, rows_byte_size, truncated, duration_ms, egress_policy_applied,
           egress_decision, expires_at
         )
         VALUES (
           $1, $2, $3, $4, $5, 'Demo',
           'postgresql', $6, $7, '[]'::jsonb, '[]'::jsonb,
           '[{"name":"month","logicalType":"string"},{"name":"net_sales","logicalType":"decimal"}]'::jsonb,
           '[["2026-07","98765.4321"]]'::jsonb, 1, 28, false, 10, 'controlled_aggregate',
           'aggregate_allowed', now() + interval '7 days'
         )`,
        [
          t4ResultId,
          convId,
          t4TaskId,
          creator.auth.userId,
          demo.id,
          MONTHLY_EFFECTIVE_SALES_SQL,
          'a'.repeat(64),
        ],
      );
      presMock.setScript([
        {
          type: 'tool_calls',
          calls: [
            {
              id: 'call_pres_ok',
              name: 'present_analysis',
              arguments: {
                title: 'Monthly Sales Overview',
                disclosures: { dataSourceIds: [demo.id] },
                blocks: [
                  {
                    type: 'kpi_cards',
                    id: 'kpi-1',
                    items: [
                      {
                        id: 'card-1',
                        label: 'Net Sales',
                        resultId: t4ResultId,
                        column: 'net_sales',
                      },
                    ],
                  },
                ],
              },
            },
          ],
        },
        { type: 'text', text: 'Done.' },
      ]);
      const t4Status = await runner.runTask(t4TaskId);
      expect(t4Status).toBe('succeeded');
      const t4Events = await fetchSseEvents(creator.accessToken, convId, t4TaskId);
      const pEvt = t4Events.find((e) => e.event === 'exploration.presentation_ready');
      expect(pEvt).toBeDefined();
      expect(pEvt?.v).toBe(1);
      expect(JSON.stringify(pEvt)).not.toContain('98765.4321');
      if (pEvt?.event === 'exploration.presentation_ready') {
        expect(pEvt.payload.title).toBe('Monthly Sales Overview');
        expect(pEvt.payload.blockTypes).toEqual(['kpi_cards']);
        expect(pEvt.payload.blockCount).toBe(1);
      }
      const t4Seqs = t4Events.map((e) => e.seq);
      expect(t4Seqs).toEqual([...t4Seqs].sort((a, b) => a - b));
      expect(new Set(t4Seqs).size).toBe(t4Seqs.length);
    } finally {
      await presMock.close();
    }
  });

  it('strips revoked, disabled, and egress-tightened historical numeric snippets from outbound HTTP bodies across OpenAI and Anthropic provider switches', async () => {
    const admin = await seedUserAndLogin('admin_sec', [ADMIN_ROLE_ID]);
    await ensureDataSourceUsePermission(CREATOR_ROLE_ID);
    const creator = await seedUserAndLogin('creator_sec', [CREATOR_ROLE_ID]);
    const demo = (await demoSource.provision(admin.auth, TEST_META)).dataSource;
    const grantId = await grantDataSourceUse(creator.auth.userId, demo.id, admin.auth.userId);

    const openAiModel = await seedModel({
      protocol: 'openai_chat_completions',
      baseUrl: `${openAiMock.baseUrl}/v1`,
      roleId: CREATOR_ROLE_ID,
      createdBy: admin.auth.userId,
      name: 'openai-primary',
    });
    const anthropicModel = await seedModel({
      protocol: 'anthropic_messages',
      baseUrl: anthropicMock.baseUrl,
      roleId: CREATOR_ROLE_ID,
      createdBy: admin.auth.userId,
      name: 'anthropic-secondary',
    });

    const convId = await createConversation(creator.accessToken);
    const secretNumericSnippet = 'SECRET_REVENUE_998877.6543';

    // Turn 1: Run exploration query on demo (controlled_aggregate) and answer with a unique numeric figure.
    openAiMock.setScript([
      {
        type: 'tool_calls',
        calls: [
          {
            id: 'call_sec_q1',
            name: 'run_readonly_query',
            arguments: {
              dataSourceId: demo.id,
              sql: MONTHLY_EFFECTIVE_SALES_SQL,
              purpose: 'Initial sales run',
              intent: 'aggregate',
            },
          },
        ],
      },
      {
        type: 'text',
        text: `Monthly effective sales totaled ${secretNumericSnippet}.`,
      },
    ]);

    const t1Res = await submitTask(creator.accessToken, convId, {
      clientRequestId: randomUUID(),
      content: 'What were monthly effective sales?',
      modelId: openAiModel.modelId,
      dataSourceScope: { mode: 'single', dataSourceId: demo.id },
    });
    expect(t1Res.status).toBe(201);
    const t1TaskId = apiSuccessEnvelopeSchema(SubmitTaskResponseSchema).parse(
      await t1Res.json(),
    ).data.receipt.taskId;
    expect(await runner.runTask(t1TaskId)).toBe('succeeded');

    // Seed confirmed_context directly to simulate confirmed metric preference across provider switch.
    await pool.query(
      `UPDATE abi_agent_conversation
       SET confirmed_context = $2::jsonb
       WHERE id = $1`,
      [
        convId,
        JSON.stringify({
          appliedMetricCodes: ['effective_sales'],
          preferredCurrency: 'CNY',
        }),
      ],
    );

    // 1. Tighten egress policy from controlled_aggregate -> metadata_only.
    await pool.query(
      `UPDATE abi_data_source SET egress_policy = 'metadata_only' WHERE id = $1`,
      [demo.id],
    );

    // Unconfirmed cross-provider switch must return 409.
    const unconfirmed = await submitTask(creator.accessToken, convId, {
      clientRequestId: randomUUID(),
      content: 'Summarize previous turn',
      modelId: anthropicModel.modelId,
    });
    expect(unconfirmed.status).toBe(409);

    // 2. Cross-provider switch with include_history -> outbound Anthropic HTTP body MUST strip the tightened numeric snippet!
    currentNow = new Date(currentNow.getTime() + 1_000);
    anthropicMock.setScript([{ type: 'text', text: 'Acknowledged policy.' }]);
    const t2Res = await submitTask(creator.accessToken, convId, {
      clientRequestId: randomUUID(),
      content: 'Summarize previous turn',
      modelId: anthropicModel.modelId,
      historyMode: 'include_history',
      confirmedRecipient: {
        providerId: anthropicModel.providerId,
        protocol: 'anthropic_messages',
        providerConfigVersion: 1,
      },
    });
    expect(t2Res.status).toBe(201);
    const t2TaskId = apiSuccessEnvelopeSchema(SubmitTaskResponseSchema).parse(
      await t2Res.json(),
    ).data.receipt.taskId;
    const t2RunStatus = await runner.runTask(t2TaskId);
    expect(t2RunStatus).toBe('succeeded');

    const anthropicBodyTightened = anthropicMock.getCapturedBodies()[0]!;
    expect(anthropicBodyTightened).not.toContain(secretNumericSnippet);
    expect(anthropicBodyTightened).toContain('egress policy has been tightened to metadata_only');
    // confirmed_context is still preserved when include_history is selected.
    expect(anthropicBodyTightened).toContain('effective_sales');

    // 2b. Disable the data source -> outbound body MUST strip with inactive placeholder!
    await pool.query(`UPDATE abi_data_source SET status = 'disabled' WHERE id = $1`, [demo.id]);
    currentNow = new Date(currentNow.getTime() + 1_000);
    anthropicMock.setScript([{ type: 'text', text: 'Source disabled.' }]);
    const t2bRes = await submitTask(creator.accessToken, convId, {
      clientRequestId: randomUUID(),
      content: 'Check while disabled',
      modelId: anthropicModel.modelId,
      dataSourceScope: { mode: 'none' },
      historyMode: 'include_history',
    });
    expect(t2bRes.status).toBe(201);
    const t2bTaskId = apiSuccessEnvelopeSchema(SubmitTaskResponseSchema).parse(
      await t2bRes.json(),
    ).data.receipt.taskId;
    expect(await runner.runTask(t2bTaskId)).toBe('succeeded');
    const anthropicBodyDisabled = anthropicMock.getCapturedBodies()[0]!;
    expect(anthropicBodyDisabled).not.toContain(secretNumericSnippet);
    expect(anthropicBodyDisabled).toContain('data source is inactive or unavailable');
    await pool.query(`UPDATE abi_data_source SET status = 'active' WHERE id = $1`, [demo.id]);

    // 3. Revoke user's data_source use grant:
    //    - Explicitly requesting single scope on submit must be rejected with 403 FORBIDDEN.
    //    - Sending scope=none with include_history must strip old numeric snippet with revoked placeholder!
    await pool.query(`UPDATE abi_resource_grant SET revoked_at = now() WHERE id = $1`, [grantId]);

    const revokedSubmit = await submitTask(creator.accessToken, convId, {
      clientRequestId: randomUUID(),
      content: 'Query again after revoke',
      modelId: anthropicModel.modelId,
      dataSourceScope: { mode: 'single', dataSourceId: demo.id },
    });
    expect(revokedSubmit.status).toBe(403);

    currentNow = new Date(currentNow.getTime() + 1_000);
    anthropicMock.setScript([{ type: 'text', text: 'Plain chat only.' }]);
    const t3Res = await submitTask(creator.accessToken, convId, {
      clientRequestId: randomUUID(),
      content: 'Switch to plain chat',
      modelId: anthropicModel.modelId,
      dataSourceScope: { mode: 'none' },
      historyMode: 'include_history',
    });
    expect(t3Res.status).toBe(201);
    const t3TaskId = apiSuccessEnvelopeSchema(SubmitTaskResponseSchema).parse(
      await t3Res.json(),
    ).data.receipt.taskId;
    expect(await runner.runTask(t3TaskId)).toBe('succeeded');

    const anthropicBodyRevoked = anthropicMock.getCapturedBodies()[0]!;
    expect(anthropicBodyRevoked).not.toContain(secretNumericSnippet);
    expect(anthropicBodyRevoked).toContain('access to data source is revoked or denied');

    // 4. Switch back to OpenAI with current_turn_only -> MUST clear confirmed_context atomically!
    currentNow = new Date(currentNow.getTime() + 1_000);
    openAiMock.setScript([{ type: 'text', text: 'Fresh start.' }]);
    const t4Res = await submitTask(creator.accessToken, convId, {
      clientRequestId: randomUUID(),
      content: 'Start fresh on OpenAI',
      modelId: openAiModel.modelId,
      dataSourceScope: { mode: 'none' },
      historyMode: 'current_turn_only',
      confirmedRecipient: {
        providerId: openAiModel.providerId,
        protocol: 'openai_chat_completions',
        providerConfigVersion: 1,
      },
    });
    expect(t4Res.status).toBe(201);
    const t4TaskId = apiSuccessEnvelopeSchema(SubmitTaskResponseSchema).parse(
      await t4Res.json(),
    ).data.receipt.taskId;
    expect(await runner.runTask(t4TaskId)).toBe('succeeded');

    const convAfterSwitch = await pool.query<{ confirmed_context: Record<string, unknown> }>(
      `SELECT confirmed_context FROM abi_agent_conversation WHERE id = $1`,
      [convId],
    );
    expect(convAfterSwitch.rows[0]!.confirmed_context).toEqual({});
    const openAiFreshBody = openAiMock.getCapturedBodies()[0]!;
    expect(openAiFreshBody).not.toContain(secretNumericSnippet);
    expect(openAiFreshBody).not.toContain('effective_sales');
  });

  it('redacts historical numeric turns when a referenced column tightens inherit -> masked, changes masking rule, or lacks egress_modes_applied snapshot', async () => {
    const admin = await seedUserAndLogin('admin_mask_reval', [ADMIN_ROLE_ID]);
    await ensureDataSourceUsePermission(CREATOR_ROLE_ID);
    const creator = await seedUserAndLogin('creator_mask_reval', [CREATOR_ROLE_ID]);
    const demo = (await demoSource.provision(admin.auth, TEST_META)).dataSource;
    await grantDataSourceUse(creator.auth.userId, demo.id, admin.auth.userId);
    const model = await seedModel({
      protocol: 'openai_chat_completions',
      baseUrl: `${openAiMock.baseUrl}/v1`,
      roleId: CREATOR_ROLE_ID,
      createdBy: admin.auth.userId,
    });

    const convId = await createConversation(creator.accessToken);
    const secretVal = 'SECRET_CURRENCY_VALUE_554433.22';

    openAiMock.setScript([
      {
        type: 'tool_calls',
        calls: [
          {
            id: 'call_mask_q1',
            name: 'run_readonly_query',
            arguments: {
              dataSourceId: demo.id,
              sql: MONTHLY_EFFECTIVE_SALES_SQL,
              purpose: 'Initial run before masking tightening',
              intent: 'aggregate',
            },
          },
        ],
      },
      { type: 'text', text: `Total sales was ${secretVal}.` },
    ]);

    const t1Res = await submitTask(creator.accessToken, convId, {
      clientRequestId: randomUUID(),
      content: 'Query monthly sales',
      modelId: model.modelId,
      dataSourceScope: { mode: 'single', dataSourceId: demo.id },
    });
    expect(t1Res.status).toBe(201);
    const t1TaskId = apiSuccessEnvelopeSchema(SubmitTaskResponseSchema).parse(
      await t1Res.json(),
    ).data.receipt.taskId;
    expect(await runner.runTask(t1TaskId)).toBe('succeeded');

    // Confirm egress_modes_applied snapshot was persisted.
    const snapRow = await pool.query<{ id: string; egress_modes_applied: Record<string, unknown> | null }>(
      `SELECT id, egress_modes_applied FROM abi_exploration_query_result WHERE task_id = $1 LIMIT 1`,
      [t1TaskId],
    );
    expect(snapRow.rows[0]?.egress_modes_applied).toBeTruthy();

    // 1. Tighten orders.currency from inherit -> masked (partial_mask).
    await pool.query(
      `UPDATE abi_data_source_approved_column
       SET egress_mode = 'masked', masking_rule = 'partial_mask'
       WHERE data_source_id = $1 AND table_name = 'orders' AND column_name = 'currency'`,
      [demo.id],
    );
    currentNow = new Date(currentNow.getTime() + 1_000);
    openAiMock.setScript([{ type: 'text', text: 'History checked.' }]);
    const t2Res = await submitTask(creator.accessToken, convId, {
      clientRequestId: randomUUID(),
      content: 'Repeat previous answer',
      modelId: model.modelId,
      dataSourceScope: { mode: 'none' },
      historyMode: 'include_history',
    });
    expect(t2Res.status).toBe(201);
    const t2TaskId = apiSuccessEnvelopeSchema(SubmitTaskResponseSchema).parse(
      await t2Res.json(),
    ).data.receipt.taskId;
    expect(await runner.runTask(t2TaskId)).toBe('succeeded');
    expect(openAiMock.getCapturedBodies()[0]!).not.toContain(secretVal);

    // 2. Simulate legacy row where egress_modes_applied IS NULL while column is masked -> conservative fail-closed.
    await pool.query(
      `UPDATE abi_exploration_query_result SET egress_modes_applied = NULL WHERE id = $1`,
      [snapRow.rows[0]!.id],
    );
    currentNow = new Date(currentNow.getTime() + 1_000);
    openAiMock.setScript([{ type: 'text', text: 'Legacy checked.' }]);
    const t3Res = await submitTask(creator.accessToken, convId, {
      clientRequestId: randomUUID(),
      content: 'Check legacy row',
      modelId: model.modelId,
      dataSourceScope: { mode: 'none' },
      historyMode: 'include_history',
    });
    expect(t3Res.status).toBe(201);
    const t3TaskId = apiSuccessEnvelopeSchema(SubmitTaskResponseSchema).parse(
      await t3Res.json(),
    ).data.receipt.taskId;
    expect(await runner.runTask(t3TaskId)).toBe('succeeded');
    expect(openAiMock.getCapturedBodies()[0]!).not.toContain(secretVal);
  });

  it('persists clarification superseded on new message without clarificationResponse and dismissed via API with cross-user 404', async () => {
    const admin = await seedUserAndLogin('admin_sup_dis', [ADMIN_ROLE_ID]);
    await ensureDataSourceUsePermission(CREATOR_ROLE_ID);
    const creator = await seedUserAndLogin('creator_sup_dis', [CREATOR_ROLE_ID]);
    const otherUser = await seedUserAndLogin('other_sup_dis', [CREATOR_ROLE_ID]);
    const demo = (await demoSource.provision(admin.auth, TEST_META)).dataSource;
    await grantDataSourceUse(creator.auth.userId, demo.id, admin.auth.userId);
    const model = await seedModel({
      protocol: 'openai_chat_completions',
      baseUrl: `${openAiMock.baseUrl}/v1`,
      roleId: CREATOR_ROLE_ID,
      createdBy: admin.auth.userId,
    });

    const convId = await createConversation(creator.accessToken);

    // Trigger clarification #1 -> supersede by sending normal message without clarificationResponse
    openAiMock.setScript([
      {
        type: 'tool_calls',
        calls: [
          {
            id: 'call_sup_1',
            name: 'request_clarification',
            arguments: { question: 'Q1?', ambiguityTags: ['status'], allowFreeText: true },
          },
        ],
      },
    ]);
    const c1TaskId = apiSuccessEnvelopeSchema(SubmitTaskResponseSchema).parse(
      await (
        await submitTask(creator.accessToken, convId, {
          clientRequestId: randomUUID(),
          content: 'Ask 1',
          modelId: model.modelId,
          dataSourceScope: { mode: 'single', dataSourceId: demo.id },
        })
      ).json(),
    ).data.receipt.taskId;
    expect(await runner.runTask(c1TaskId)).toBe('succeeded');
    const c1Row = await pool.query<{ id: string }>(
      `SELECT id FROM abi_exploration_clarification WHERE task_id = $1`,
      [c1TaskId],
    );
    const c1Id = c1Row.rows[0]!.id;

    currentNow = new Date(currentNow.getTime() + 1_000);
    openAiMock.setScript([{ type: 'text', text: 'New question handled.' }]);
    const newMsgTaskId = apiSuccessEnvelopeSchema(SubmitTaskResponseSchema).parse(
      await (
        await submitTask(creator.accessToken, convId, {
          clientRequestId: randomUUID(),
          content: 'Never mind, just say hi',
          modelId: model.modelId,
          dataSourceScope: { mode: 'none' },
        })
      ).json(),
    ).data.receipt.taskId;
    expect(await runner.runTask(newMsgTaskId)).toBe('succeeded');
    const c1After = await pool.query<{ status: string }>(
      `SELECT status FROM abi_exploration_clarification WHERE id = $1`,
      [c1Id],
    );
    expect(c1After.rows[0]!.status).toBe('superseded');

    // Trigger clarification #2 -> cross-user dismiss gets 404, owner dismiss transitions open -> dismissed
    currentNow = new Date(currentNow.getTime() + 1_000);
    openAiMock.setScript([
      {
        type: 'tool_calls',
        calls: [
          {
            id: 'call_dis_2',
            name: 'request_clarification',
            arguments: { question: 'Q2?', ambiguityTags: ['period'], allowFreeText: true },
          },
        ],
      },
    ]);
    const c2TaskId = apiSuccessEnvelopeSchema(SubmitTaskResponseSchema).parse(
      await (
        await submitTask(creator.accessToken, convId, {
          clientRequestId: randomUUID(),
          content: 'Ask 2',
          modelId: model.modelId,
          dataSourceScope: { mode: 'single', dataSourceId: demo.id },
        })
      ).json(),
    ).data.receipt.taskId;
    expect(await runner.runTask(c2TaskId)).toBe('succeeded');
    const c2Row = await pool.query<{ id: string }>(
      `SELECT id FROM abi_exploration_clarification WHERE task_id = $1`,
      [c2TaskId],
    );
    const c2Id = c2Row.rows[0]!.id;

    const crossRes = await fetch(
      `${baseUrl}/api/v1/conversations/${convId}/exploration/clarifications/${c2Id}/dismiss`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${otherUser.accessToken}` },
      },
    );
    expect(crossRes.status).toBe(404);

    const dismissRes = await fetch(
      `${baseUrl}/api/v1/conversations/${convId}/exploration/clarifications/${c2Id}/dismiss`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${creator.accessToken}` },
      },
    );
    expect(dismissRes.status).toBe(201);
    const c2After = await pool.query<{ status: string }>(
      `SELECT status FROM abi_exploration_clarification WHERE id = $1`,
      [c2Id],
    );
    expect(c2After.rows[0]!.status).toBe('dismissed');
  });
});
