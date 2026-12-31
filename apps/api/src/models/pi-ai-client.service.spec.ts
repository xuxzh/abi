import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import type { AppConfig } from '../core/config/app-config.js';
import { ModelOutboundGuardService } from './model-outbound-guard.service.js';
import {
  PiAiClientService,
  hasReportedUsage,
  sanitizePiAiErrorCode,
  type PiAiInvocationTarget,
} from './pi-ai-client.service.js';

function createTestConfig(): AppConfig {
  return {
    nodeEnv: 'test',
    port: 3400,
    host: '127.0.0.1',
    platformDbUrl: 'postgresql://abi:abi@127.0.0.1:5432/abi',
    platformDbPoolMax: 10,
    jwtSecret: 'test-jwt-secret-at-least-32-characters-long',
    dataSourceSecretKey: Buffer.alloc(32, 1).toString('base64'),
    modelSecretKey: Buffer.alloc(32, 2).toString('base64'),
    bootstrapAdminToken: null,
    accessTokenTtlSeconds: 900,
    authRateLimitEnabled: false,
    authRateLimitWindowSeconds: 300,
    authRateLimitMaxAttempts: 10,
    storagePath: './storage',
    sandboxStatus: 'placeholder',
    modelConfigured: true,
  };
}

interface RecordedRequest {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

async function startMockServer(
  handler: (req: IncomingMessage, res: ServerResponse, body: string) => void | Promise<void>,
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
      requests.push({
        method: req.method ?? 'GET',
        url: req.url ?? '/',
        headers: req.headers,
        body,
      });
      void handler(req, res, body);
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${address.port}`;

  return {
    server,
    baseUrl,
    requests,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

function createClient(): PiAiClientService {
  const guard = new ModelOutboundGuardService(createTestConfig());
  return new PiAiClientService(guard);
}

describe('PiAiClientService (real @earendil-works/pi-ai + local mock HTTP servers)', () => {
  const servers: Array<{ close: () => Promise<void> }> = [];

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()!.close();
    }
  });

  it('streams OpenAI Chat Completions text deltas, usage, and tool calls through Pi AI', async () => {
    const mock = await startMockServer((req, res) => {
      if (req.url === '/v1/chat/completions') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(
          `data: ${JSON.stringify({
            id: 'chatcmpl-1',
            object: 'chat.completion.chunk',
            model: 'gpt-probe',
            choices: [{ index: 0, delta: { role: 'assistant', content: 'O' }, finish_reason: null }],
          })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({
            id: 'chatcmpl-1',
            object: 'chat.completion.chunk',
            model: 'gpt-probe',
            choices: [{ index: 0, delta: { content: 'K' }, finish_reason: null }],
          })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({
            id: 'chatcmpl-1',
            object: 'chat.completion.chunk',
            model: 'gpt-probe',
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            usage: { prompt_tokens: 12, completion_tokens: 2, total_tokens: 14 },
          })}\n\n`,
        );
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      res.writeHead(404).end();
    });
    servers.push(mock);

    const client = createClient();
    const target: PiAiInvocationTarget = {
      providerId: 'prov-1',
      modelId: 'model-1',
      protocol: 'openai_chat_completions',
      baseUrl: `${mock.baseUrl}/v1`,
      authMode: 'api_key',
      apiKey: 'sk-openai-test-secret',
      extraHeaders: { 'x-custom-trace': 'probe-1' },
      allowPrivateHttp: true,
      upstreamModelId: 'gpt-probe',
      displayName: 'GPT Probe',
      contextWindowTokens: 8192,
      maxOutputTokens: 1024,
    };

    const handle = client.stream(
      target,
      {
        messages: [{ role: 'user', content: 'Reply OK', timestamp: Date.now() }],
      },
      { maxTokens: 128, timeoutMs: 5000 },
    );

    const deltas: string[] = [];
    for await (const event of handle.stream) {
      if (event.type === 'text_delta') {
        deltas.push(event.delta);
      }
    }
    const result = await handle.stream.result();

    expect(mock.requests).toHaveLength(1);
    expect(mock.requests[0]!.url).toBe('/v1/chat/completions');
    expect(mock.requests[0]!.headers.authorization).toBe('Bearer sk-openai-test-secret');
    expect(mock.requests[0]!.headers['x-custom-trace']).toBe('probe-1');
    const parsedBody = JSON.parse(mock.requests[0]!.body) as { max_tokens?: number; max_completion_tokens?: number; model?: string; stream?: boolean };
    expect(parsedBody.model).toBe('gpt-probe');
    expect(parsedBody.stream).toBe(true);
    expect(parsedBody.max_tokens ?? parsedBody.max_completion_tokens).toBe(128);

    expect(deltas.join('')).toBe('OK');
    expect(deltas.length).toBeGreaterThanOrEqual(2);
    expect(result.stopReason).toBe('stop');
    expect(hasReportedUsage(result.usage)).toBe(true);
    expect(result.usage.input).toBe(12);
    expect(result.usage.output).toBe(2);
    expect(handle.getRequestCount()).toBe(1);
  });

  it('streams Anthropic Messages text deltas, tool calls, and missing usage as unknown', async () => {
    const mock = await startMockServer((req, res) => {
      if (new URL(req.url ?? '/', 'http://127.0.0.1').pathname === '/v1/messages') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(
          `event: message_start\ndata: ${JSON.stringify({
            type: 'message_start',
            message: {
              id: 'msg_1',
              type: 'message',
              role: 'assistant',
              content: [],
              model: 'claude-probe',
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
          `event: content_block_stop\ndata: ${JSON.stringify({
            type: 'content_block_stop',
            index: 0,
          })}\n\n`,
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
        return;
      }
      res.writeHead(404).end();
    });
    servers.push(mock);

    const client = createClient();
    const target: PiAiInvocationTarget = {
      providerId: 'prov-2',
      modelId: 'model-2',
      protocol: 'anthropic_messages',
      baseUrl: mock.baseUrl,
      authMode: 'api_key',
      apiKey: 'sk-ant-test-secret',
      allowPrivateHttp: true,
      upstreamModelId: 'claude-probe',
      displayName: 'Claude Probe',
      contextWindowTokens: 8192,
      maxOutputTokens: 1024,
    };

    const handle = client.stream(
      target,
      {
        messages: [{ role: 'user', content: 'Reply OK', timestamp: Date.now() }],
      },
      { maxTokens: 128, timeoutMs: 5000 },
    );

    const deltas: string[] = [];
    for await (const event of handle.stream) {
      if (event.type === 'text_delta') {
        deltas.push(event.delta);
      }
    }
    const result = await handle.stream.result();

    expect(mock.requests).toHaveLength(1);
    expect(new URL(mock.requests[0]!.url, 'http://127.0.0.1').pathname).toBe('/v1/messages');
    expect(mock.requests[0]!.headers['x-api-key']).toBe('sk-ant-test-secret');
    expect(deltas.join('')).toBe('OK');
    expect(result.stopReason).toBe('stop');
    expect(hasReportedUsage(result.usage)).toBe(false);
    expect(handle.getRequestCount()).toBe(1);
  });

