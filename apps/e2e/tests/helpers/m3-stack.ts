import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { startManagedM1Stack, type ManagedM1Stack } from './m1-stack.js';

export interface MockModelServer {
  readonly baseUrl: string;
  readonly getRequestCount: () => number;
  readonly getLastRequestBody: () => Record<string, unknown> | null;
  readonly getUpstreamSawClose: () => boolean;
  readonly releaseSlowStreams: () => void;
  readonly resetMetrics: () => void;
  readonly close: () => Promise<void>;
}

export interface ManagedM3Stack extends ManagedM1Stack {
  readonly openAiMock: MockModelServer;
  readonly anthropicMock: MockModelServer;
  readonly modelSecretKey: string;
}

const MALICIOUS_MARKDOWN_REPLY = [
  'Safe heading',
  '',
  '<script>window.__xss_ran = true;</script>',
  '<img src="https://evil.invalid/html-tracker.png" onerror="window.__xss_ran = true" />',
  '',
  '![external-tracker](https://evil.invalid/md-tracker.png)',
  '',
  '[unsafe-js](javascript:window.__xss_ran=true)',
  '[safe-docs](https://example.com/docs)',
].join('\n');

const SLOW_FIRST_FRAGMENT = 'SLOW_PARTIAL_MARKER_';
const REVOKE_FIRST_FRAGMENT = 'SECRET_REVOKE_FRAGMENT_9911';

function extractAllText(body: Record<string, unknown>): string {
  const parts: string[] = [];
  if (typeof body.system === 'string') {
    parts.push(body.system);
  } else if (Array.isArray(body.system)) {
    for (const block of body.system) {
      if (block && typeof block === 'object' && 'text' in block && typeof block.text === 'string') {
        parts.push(block.text);
      }
    }
  }
  if (Array.isArray(body.messages)) {
    for (const msg of body.messages) {
      if (!msg || typeof msg !== 'object') continue;
      const content = (msg as { content?: unknown }).content;
      if (typeof content === 'string') {
        parts.push(content);
      } else if (Array.isArray(content)) {
        for (const item of content) {
          if (item && typeof item === 'object' && 'text' in item && typeof item.text === 'string') {
            parts.push(item.text);
          }
        }
      }
    }
  }
  return parts.join('\n');
}

function buildDeterministicReply(
  protocol: 'openai' | 'anthropic',
  allText: string,
  lastUserText: string,
): string {
  if (lastUserText.includes('XSS_CHECK')) {
    return MALICIOUS_MARKDOWN_REPLY;
  }
  if (lastUserText.includes('RECALL_MARKER')) {
    const match = allText.match(/MEMO_[A-Z0-9_]+/);
    return match
      ? `${protocol}:recalled:${match[0]}`
      : `${protocol}:recalled:NONE`;
  }
  if (lastUserText.includes('SKILL_CHECK')) {
    const hasStructuredSkill =
      allText.includes('structured-answer') ||
      allText.includes('结论') ||
      allText.includes('Conclusion') ||
      allText.includes('Summary');
    return `${protocol}:skill:${hasStructuredSkill ? 'active' : 'missing'}`;
  }
  const memoMatch = lastUserText.match(/MEMO_[A-Z0-9_]+/);
  if (memoMatch) {
    return `${protocol}:stored:${memoMatch[0]}`;
  }
  return `${protocol}:echo:${lastUserText.slice(0, 80)}`;
}

function extractLastUserText(body: Record<string, unknown>): string {
  if (!Array.isArray(body.messages)) return '';
  for (let i = body.messages.length - 1; i >= 0; i -= 1) {
    const msg = body.messages[i];
    if (!msg || typeof msg !== 'object') continue;
    const role = (msg as { role?: unknown }).role;
    if (role !== 'user') continue;
    const content = (msg as { content?: unknown }).content;
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
      const texts: string[] = [];
      for (const item of content) {
        if (item && typeof item === 'object' && 'text' in item && typeof item.text === 'string') {
          texts.push(item.text);
        }
      }
      return texts.join('');
    }
  }
  return '';
}

function readJsonBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

export async function startMockOpenAiE2eServer(): Promise<MockModelServer> {
  let requestCount = 0;
  let lastRequestBody: Record<string, unknown> | null = null;
  let upstreamSawClose = false;
  const pendingReleases = new Set<() => void>();

  const server: Server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    if (req.method === 'GET' && pathname === '/v1/models') {
      requestCount += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          object: 'list',
          data: [{ id: 'gpt-e2e-mock', object: 'model', created: 0, owned_by: 'abi-e2e' }],
        }),
      );
      return;
    }

    if (req.method !== 'POST' || pathname !== '/v1/chat/completions') {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Not found' } }));
      return;
    }

    const raw = await readJsonBody(req);
    requestCount += 1;
    let parsed: Record<string, unknown> = {};
    try {
      parsed = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Invalid JSON' } }));
      return;
    }
    lastRequestBody = parsed;

    const allText = extractAllText(parsed);
    const lastUserText = extractLastUserText(parsed);

    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });

    const writeChunk = (content: string, finishReason: string | null, withUsage = false) => {
      if (res.writableEnded) return;
      res.write(
        `data: ${JSON.stringify({
          id: 'chatcmpl-e2e',
          object: 'chat.completion.chunk',
          model: String(parsed.model ?? 'gpt-e2e-mock'),
          choices: [
            {
              index: 0,
              delta: content ? { content } : {},
              finish_reason: finishReason,
            },
          ],
          ...(withUsage
            ? { usage: { prompt_tokens: 20, completion_tokens: 12, total_tokens: 32 } }
            : {}),
        })}\n\n`,
      );
    };

    const isSlow = lastUserText.includes('SLOW_STREAM');
    const isRevoke = lastUserText.includes('REVOKE_STREAM');
    if (isSlow || isRevoke) {
      const marker = isRevoke ? REVOKE_FIRST_FRAGMENT : `${SLOW_FIRST_FRAGMENT}START`;
      writeChunk(marker, null);

      const finish = () => {
        pendingReleases.delete(finish);
        if (res.writableEnded) return;
        writeChunk(isRevoke ? '_TAIL' : '_COMPLETE', 'stop', true);
        res.write('data: [DONE]\n\n');
        res.end();
      };
      pendingReleases.add(finish);

      const timer = setTimeout(finish, isRevoke ? 12_000 : 8_000);
      res.on('close', () => {
        clearTimeout(timer);
        pendingReleases.delete(finish);
        if (!res.writableEnded) {
          upstreamSawClose = true;
        }
      });
      return;
    }

    const reply = buildDeterministicReply('openai', allText, lastUserText);
    const mid = Math.max(1, Math.floor(reply.length / 2));
    writeChunk(reply.slice(0, mid), null);
    writeChunk(reply.slice(mid), 'stop', true);
    res.write('data: [DONE]\n\n');
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    getRequestCount: () => requestCount,
    getLastRequestBody: () => lastRequestBody,
    getUpstreamSawClose: () => upstreamSawClose,
    releaseSlowStreams: () => {
      for (const fn of [...pendingReleases]) fn();
    },
    resetMetrics: () => {
      requestCount = 0;
      lastRequestBody = null;
      upstreamSawClose = false;
    },
    close: () => {
      for (const fn of [...pendingReleases]) fn();
      return new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}

