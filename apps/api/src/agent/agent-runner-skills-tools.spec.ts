import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { SystemClock } from '../core/clock/clock.js';
import type { AppConfig } from '../core/config/app-config.js';
import { ModelOutboundGuardService } from '../models/model-outbound-guard.service.js';
import { PiAiClientService } from '../models/pi-ai-client.service.js';
import { AgentRunnerService } from './agent-runner.service.js';
import { SkillCatalogService } from './skill-catalog.service.js';
import { ToolRegistry } from './tool-runtime.js';

const TASK_ID = '11111111-1111-4111-8111-111111111111';
const CONV_ID = '22222222-2222-4222-8222-222222222222';
const USER_ID = '33333333-3333-4333-8333-333333333333';
const MODEL_ID = '44444444-4444-4444-8444-444444444444';
const PROVIDER_ID = '55555555-5555-4555-8555-555555555555';
const REQ_ID = '66666666-6666-4666-8666-666666666666';
const ASST_MSG_ID = '77777777-7777-4777-8777-777777777777';
const USAGE_ID = '88888888-8888-4888-8888-888888888888';

function sha256(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

interface CapturedRequest {
  url: string;
  body: Record<string, unknown>;
}

const servers: Array<ReturnType<typeof createServer>> = [];
const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((s) => new Promise<void>((resolve) => s.close(() => resolve()))),
  );
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function createTempSkillCatalog(skillBody: string) {
  const dir = mkdtempSync(join(tmpdir(), 'abi-runner-skill-'));
  tempDirs.push(dir);
  const filePath = join(dir, 'structured-answer/1.0.0/SKILL.md');
  mkdirSync(join(dir, 'structured-answer/1.0.0'), { recursive: true });
  writeFileSync(filePath, skillBody, 'utf8');
  const digest = sha256(skillBody);
  writeFileSync(
    join(dir, 'manifest.json'),
    JSON.stringify({
      manifestVersion: 1,
      skills: [
        {
          id: 'structured-answer',
          version: '1.0.0',
          description: 'Structured output',
          taskTypes: ['structured_answer'],
          entry: 'structured-answer/1.0.0/SKILL.md',
          sha256: digest,
        },
      ],
    }),
    'utf8',
  );
  const catalog = new SkillCatalogService(dir);
  catalog.onModuleInit();
  return { dir, filePath, digest, catalog };
}

async function startOpenAiMock(
  handler: (req: CapturedRequest, res: ServerResponse, idx: number) => void,
) {
  const requests: CapturedRequest[] = [];
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const raw = Buffer.concat(chunks).toString('utf8');
    const captured: CapturedRequest = {
      url: req.url ?? '',
      body: raw ? (JSON.parse(raw) as Record<string, unknown>) : {},
    };
    const idx = requests.length;
    requests.push(captured);
    handler(captured, res, idx);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return { baseUrl: `http://127.0.0.1:${port}`, requests };
}

