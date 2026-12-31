import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startManagedM1Stack, type ManagedM1Stack } from './m1-stack.js';

const HELPER_DIR = dirname(fileURLToPath(import.meta.url));
const API_DIR = resolve(HELPER_DIR, '../../../api');

const DEMO_ENV_KEYS = [
  'DEMO_DB_HOST',
  'DEMO_DB_PORT',
  'DEMO_DB_NAME',
  'DEMO_OWNER_USER',
  'DEMO_OWNER_PASSWORD',
  'DEMO_RO_USER',
  'DEMO_RO_PASSWORD',
] as const;

export type M4MockStaticStep =
  | {
      readonly type: 'tool_calls';
      readonly calls: ReadonlyArray<{
        readonly id: string;
        readonly name: string;
        readonly arguments: Record<string, unknown>;
      }>;
      readonly inputTokens?: number;
      readonly outputTokens?: number;
      readonly beforeRespond?: () => Promise<void> | void;
    }
  | {
      readonly type: 'text';
      readonly text: string;
      readonly inputTokens?: number;
      readonly outputTokens?: number;
      readonly beforeRespond?: () => Promise<void> | void;
    };

export type M4MockStep =
  | M4MockStaticStep
  | ((ctx: {
      readonly rawBody: string;
      readonly body: Record<string, unknown>;
      readonly stepIndex: number;
      readonly capturedBodies: readonly string[];
    }) => M4MockStaticStep | Promise<M4MockStaticStep>);

export interface M4ScriptedMockServer {
  readonly baseUrl: string;
  readonly getRequestCount: () => number;
  readonly getCapturedBodies: () => readonly string[];
  readonly setScript: (steps: readonly M4MockStep[]) => void;
  readonly clearCapturedBodies: () => void;
  readonly close: () => Promise<void>;
}

export interface ManagedM4Stack extends ManagedM1Stack {
  readonly openAiMock: M4ScriptedMockServer;
  readonly anthropicMock: M4ScriptedMockServer;
  readonly modelSecretKey: string;
  readonly execDemoOwnerSql: (sql: string) => void;
}

function readJsonBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolveBody, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolveBody(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

export function extractOpenAiToolResultJson(
  capturedBodies: readonly string[],
  predicate?: (obj: Record<string, unknown>) => boolean,
): Record<string, unknown> | null {
  for (let i = capturedBodies.length - 1; i >= 0; i -= 1) {
    try {
      const parsed = JSON.parse(capturedBodies[i]!) as {
        messages?: Array<{ role?: string; content?: string }>;
      };
      const msgs = parsed.messages ?? [];
      for (let j = msgs.length - 1; j >= 0; j -= 1) {
        const msg = msgs[j];
        if (msg?.role !== 'tool' || typeof msg.content !== 'string') continue;
        const obj = JSON.parse(msg.content) as Record<string, unknown>;
        if (!predicate || predicate(obj)) return obj;
      }
    } catch {
      // ignore non-JSON tool message
    }
  }
  return null;
}

async function startScriptedOpenAiE2eServer(): Promise<M4ScriptedMockServer> {
  let requestCount = 0;
  const capturedBodies: string[] = [];
  let script: readonly M4MockStep[] = [];
  let stepIndex = 0;

  const server: Server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    if (req.method === 'GET' && pathname === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          object: 'list',
          data: [{ id: 'gpt-m4-mock', object: 'model', created: 0, owned_by: 'abi-e2e' }],
        }),
      );
      return;
    }

    if (req.method !== 'POST' || pathname !== '/v1/chat/completions') {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Not found' } }));
      return;
    }

    const rawBody = await readJsonBody(req);
    requestCount += 1;
    capturedBodies.push(rawBody);
    const body = JSON.parse(rawBody) as Record<string, unknown>;

    const currentIdx = stepIndex;
    const rawStep = script[currentIdx] ?? ({ type: 'text', text: 'Done.' } satisfies M4MockStaticStep);
    stepIndex += 1;

    const step =
      typeof rawStep === 'function'
        ? await rawStep({ rawBody, body, stepIndex: currentIdx, capturedBodies: [...capturedBodies] })
        : rawStep;

    if (step.beforeRespond) {
      await step.beforeRespond();
    }

    if (res.writableEnded || res.destroyed) return;
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    const usage = {
      prompt_tokens: step.inputTokens ?? 24,
      completion_tokens: step.outputTokens ?? 12,
      total_tokens: (step.inputTokens ?? 24) + (step.outputTokens ?? 12),
    };

    if (step.type === 'tool_calls') {
      res.write(
        `data: ${JSON.stringify({
          id: `chatcmpl-m4-${currentIdx}`,
          object: 'chat.completion.chunk',
          model: String(body.model ?? 'gpt-m4-mock'),
          choices: [
            {
              index: 0,
              delta: {
                role: 'assistant',
                tool_calls: step.calls.map((call, idx) => ({
                  index: idx,
                  id: call.id,
                  type: 'function',
                  function: {
                    name: call.name,
                    arguments: JSON.stringify(call.arguments),
                  },
                })),
              },
              finish_reason: null,
            },
          ],
        })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({
          id: `chatcmpl-m4-${currentIdx}`,
          object: 'chat.completion.chunk',
          model: String(body.model ?? 'gpt-m4-mock'),
          choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
          usage,
        })}\n\n`,
      );
    } else {
      const mid = Math.max(1, Math.floor(step.text.length / 2));
      res.write(
        `data: ${JSON.stringify({
          id: `chatcmpl-m4-${currentIdx}`,
          object: 'chat.completion.chunk',
          model: String(body.model ?? 'gpt-m4-mock'),
          choices: [
            { index: 0, delta: { role: 'assistant', content: step.text.slice(0, mid) }, finish_reason: null },
          ],
        })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({
          id: `chatcmpl-m4-${currentIdx}`,
          object: 'chat.completion.chunk',
          model: String(body.model ?? 'gpt-m4-mock'),
          choices: [
            { index: 0, delta: { content: step.text.slice(mid) }, finish_reason: 'stop' },
          ],
          usage,
        })}\n\n`,
      );
    }
    res.write('data: [DONE]\n\n');
    res.end();
  });

  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const address = server.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    getRequestCount: () => requestCount,
    getCapturedBodies: () => [...capturedBodies],
    setScript: (steps) => {
      capturedBodies.length = 0;
      script = [...steps];
      stepIndex = 0;
    },
    clearCapturedBodies: () => {
      capturedBodies.length = 0;
    },
    close: () =>
      new Promise<void>((resolveClose, reject) => {
        server.close((err) => (err ? reject(err) : resolveClose()));
      }),
  };
}

async function startScriptedAnthropicE2eServer(): Promise<M4ScriptedMockServer> {
  let requestCount = 0;
  const capturedBodies: string[] = [];
  let script: readonly M4MockStep[] = [];
  let stepIndex = 0;

  const server: Server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    if (req.method === 'GET' && pathname === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          data: [{ id: 'claude-m4-mock', display_name: 'Claude M4 Mock', type: 'model' }],
        }),
      );
      return;
    }

    if (req.method !== 'POST' || pathname !== '/v1/messages') {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Not found' } }));
      return;
    }

    const rawBody = await readJsonBody(req);
    requestCount += 1;
    capturedBodies.push(rawBody);
    const body = JSON.parse(rawBody) as Record<string, unknown>;

    const currentIdx = stepIndex;
    const rawStep = script[currentIdx] ?? ({ type: 'text', text: 'Done.' } satisfies M4MockStaticStep);
    stepIndex += 1;

    const step =
      typeof rawStep === 'function'
        ? await rawStep({ rawBody, body, stepIndex: currentIdx, capturedBodies: [...capturedBodies] })
        : rawStep;

    if (step.beforeRespond) {
      await step.beforeRespond();
    }

    if (res.writableEnded || res.destroyed) return;
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    const sendEvent = (event: string, data: Record<string, unknown>) => {
      if (res.writableEnded) return;
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    sendEvent('message_start', {
      type: 'message_start',
      message: {
        id: `msg_m4_${currentIdx}`,
        type: 'message',
        role: 'assistant',
        content: [],
        model: String(body.model ?? 'claude-m4-mock'),
        stop_reason: null,
        usage: { input_tokens: step.inputTokens ?? 24, output_tokens: 0 },
      },
    });

    if (step.type === 'tool_calls') {
      step.calls.forEach((call, idx) => {
        sendEvent('content_block_start', {
          type: 'content_block_start',
          index: idx,
          content_block: {
            type: 'tool_use',
            id: call.id,
            name: call.name,
            input: {},
          },
        });
        sendEvent('content_block_delta', {
          type: 'content_block_delta',
          index: idx,
          delta: { type: 'input_json_delta', partial_json: JSON.stringify(call.arguments) },
        });
        sendEvent('content_block_stop', { type: 'content_block_stop', index: idx });
      });
      sendEvent('message_delta', {
        type: 'message_delta',
        delta: { stop_reason: 'tool_use', stop_sequence: null },
        usage: { output_tokens: step.outputTokens ?? 12 },
      });
    } else {
      const mid = Math.max(1, Math.floor(step.text.length / 2));
      sendEvent('content_block_start', {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'text', text: '' },
      });
      sendEvent('content_block_delta', {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: step.text.slice(0, mid) },
      });
      sendEvent('content_block_delta', {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: step.text.slice(mid) },
      });
      sendEvent('content_block_stop', { type: 'content_block_stop', index: 0 });
      sendEvent('message_delta', {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn', stop_sequence: null },
        usage: { output_tokens: step.outputTokens ?? 12 },
      });
    }
    sendEvent('message_stop', { type: 'message_stop' });
    res.end();
  });

  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const address = server.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    getRequestCount: () => requestCount,
    getCapturedBodies: () => [...capturedBodies],
    setScript: (steps) => {
      capturedBodies.length = 0;
      script = [...steps];
      stepIndex = 0;
    },
    clearCapturedBodies: () => {
      capturedBodies.length = 0;
    },
    close: () =>
      new Promise<void>((resolveClose, reject) => {
        server.close((err) => (err ? reject(err) : resolveClose()));
      }),
  };
}