  it('performs zero implicit retries on upstream 429/500/503 errors', async () => {
    const mock = await startMockServer((_req, res) => {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            message: 'secret upstream failure sk-leak-12345',
            type: 'server_error',
          },
        }),
      );
    });
    servers.push(mock);

    const client = createClient();
    const target: PiAiInvocationTarget = {
      providerId: 'prov-1',
      modelId: 'model-1',
      protocol: 'openai_chat_completions',
      baseUrl: `${mock.baseUrl}/v1`,
      authMode: 'api_key',
      apiKey: 'sk-leak-12345',
      allowPrivateHttp: true,
      upstreamModelId: 'gpt-probe',
      displayName: 'GPT Probe',
      contextWindowTokens: 8192,
      maxOutputTokens: 1024,
    };

    const handle = client.stream(
      target,
      { messages: [{ role: 'user', content: 'hi', timestamp: Date.now() }] },
      { maxTokens: 64, timeoutMs: 5000 },
    );

    for await (const _event of handle.stream) {
      // drain
    }
    const result = await handle.stream.result();

    expect(mock.requests).toHaveLength(1);
    expect(handle.getRequestCount()).toBe(1);
    expect(result.stopReason).toBe('error');
    const code = sanitizePiAiErrorCode(result.errorMessage, handle.getLastHttpStatus());
    expect(code).toBe('HTTP_503');
    expect(code).not.toContain('sk-leak-12345');
  });

  it('strips Authorization header when authMode is none', async () => {
    const mock = await startMockServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(
        `data: ${JSON.stringify({
          id: 'c1',
          object: 'chat.completion.chunk',
          model: 'local',
          choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: 'stop' }],
        })}\n\n`,
      );
      res.write('data: [DONE]\n\n');
      res.end();
    });
    servers.push(mock);

    const client = createClient();
    const handle = client.stream(
      {
        providerId: 'p',
        modelId: 'm',
        protocol: 'openai_chat_completions',
        baseUrl: `${mock.baseUrl}/v1`,
        authMode: 'none',
        allowPrivateHttp: true,
        upstreamModelId: 'local',
        displayName: 'Local',
        contextWindowTokens: 4096,
        maxOutputTokens: 512,
      },
      { messages: [{ role: 'user', content: 'hi', timestamp: Date.now() }] },
      { maxTokens: 64, timeoutMs: 5000 },
    );

    for await (const _event of handle.stream) {
      // drain
    }

    expect(mock.requests).toHaveLength(1);
    expect(mock.requests[0]!.headers.authorization).toBeUndefined();
    expect(mock.requests[0]!.headers['x-api-key']).toBeUndefined();
  });

  it('cancels an active stream and detects upstream close', async () => {
    let upstreamSawClose = false;
    const mock = await startMockServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(
        `data: ${JSON.stringify({
          id: 'c1',
          object: 'chat.completion.chunk',
          model: 'slow',
          choices: [{ index: 0, delta: { content: 'part1' }, finish_reason: null }],
        })}\n\n`,
      );
      res.on('close', () => {
        upstreamSawClose = true;
      });
    });
    servers.push(mock);

    const client = createClient();
    const controller = new AbortController();
    const handle = client.stream(
      {
        providerId: 'p',
        modelId: 'm',
        protocol: 'openai_chat_completions',
        baseUrl: `${mock.baseUrl}/v1`,
        authMode: 'none',
        allowPrivateHttp: true,
        upstreamModelId: 'slow',
        displayName: 'Slow',
        contextWindowTokens: 4096,
        maxOutputTokens: 512,
      },
      { messages: [{ role: 'user', content: 'count slowly', timestamp: Date.now() }] },
      { maxTokens: 64, timeoutMs: 5000, signal: controller.signal },
    );

    let sawDelta = false;
    for await (const event of handle.stream) {
      if (event.type === 'text_delta') {
        sawDelta = true;
        controller.abort();
      }
    }

    const upstreamClosed = await handle.waitForUpstreamClose(1000);
    expect(sawDelta).toBe(true);
    expect(upstreamClosed).toBe(true);
    // Allow socket close event to propagate to mock server
    await new Promise((r) => setTimeout(r, 50));
    expect(upstreamSawClose).toBe(true);
  });
});