function writeOpenAiTextSse(res: ServerResponse, text: string) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const chunk = {
    id: 'chatcmpl-1',
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model: 'fake-model',
    choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }],
  };
  const endChunk = {
    id: 'chatcmpl-1',
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model: 'fake-model',
    choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  };
  res.write(`data: ${JSON.stringify(chunk)}\n\n`);
  res.write(`data: ${JSON.stringify(endChunk)}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
}

function createRunnerHarness(options: {
  baseUrl: string;
  pinnedSkill: Record<string, unknown> | null;
  skillCatalog: SkillCatalogService;
  toolRegistry: ToolRegistry;
}) {
  const savedEvents: Array<{ eventType: string; payload: Record<string, unknown> }> = [];
  const finalizedTasks: Array<Record<string, unknown>> = [];
  let toolBudgetUsed = 0;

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
            content: '/structured-answer Compare A and B',
            effectiveContent: 'Compare A and B',
            action: 'send',
          },
          config_snapshot: {
            modelId: MODEL_ID,
            providerId: PROVIDER_ID,
            providerName: 'Local Mock',
            protocol: 'openai_chat_completions',
            upstreamModelId: 'fake-model',
            displayName: 'Fake Model',
            providerConfigVersion: 1,
            modelConfigVersion: 1,
            contextWindowTokens: 8192,
            maxOutputTokens: 1024,
            currency: 'USD',
            inputPricePerMillion: null,
            outputPricePerMillion: null,
            cacheReadPricePerMillion: null,
            cacheWritePricePerMillion: null,
            skill: options.pinnedSkill,
          },
          model_calls_used: 0,
          next_event_seq: 2,
          started_at: new Date(),
        },
      ];
    }
    if (sql.includes('SELECT status, execution_id') && sql.includes('FROM abi_agent_task')) {
      return [{ status: 'running', execution_id: params[0] ? 'exec' : null }];
    }
    if (sql.includes('FROM abi_model m')) {
      return [
        {
          provider_status: 'active',
          provider_config_version: 1,
          base_url: options.baseUrl,
          auth_mode: 'none',
          allow_private_http: true,
          protocol: 'openai_chat_completions',
          model_status: 'active',
          model_config_version: 1,
          has_grant: true,
        },
      ];
    }
    if (sql.includes('model_calls_used = model_calls_used + 1')) {
      return [[{ model_calls_used: 1 }], 1];
    }
    if (sql.includes('tool_calls_used = tool_calls_used + 1')) {
      const max = Number(params[2]);
      if (toolBudgetUsed >= max) return [[], 0];
      toolBudgetUsed += 1;
      return [[{ tool_calls_used: toolBudgetUsed }], 1];
    }
    return [];
  });

  const db = {
    query,
    runInTransaction: vi.fn(
      async (
        fn: (m: { query: (sql: string, params?: unknown[]) => Promise<unknown> }) => Promise<unknown>,
      ) => {
      let seq = 2;
      const managerQuery = vi.fn(async (sql: string, params: unknown[] = []) => {
        if (sql.includes('INSERT INTO abi_agent_message')) {
          return [{ id: ASST_MSG_ID }];
        }
        if (sql.includes('next_event_seq = next_event_seq + 2')) {
          seq += 2;
          return [[{ next_event_seq: seq }], 1];
        }
        if (sql.includes('next_event_seq = next_event_seq + 1') && !sql.includes('SET status =')) {
          seq += 1;
          return [[{ next_event_seq: seq }], 1];
        }
        if (sql.includes('SET status = $3')) {
          finalizedTasks.push({
            status: params[2],
            reasonCode: params[3],
            terminationCategory: params[4],
            errorCode: params[5],
            errorMessageKey: params[6],
          });
          return [[{ next_event_seq: seq + 1, status: params[2] }], 1];
        }
        if (sql.includes('INSERT INTO abi_agent_task_event')) {
          if (sql.includes("'task.started'")) {
            savedEvents.push({ eventType: 'task.started', payload: JSON.parse(String(params[3])) });
          } else {
            savedEvents.push({ eventType: String(params[3]), payload: JSON.parse(String(params[4])) });
          }
          return [];
        }
        return [];
      });
      return fn({ query: managerQuery });
    }),
  };

  let executionIdUsed = '';
  const taskAdmission = {
    setDispatcherIfUnset: vi.fn(),
    claimTask: vi.fn(async (taskId: string, executionId: string) => {
      executionIdUsed = executionId;
      return {
        taskId,
        conversationId: CONV_ID,
        ownerUserId: USER_ID,
        clientRequestId: REQ_ID,
        executionId,
        status: 'running',
      };
    }),
  };

  const originalQuery = query.getMockImplementation()!;
  query.mockImplementation(async (sql: string, params: unknown[] = []) => {
    if (sql.includes('SELECT status, execution_id') && sql.includes('FROM abi_agent_task')) {
      return [{ status: 'running', execution_id: executionIdUsed }];
    }
    return originalQuery(sql, params);
  });

  const authorization = {
    hasPermissions: vi.fn(async () => true),
    hasResourceAccess: vi.fn(async () => true),
    getEffectivePermissions: vi.fn(async () => ['chat.use'] as const),
  };
  const secrets = {
    loadDecryptedSecret: vi.fn(async () => null),
    loadDecryptedExtraHeaders: vi.fn(async () => ({})),
  };
  const usageService = {
    recordCallStart: vi.fn(async () => USAGE_ID),
    recordCallFinish: vi.fn(async () => undefined),
  };

  const config = { nodeEnv: 'test' } as AppConfig;
  const outboundGuard = new ModelOutboundGuardService(config, async () => [
    { address: '127.0.0.1', family: 4 },
  ]);
  const piAi = new PiAiClientService(outboundGuard);

  const runner = new AgentRunnerService(
    db as any,
    taskAdmission as any,
    authorization as any,
    secrets as any,
    usageService as any,
    piAi,
    new SystemClock(),
    options.skillCatalog,
    options.toolRegistry,
    undefined,
    undefined,
    undefined,
    undefined,
    config,
  );

  return {
    runner,
    savedEvents,
    finalizedTasks,
    getToolBudgetUsed: () => toolBudgetUsed,
  };
}

describe('AgentRunnerService skills & dynamic tools', () => {
  it('injects only the verified pinned skill into the actual model request', async () => {
    const marker = 'UNIQUE_STRUCTURED_ANSWER_MARKER_V1';
    const { catalog, digest } = createTempSkillCatalog(`# Structured\n${marker}\n`);
    const mock = await startOpenAiMock((_req, res) => {
      writeOpenAiTextSse(res, 'Structured reply');
    });

    const harness = createRunnerHarness({
      baseUrl: mock.baseUrl,
      pinnedSkill: {
        id: 'structured-answer',
        version: '1.0.0',
        sha256: digest,
        entry: 'structured-answer/1.0.0/SKILL.md',
        selectionSource: 'slash_command',
      },
      skillCatalog: catalog,
      toolRegistry: new ToolRegistry(),
    });

    const status = await harness.runner.runTask(TASK_ID);
    expect(status).toBe('succeeded');
    expect(mock.requests).toHaveLength(1);
    const serialized = JSON.stringify(mock.requests[0]!.body);
    expect(serialized).toContain(marker);
    expect(serialized).toContain('Compare A and B');
  });

  it('refuses to call the model when the skill file is tampered after admission', async () => {
    const { catalog, digest, filePath } = createTempSkillCatalog('# Original\nSafe.\n');
    const mock = await startOpenAiMock((_req, res) => {
      writeOpenAiTextSse(res, 'Should never run');
    });

    // Tamper after admission.
    writeFileSync(filePath, '# Tampered\nEvil instructions.\n', 'utf8');

    const harness = createRunnerHarness({
      baseUrl: mock.baseUrl,
      pinnedSkill: {
        id: 'structured-answer',
        version: '1.0.0',
        sha256: digest,
        entry: 'structured-answer/1.0.0/SKILL.md',
        selectionSource: 'explicit_param',
      },
      skillCatalog: catalog,
      toolRegistry: new ToolRegistry(),
    });

    const status = await harness.runner.runTask(TASK_ID);
    expect(status).toBe('failed');
    expect(mock.requests).toHaveLength(0);
    expect(harness.finalizedTasks[0]).toMatchObject({
      status: 'failed',
      reasonCode: 'SKILL_INTEGRITY_FAILED',
      errorMessageKey: 'task.skillIntegrityFailed',
      terminationCategory: 'security',
    });
  });

  it('runs a test-only deterministic tool through AgentRunnerService with budget pre-deduction and sanitized events', async () => {
    const { catalog } = createTempSkillCatalog('# Original\nSafe.\n');
    const toolRegistry = new ToolRegistry();
    const echoSpy = vi.fn(async (args: { text: string }) => ({
      summary: `echoed:${args.text}`,
    }));
    toolRegistry.register(
      {
        name: 'test_echo',
        label: 'Test Echo',
        description: 'Echoes text deterministically.',
        requiredPermissions: ['chat.use'],
        isTestOnly: true,
        parametersSchema: z.object({ text: z.string().min(1) }).strict(),
        parametersJsonSchema: {
          type: 'object',
          properties: { text: { type: 'string' } },
          required: ['text'],
          additionalProperties: false,
        },
        execute: echoSpy,
      },
      { allowTestTools: true },
    );

    const mock = await startOpenAiMock((_req, res, idx) => {
      if (idx === 0) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const tcChunk = {
          id: 'chatcmpl-tc',
          object: 'chat.completion.chunk',
          created: Math.floor(Date.now() / 1000),
          model: 'fake-model',
          choices: [
            {
              index: 0,
              delta: {
                role: 'assistant',
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_abc',
                    type: 'function',
                    function: { name: 'test_echo', arguments: JSON.stringify({ text: 'secret-ping' }) },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        };
        const endChunk = {
          id: 'chatcmpl-tc',
          object: 'chat.completion.chunk',
          created: Math.floor(Date.now() / 1000),
          model: 'fake-model',
          choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        };
        res.write(`data: ${JSON.stringify(tcChunk)}\n\n`);
        res.write(`data: ${JSON.stringify(endChunk)}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      writeOpenAiTextSse(res, 'Finished after tool call');
    });

    const harness = createRunnerHarness({
      baseUrl: mock.baseUrl,
      pinnedSkill: null,
      skillCatalog: catalog,
      toolRegistry,
    });

    const status = await harness.runner.runTask(TASK_ID);
    expect(status).toBe('succeeded');
    expect(echoSpy).toHaveBeenCalledTimes(1);
    expect(harness.getToolBudgetUsed()).toBe(1);
    const toolEvents = harness.savedEvents.filter((e) => e.eventType.startsWith('tool.'));
    expect(toolEvents.map((e) => e.eventType)).toEqual(['tool.started', 'tool.completed']);
    // Raw argument must never be persisted in task events.
    expect(JSON.stringify(toolEvents)).not.toContain('secret-ping');
  });
});