function runDemoOwnerSql(demoEnv: Record<string, string>, sql: string): void {
  const script = `
    import pg from 'pg';
    const client = new pg.Client({
      host: process.env.DEMO_DB_HOST,
      port: Number(process.env.DEMO_DB_PORT),
      database: process.env.DEMO_DB_NAME,
      user: process.env.DEMO_OWNER_USER,
      password: process.env.DEMO_OWNER_PASSWORD,
    });
    await client.connect();
    try {
      await client.query(process.env.ABI_E2E_DEMO_SQL);
    } finally {
      await client.end();
    }
  `;
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: API_DIR,
    env: {
      ...process.env,
      ...demoEnv,
      ABI_E2E_DEMO_SQL: sql,
    },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (res.status !== 0) {
    throw new Error(`Demo owner SQL failed: ${res.stderr.trim() || res.stdout.trim()}`);
  }
}

export async function startManagedM4Stack(
  platformDbUrl: string,
  extraEnv: Record<string, string> = {},
): Promise<ManagedM4Stack> {
  const demoEnv: Record<string, string> = {};
  const missingDemoKeys: string[] = [];
  for (const key of DEMO_ENV_KEYS) {
    const val = process.env[key]?.trim();
    if (!val) missingDemoKeys.push(key);
    else demoEnv[key] = val;
  }
  if (missingDemoKeys.length > 0) {
    throw new Error(
      `Missing Demo Source environment variables (${missingDemoKeys.join(', ')}). Run via scripts/with-ephemeral-pg.mjs.`,
    );
  }

  const openAiMock = await startScriptedOpenAiE2eServer();
  const anthropicMock = await startScriptedAnthropicE2eServer();
  const modelSecretKey = randomBytes(32).toString('base64');

  let baseStack: ManagedM1Stack;
  try {
    baseStack = await startManagedM1Stack(platformDbUrl, {
      ...demoEnv,
      MODEL_SECRET_KEY: modelSecretKey,
      ...extraEnv,
    });
  } catch (error) {
    await Promise.all([openAiMock.close(), anthropicMock.close()]);
    throw error;
  }

  return {
    ...baseStack,
    openAiMock,
    anthropicMock,
    modelSecretKey,
    execDemoOwnerSql: (sql: string) => runDemoOwnerSql(demoEnv, sql),
    async stop(): Promise<void> {
      try {
        await baseStack.stop();
      } finally {
        await Promise.all([openAiMock.close(), anthropicMock.close()]);
      }
    },
  };
}