export async function startMockAnthropicE2eServer(): Promise<MockModelServer> {
  let requestCount = 0;
  let lastRequestBody: Record<string, unknown> | null = null;
  let upstreamSawClose = false;
  const pendingReleases = new Set<() => void>();

  const server: Server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    if (req.method === 'GET' && pathname === '/v1/models') {
      requestCount += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          data: [{ id: 'claude-e2e-mock', display_name: 'Claude E2E Mock', type: 'model' }],
        }),
      );
      return;
    }

    if (req.method !== 'POST' || pathname !== '/v1/messages') {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Not found' } }));
      return;
    }

    const raw = await readJsonBody(req);
    requestCount += 1;
    let parsed: Record<string, unknown> = {};
    try {
      parsed = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Invalid JSON' } }));
      return;
    }
    lastRequestBody = parsed;

    const allText = extractAllText(parsed);
    const lastUserText = extractLastUserText(parsed);

    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });

    const sendEvent = (event: string, data: Record<string, unknown>) => {
      if (res.writableEnded) return;
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    sendEvent('message_start', {
      type: 'message_start',
      message: {
        id: 'msg_e2e_1',
        type: 'message',
        role: 'assistant',
        content: [],
        model: String(parsed.model ?? 'claude-e2e-mock'),
        stop_reason: null,
        usage: { input_tokens: 18, output_tokens: 0 },
      },
    });
    sendEvent('content_block_start', {
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'text', text: '' },
    });

    const isSlow = lastUserText.includes('SLOW_STREAM');
    if (isSlow) {
      sendEvent('content_block_delta', {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: `${SLOW_FIRST_FRAGMENT}ANTHROPIC` },
      });

      const finish = () => {
        pendingReleases.delete(finish);
        if (res.writableEnded) return;
        sendEvent('content_block_delta', {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: '_COMPLETE' },
        });
        sendEvent('content_block_stop', { type: 'content_block_stop', index: 0 });
        sendEvent('message_delta', {
          type: 'message_delta',
          delta: { stop_reason: 'end_turn', stop_sequence: null },
          usage: { output_tokens: 10 },
        });
        sendEvent('message_stop', { type: 'message_stop' });
        res.end();
      };
      pendingReleases.add(finish);

      const timer = setTimeout(finish, 8_000);
      res.on('close', () => {
        clearTimeout(timer);
        pendingReleases.delete(finish);
        if (!res.writableEnded) {
          upstreamSawClose = true;
        }
      });
      return;
    }

    const reply = buildDeterministicReply('anthropic', allText, lastUserText);
    const mid = Math.max(1, Math.floor(reply.length / 2));
    sendEvent('content_block_delta', {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'text_delta', text: reply.slice(0, mid) },
    });
    sendEvent('content_block_delta', {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'text_delta', text: reply.slice(mid) },
    });
    sendEvent('content_block_stop', { type: 'content_block_stop', index: 0 });
    sendEvent('message_delta', {
      type: 'message_delta',
      delta: { stop_reason: 'end_turn', stop_sequence: null },
      usage: { output_tokens: 10 },
    });
    sendEvent('message_stop', { type: 'message_stop' });
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    getRequestCount: () => requestCount,
    getLastRequestBody: () => lastRequestBody,
    getUpstreamSawClose: () => upstreamSawClose,
    releaseSlowStreams: () => {
      for (const fn of [...pendingReleases]) fn();
    },
    resetMetrics: () => {
      requestCount = 0;
      lastRequestBody = null;
      upstreamSawClose = false;
    },
    close: () => {
      for (const fn of [...pendingReleases]) fn();
      return new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}

export async function startManagedM3Stack(
  dbUrl: string,
  extraEnv: Record<string, string> = {},
): Promise<ManagedM3Stack> {
  const openAiMock = await startMockOpenAiE2eServer();
  const anthropicMock = await startMockAnthropicE2eServer();
  const modelSecretKey = randomBytes(32).toString('base64');

  let baseStack: ManagedM1Stack;
  try {
    baseStack = await startManagedM1Stack(dbUrl, {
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
    async stop(): Promise<void> {
      try {
        await baseStack.stop();
      } finally {
        await Promise.all([openAiMock.close(), anthropicMock.close()]);
      }
    },
  };
}
