import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../core/config/app-config.js';
import { SystemClock } from '../core/clock/clock.js';
import { ModelOutboundGuardService } from '../models/model-outbound-guard.service.js';
import { PiAiClientService } from '../models/pi-ai-client.service.js';
import { AgentRunnerService } from './agent-runner.service.js';

const TASK_ID = '11111111-1111-4111-8111-111111111111';
const CONV_ID = '22222222-2222-4222-8222-222222222222';
const USER_ID = '33333333-3333-4333-8333-333333333333';
const MODEL_ID = '44444444-4444-4444-8444-444444444444';
const PROVIDER_ID = '55555555-5555-4555-8555-555555555555';
const REQ_ID = '66666666-6666-4666-8666-666666666666';
const ASST_MSG_ID = '77777777-7777-4777-8777-777777777777';
const USAGE_ID = '88888888-8888-4888-8888-888888888888';

interface CapturedRequest {
  url: string;
  headers: IncomingMessage['headers'];
  body: Record<string, unknown>;
}

const servers: Array<ReturnType<typeof createServer>> = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
    ),
  );
});

async function startMockServer(
  handler: (req: CapturedRequest, res: ServerResponse) => void,
): Promise<{ baseUrl: string; requests: CapturedRequest[] }> {
  const requests: CapturedRequest[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const raw = Buffer.concat(chunks).toString('utf8');
    let body: Record<string, unknown> = {};
    try {
      body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    } catch {
      body = {};
    }
    const captured: CapturedRequest = {
      url: req.url ?? '',
      headers: req.headers,
      body,
    };
    requests.push(captured);
    handler(captured, res);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return { baseUrl: `http://127.0.0.1:${port}`, requests };
}

function createHarness(options: {
  protocol: 'openai_chat_completions' | 'anthropic_messages';
  baseUrl: string;
  claimed?: boolean;
  hasChatUse?: boolean;
  liveProviderConfigVersion?: number;
  liveModelConfigVersion?: number;
  hasGrant?: boolean;
  reserveBudget?: boolean;
  userContent?: string;
}) {
  const savedMessages: Array<{ status: string; content: string }> = [];
  const savedEvents: Array<{ eventType: string; payload: Record<string, unknown> }> = [];
  const finalizedTasks: Array<Record<string, unknown>> = [];
  const usageStarts: Array<Record<string, unknown>> = [];
  const usageFinishes: Array<Record<string, unknown>> = [];

  const query = vi.fn(async (sql: string, params: unknown[] = []) => {
    if (sql.includes('FROM abi_agent_task') && sql.includes('input_snapshot')) {
      return [
        {
          id: TASK_ID,
          conversation_id: CONV_ID,
          owner_user_id: USER_ID,
          client_request_id: REQ_ID,
          status: 'running',
          execution_id: params[1],
          input_snapshot: {
            content: options.userContent ?? 'Explain what a KPI is.',
            action: 'send',
          },
          config_snapshot: {
            modelId: MODEL_ID,
            providerId: PROVIDER_ID,
            providerName: 'Local Mock',
            protocol: options.protocol,
            upstreamModelId: 'mock-model-v1',
            displayName: 'Mock Model',
            providerConfigVersion: 1,
            modelConfigVersion: 1,
            contextWindowTokens: 16384,
            maxOutputTokens: 8192,
            currency: 'USD',
            inputPricePerMillion: '1.000000',
            outputPricePerMillion: '2.000000',
            cacheReadPricePerMillion: null,
            cacheWritePricePerMillion: null,
          },
          model_calls_used: 0,
          next_event_seq: 2,
          started_at: new Date(),
        },
      ];
    }
    if (sql.includes('INSERT INTO abi_agent_message')) {
      return [{ id: ASST_MSG_ID }];
    }
    if (sql.includes('SET assistant_message_id =')) {
      return [[{ next_event_seq: 4 }], 1];
    }
    if (sql.includes('INSERT INTO abi_agent_task_event')) {
      if (params.length >= 6 && typeof params[4] === 'string') {
        savedEvents.push({
          eventType: String(params[3]),
          payload: JSON.parse(params[4]) as Record<string, unknown>,
        });
      }
      return [];
    }
    if (sql.includes('SELECT status, execution_id') && sql.includes('FROM abi_agent_task')) {
      return [{ status: 'running', execution_id: 'exec-ok' }];
    }
    if (sql.includes('FROM abi_model m') && sql.includes('has_grant')) {
      return [
        {
          provider_status: 'active',
          provider_config_version: options.liveProviderConfigVersion ?? 1,
          base_url: options.baseUrl,
          auth_mode: 'api_key',
          allow_private_http: true,
          protocol: options.protocol,
          model_status: 'active',
          model_config_version: options.liveModelConfigVersion ?? 1,
          has_grant: options.hasGrant ?? true,
        },
      ];
    }
    if (sql.includes('SET model_calls_used = model_calls_used + 1')) {
      return options.reserveBudget === false ? [[], 0] : [[{ model_calls_used: 1 }], 1];
    }
    if (sql.includes('SET status = $3') && sql.includes('last_error_code = $6')) {
      finalizedTasks.push({
        status: params[2],
        reasonCode: params[3],
        terminationCategory: params[4],
        errorCode: params[5],
        errorMessageKey: params[6],
      });
      return [[{ next_event_seq: 5, status: params[2] }], 1];
    }
    if (sql.includes('UPDATE abi_agent_message')) {
      savedMessages.push({
        status: String(params[1]),
        content: String(params[2]),
      });
      return [];
    }
    return [];
  });

  const db = {
    query,
    runInTransaction: async <T>(fn: (manager: { query: typeof query }) => Promise<T>) =>
      fn({ query }),
  };

  let capturedExecutionId = '';
  const taskAdmission = {
    claimTask: vi.fn(async (_taskId: string, executionId: string) => {
      if (options.claimed === false) return null;
      capturedExecutionId = executionId;
      return {
        taskId: TASK_ID,
        conversationId: CONV_ID,
        ownerUserId: USER_ID,
        clientRequestId: REQ_ID,
        executionId,
        status: 'running' as const,
      };
    }),
  };

  // Keep executionId check matching the claimed executionId.
  const originalQuery = query.getMockImplementation()!;
  query.mockImplementation(async (sql: string, params: unknown[] = []) => {
    if (sql.includes('SELECT status, execution_id') && sql.includes('FROM abi_agent_task')) {
      return [{ status: 'running', execution_id: capturedExecutionId }];
    }
    return originalQuery(sql, params);
  });

  const authorization = {
    hasPermissions: vi.fn(async () => options.hasChatUse ?? true),
    hasResourceAccess: vi.fn(async () => true),
    getEffectivePermissions: vi.fn(async () =>
      (options.hasChatUse ?? true) ? (['chat.use'] as const) : ([] as const),
    ),
  };

  const secrets = {
    loadDecryptedSecret: vi.fn(async () => 'sk-test-secret-do-not-leak'),
    loadDecryptedExtraHeaders: vi.fn(async () => ({})),
  };

  const usageService = {
    recordCallStart: vi.fn(async (input: Record<string, unknown>) => {
      usageStarts.push(input);
      return USAGE_ID;
    }),
    recordCallFinish: vi.fn(async (_id: string, input: Record<string, unknown>) => {
      usageFinishes.push(input);
    }),
  };

  const config = {
    nodeEnv: 'test',
  } as AppConfig;

  const outboundGuard = new ModelOutboundGuardService(config, async () => [
    { address: '127.0.0.1', family: 4 },
  ]);
  const piAi = new PiAiClientService(outboundGuard);

  const runner = new AgentRunnerService(
    db as never,
    taskAdmission as never,
    authorization as never,
    secrets as never,
    usageService as never,
    piAi,
    new SystemClock(),
  );

  return {
    runner,
    taskAdmission,
    savedMessages,
    savedEvents,
    finalizedTasks,
    usageStarts,
    usageFinishes,
  };
}

describe('AgentRunnerService (real pi-agent-core + local dual-protocol HTTP)', () => {
  it('never enters Pi Agent or makes outbound requests when task is unclaimed', async () => {
    const server = await startMockServer((_req, res) => {
      res.writeHead(200).end();
    });
    const harness = createHarness({
      protocol: 'openai_chat_completions',
      baseUrl: server.baseUrl,
      claimed: false,
    });

    const result = await harness.runner.runTask(TASK_ID);
    expect(result).toBeNull();
    expect(server.requests).toHaveLength(0);
    expect(harness.usageStarts).toHaveLength(0);
  });

  it('executes OpenAI Chat Completions via Pi Agent with zero tools, capped max_tokens, and records chat usage', async () => {
    const server = await startMockServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const chunks = [
        {
          id: 'chatcmpl-1',
          object: 'chat.completion.chunk',
          created: 1,
          model: 'mock-model-v1',
          choices: [{ index: 0, delta: { role: 'assistant', content: 'KPI stands for ' }, finish_reason: null }],
        },
        {
          id: 'chatcmpl-1',
          object: 'chat.completion.chunk',
          created: 1,
          model: 'mock-model-v1',
          choices: [{ index: 0, delta: { content: 'Key Performance Indicator.' }, finish_reason: 'stop' }],
        },
        {
          id: 'chatcmpl-1',
          object: 'chat.completion.chunk',
          created: 1,
          model: 'mock-model-v1',
          choices: [],
          usage: { prompt_tokens: 42, completion_tokens: 18, total_tokens: 60 },
        },
      ];
      for (const chunk of chunks) {
        res.write(`data: ${JSON.stringify(chunk)}\n\n`);
      }
      res.write('data: [DONE]\n\n');
      res.end();
    });

    const harness = createHarness({
      protocol: 'openai_chat_completions',
      baseUrl: `${server.baseUrl}/v1`,
    });

    const status = await harness.runner.runTask(TASK_ID);
    expect(status).toBe('succeeded');
    expect(server.requests).toHaveLength(1);

    const body = server.requests[0]!.body;
    expect(body['tools']).toBeUndefined();
    expect(Number(body['max_tokens'] ?? body['max_completion_tokens'] ?? 0)).toBeLessThanOrEqual(4096);
    const messagesText = JSON.stringify(body['messages']);
    expect(messagesText).toContain('no data sources');
    expect(messagesText).toContain('Explain what a KPI is.');

    expect(harness.usageStarts).toHaveLength(1);
    expect(harness.usageStarts[0]?.['purpose']).toBe('chat');
    expect(harness.usageFinishes[0]?.['usageAvailable']).toBe(true);
    expect(harness.usageFinishes[0]?.['inputTokens']).toBe(42);
    expect(harness.usageFinishes[0]?.['outputTokens']).toBe(18);
    expect(harness.savedMessages.at(-1)).toEqual({
      status: 'completed',
      content: 'KPI stands for Key Performance Indicator.',
    });
  });

  it('executes Anthropic Messages via Pi Agent, strips thinking blocks, and keeps unknown usage as null', async () => {
    const server = await startMockServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const events = [
        ['message_start', { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'mock-model-v1', content: [], stop_reason: null, usage: { input_tokens: 0, output_tokens: 0 } } }],
        ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } }],
        ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'INTERNAL_SECRET_REASONING' } }],
        ['content_block_stop', { type: 'content_block_stop', index: 0 }],
        ['content_block_start', { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } }],
        ['content_block_delta', { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Safe Anthropic answer.' } }],
        ['content_block_stop', { type: 'content_block_stop', index: 1 }],
        ['message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 0 } }],
        ['message_stop', { type: 'message_stop' }],
      ] as const;
      for (const [name, data] of events) {
        res.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
      }
      res.end();
    });

    const harness = createHarness({
      protocol: 'anthropic_messages',
      baseUrl: server.baseUrl,
    });

    const status = await harness.runner.runTask(TASK_ID);
    expect(status).toBe('succeeded');
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]!.body['tools']).toBeUndefined();
    expect(server.requests[0]!.body['max_tokens']).toBe(4096);

    const saved = harness.savedMessages.at(-1);
    expect(saved?.status).toBe('completed');
    expect(saved?.content).toBe('Safe Anthropic answer.');
    expect(saved?.content).not.toContain('INTERNAL_SECRET_REASONING');

    // Unknown usage must remain null (usageAvailable = false), never coerced to 0.
    expect(harness.usageFinishes[0]?.['usageAvailable']).toBe(false);
    expect(harness.usageFinishes[0]?.['inputTokens']).toBeNull();
    expect(harness.usageFinishes[0]?.['outputTokens']).toBeNull();
  });

  it('blocks outbound call and hides message when model grant is revoked before call', async () => {
    const server = await startMockServer((_req, res) => {
      res.writeHead(200).end();
    });
    const harness = createHarness({
      protocol: 'openai_chat_completions',
      baseUrl: `${server.baseUrl}/v1`,
      hasGrant: false,
    });

    const status = await harness.runner.runTask(TASK_ID);
    expect(status).toBe('failed');
    expect(server.requests).toHaveLength(0);
    expect(harness.finalizedTasks[0]?.['terminationCategory']).toBe('security');
    expect(harness.finalizedTasks[0]?.['errorCode']).toBe('MODEL_ACCESS_REVOKED');
    expect(harness.savedMessages.at(-1)).toEqual({ status: 'hidden', content: '' });
  });

  it('blocks outbound call when provider config version drifted', async () => {
    const server = await startMockServer((_req, res) => {
      res.writeHead(200).end();
    });
    const harness = createHarness({
      protocol: 'openai_chat_completions',
      baseUrl: `${server.baseUrl}/v1`,
      liveProviderConfigVersion: 2,
    });

    const status = await harness.runner.runTask(TASK_ID);
    expect(status).toBe('failed');
    expect(server.requests).toHaveLength(0);
    expect(harness.finalizedTasks[0]?.['terminationCategory']).toBe('security');
    expect(harness.finalizedTasks[0]?.['errorCode']).toBe('PROVIDER_CONFIG_CHANGED');
  });

  it('blocks outbound call when model call budget is exhausted', async () => {
    const server = await startMockServer((_req, res) => {
      res.writeHead(200).end();
    });
    const harness = createHarness({
      protocol: 'openai_chat_completions',
      baseUrl: `${server.baseUrl}/v1`,
      reserveBudget: false,
    });

    const status = await harness.runner.runTask(TASK_ID);
    expect(status).toBe('failed');
    expect(server.requests).toHaveLength(0);
    expect(harness.finalizedTasks[0]?.['errorCode']).toBe('MODEL_CALL_BUDGET_EXCEEDED');
  });

  it('does not implicitly retry on upstream 500 and redacts raw error/secrets', async () => {
    const server = await startMockServer((_req, res) => {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: { message: 'Upstream boom sk-test-secret-do-not-leak raw trace' },
        }),
      );
    });
    const harness = createHarness({
      protocol: 'openai_chat_completions',
      baseUrl: `${server.baseUrl}/v1`,
    });

    const status = await harness.runner.runTask(TASK_ID);
    expect(status).toBe('failed');
    expect(server.requests).toHaveLength(1);
    expect(harness.finalizedTasks[0]?.['errorCode']).toBe('HTTP_500');
    const serialized = JSON.stringify({
      finalizedTasks: harness.finalizedTasks,
      savedMessages: harness.savedMessages,
      savedEvents: harness.savedEvents,
    });
    expect(serialized).not.toContain('sk-test-secret-do-not-leak');
    expect(serialized).not.toContain('Upstream boom');
  });

  it('supports cooperative AbortSignal cancellation', async () => {
    const server = await startMockServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      // Keep stream open until aborted.
      res.write(': waiting\n\n');
    });
    const harness = createHarness({
      protocol: 'openai_chat_completions',
      baseUrl: `${server.baseUrl}/v1`,
    });

    const controller = new AbortController();
    const promise = harness.runner.runTask(TASK_ID, { signal: controller.signal });
    setTimeout(() => controller.abort(), 50);

    const status = await promise;
    expect(status).toBe('cancelled');
    expect(harness.finalizedTasks[0]?.['terminationCategory']).toBe('user_cancel');
  });
});
