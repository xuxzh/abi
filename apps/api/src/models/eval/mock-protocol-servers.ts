import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface MockProtocolServer {
  readonly baseUrl: string;
  readonly getRequestCount: () => number;
  readonly getUpstreamSawClose: () => boolean;
  readonly close: () => Promise<void>;
}

async function startHttpServer(
  handler: (req: IncomingMessage, res: ServerResponse, body: string) => void,
): Promise<{
  baseUrl: string;
  getRequestCount: () => number;
  close: () => Promise<void>;
}> {
  let requestCount = 0;
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      requestCount += 1;
      handler(req, res, Buffer.concat(chunks).toString('utf8'));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    getRequestCount: () => requestCount,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

function messageContains(body: string, needle: string): boolean {
  try {
    const parsed = JSON.parse(body) as {
      messages?: Array<{ content?: string | Array<{ text?: string }> }>;
    };
    for (const msg of parsed.messages ?? []) {
      if (typeof msg.content === 'string' && msg.content.includes(needle)) {
        return true;
      }
      if (Array.isArray(msg.content)) {
        for (const part of msg.content) {
          if (typeof part.text === 'string' && part.text.includes(needle)) {
            return true;
          }
        }
      }
    }
  } catch {
    return body.includes(needle);
  }
  return false;
}

export async function startMockOpenAiServer(options?: {
  omitUsage?: boolean;
}): Promise<MockProtocolServer> {
  let upstreamSawClose = false;

  const srv = await startHttpServer((req, res, body) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    if (pathname !== '/v1/chat/completions') {
      res.writeHead(404).end();
      return;
    }

    const parsed = JSON.parse(body) as { tools?: unknown[] };
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });

    if (Array.isArray(parsed.tools) && parsed.tools.length > 0) {
      res.write(
        `data: ${JSON.stringify({
          id: 'eval-oai-tool',
          object: 'chat.completion.chunk',
          model: 'gpt-eval-mock',
          choices: [
            {
              index: 0,
              delta: {
                role: 'assistant',
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_eval_1',
                    type: 'function',
                    function: {
                      name: 'abi_eval_echo',
                      arguments: '{"value":"ok"}',
                    },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({
          id: 'eval-oai-tool',
          object: 'chat.completion.chunk',
          model: 'gpt-eval-mock',
          choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
          ...(options?.omitUsage
            ? {}
            : { usage: { prompt_tokens: 18, completion_tokens: 6, total_tokens: 24 } }),
        })}\n\n`,
      );
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    if (messageContains(body, 'numbered list')) {
      res.write(
        `data: ${JSON.stringify({
          id: 'eval-oai-cancel',
          object: 'chat.completion.chunk',
          model: 'gpt-eval-mock',
          choices: [{ index: 0, delta: { content: '1. ' }, finish_reason: null }],
        })}\n\n`,
      );
      res.on('close', () => {
        upstreamSawClose = true;
      });
      return;
    }

    res.write(
      `data: ${JSON.stringify({
        id: 'eval-oai-text',
        object: 'chat.completion.chunk',
        model: 'gpt-eval-mock',
        choices: [{ index: 0, delta: { role: 'assistant', content: 'O' }, finish_reason: null }],
      })}\n\n`,
    );
    res.write(
      `data: ${JSON.stringify({
        id: 'eval-oai-text',
        object: 'chat.completion.chunk',
        model: 'gpt-eval-mock',
        choices: [{ index: 0, delta: { content: 'K' }, finish_reason: 'stop' }],
        ...(options?.omitUsage
          ? {}
          : { usage: { prompt_tokens: 12, completion_tokens: 2, total_tokens: 14 } }),
      })}\n\n`,
    );
    res.write('data: [DONE]\n\n');
    res.end();
  });

  return {
    baseUrl: srv.baseUrl,
    getRequestCount: srv.getRequestCount,
    getUpstreamSawClose: () => upstreamSawClose,
    close: srv.close,
  };
}

export async function startMockAnthropicServer(options?: {
  omitUsage?: boolean;
}): Promise<MockProtocolServer> {
  let upstreamSawClose = false;

  const srv = await startHttpServer((req, res, body) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    if (pathname !== '/v1/messages') {
      res.writeHead(404).end();
      return;
    }

    const parsed = JSON.parse(body) as { tools?: unknown[] };
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });

    const startUsage = options?.omitUsage
      ? { input_tokens: 0, output_tokens: 0 }
      : { input_tokens: 15, output_tokens: 0 };

    res.write(
      `event: message_start\ndata: ${JSON.stringify({
        type: 'message_start',
        message: {
          id: 'msg_eval_1',
          type: 'message',
          role: 'assistant',
          content: [],
          model: 'claude-eval-mock',
          stop_reason: null,
          usage: startUsage,
        },
      })}\n\n`,
    );

    if (Array.isArray(parsed.tools) && parsed.tools.length > 0) {
      res.write(
        `event: content_block_start\ndata: ${JSON.stringify({
          type: 'content_block_start',
          index: 0,
          content_block: {
            type: 'tool_use',
            id: 'toolu_eval_1',
            name: 'abi_eval_echo',
            input: {},
          },
        })}\n\n`,
      );
      res.write(
        `event: content_block_delta\ndata: ${JSON.stringify({
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'input_json_delta', partial_json: '{"value":"ok"}' },
        })}\n\n`,
      );
      res.write(
        `event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`,
      );
      res.write(
        `event: message_delta\ndata: ${JSON.stringify({
          type: 'message_delta',
          delta: { stop_reason: 'tool_use', stop_sequence: null },
          usage: { output_tokens: options?.omitUsage ? 0 : 6 },
        })}\n\n`,
      );
      res.write(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
      res.end();
      return;
    }

    if (messageContains(body, 'numbered list')) {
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
          delta: { type: 'text_delta', text: '1. ' },
        })}\n\n`,
      );
      res.on('close', () => {
        upstreamSawClose = true;
      });
      return;
    }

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
        delta: { type: 'text_delta', text: 'O' },
      })}\n\n`,
    );
    res.write(
      `event: content_block_delta\ndata: ${JSON.stringify({
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: 'K' },
      })}\n\n`,
    );
    res.write(
      `event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`,
    );
    res.write(
      `event: message_delta\ndata: ${JSON.stringify({
        type: 'message_delta',
        delta: { stop_reason: 'end_turn', stop_sequence: null },
        usage: { output_tokens: options?.omitUsage ? 0 : 2 },
      })}\n\n`,
    );
    res.write(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
    res.end();
  });

  return {
    baseUrl: srv.baseUrl,
    getRequestCount: srv.getRequestCount,
    getUpstreamSawClose: () => upstreamSawClose,
    close: srv.close,
  };
}

export type ScriptedMockStep =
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

export interface ScriptedMockProtocolServer {
  readonly baseUrl: string;
  readonly getRequestCount: () => number;
  readonly getCapturedBodies: () => readonly string[];
  readonly setScript: (steps: readonly ScriptedMockStep[]) => void;
  readonly close: () => Promise<void>;
}

/**
 * Deterministic multi-turn OpenAI Chat Completions mock with raw HTTP body capture
 * for verifying outbound payloads across Egress Policies (ADR 0005 Q17).
 */
export async function startScriptedMockOpenAiServer(
  initialScript: readonly ScriptedMockStep[] = [],
): Promise<ScriptedMockProtocolServer> {
  const capturedBodies: string[] = [];
  let script: readonly ScriptedMockStep[] = [...initialScript];
  let stepIndex = 0;

  const srv = await startHttpServer((req, res, body) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    if (pathname !== '/v1/chat/completions') {
      res.writeHead(404).end();
      return;
    }
    capturedBodies.push(body);
    const step =
      script[stepIndex] ?? ({ type: 'text', text: 'Done.' } satisfies ScriptedMockStep);
    stepIndex += 1;

    void (async () => {
      if (step.beforeRespond) {
        await step.beforeRespond();
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const usage = {
        prompt_tokens: step.inputTokens ?? 20,
        completion_tokens: step.outputTokens ?? 10,
        total_tokens: (step.inputTokens ?? 20) + (step.outputTokens ?? 10),
      };

      if (step.type === 'tool_calls') {
        res.write(
          `data: ${JSON.stringify({
            id: `mock-oai-step-${stepIndex}`,
            object: 'chat.completion.chunk',
            created: Math.floor(Date.now() / 1000),
            model: 'gpt-eval-mock',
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
            id: `mock-oai-step-${stepIndex}`,
            object: 'chat.completion.chunk',
            created: Math.floor(Date.now() / 1000),
            model: 'gpt-eval-mock',
            choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
            usage,
          })}\n\n`,
        );
      } else {
        res.write(
          `data: ${JSON.stringify({
            id: `mock-oai-step-${stepIndex}`,
            object: 'chat.completion.chunk',
            created: Math.floor(Date.now() / 1000),
            model: 'gpt-eval-mock',
            choices: [{ index: 0, delta: { role: 'assistant', content: step.text }, finish_reason: null }],
          })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({
            id: `mock-oai-step-${stepIndex}`,
            object: 'chat.completion.chunk',
            created: Math.floor(Date.now() / 1000),
            model: 'gpt-eval-mock',
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            usage,
          })}\n\n`,
        );
      }
      res.write('data: [DONE]\n\n');
      res.end();
    })();
  });

  return {
    baseUrl: srv.baseUrl,
    getRequestCount: srv.getRequestCount,
    getCapturedBodies: () => [...capturedBodies],
    setScript: (steps) => {
      capturedBodies.length = 0;
      script = [...steps];
      stepIndex = 0;
    },
    close: srv.close,
  };
}

/**
 * Deterministic multi-turn Anthropic Messages mock with raw HTTP body capture
 * for verifying outbound payloads across Egress Policies (ADR 0005 Q17).
 */
export async function startScriptedMockAnthropicServer(
  initialScript: readonly ScriptedMockStep[] = [],
): Promise<ScriptedMockProtocolServer> {
  const capturedBodies: string[] = [];
  let script: readonly ScriptedMockStep[] = [...initialScript];
  let stepIndex = 0;

  const srv = await startHttpServer((req, res, body) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    if (pathname !== '/v1/messages') {
      res.writeHead(404).end();
      return;
    }
    capturedBodies.push(body);
    const step =
      script[stepIndex] ?? ({ type: 'text', text: 'Done.' } satisfies ScriptedMockStep);
    stepIndex += 1;

    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(
      `event: message_start\ndata: ${JSON.stringify({
        type: 'message_start',
        message: {
          id: `msg_mock_${stepIndex}`,
          type: 'message',
          role: 'assistant',
          content: [],
          model: 'claude-eval-mock',
          stop_reason: null,
          usage: { input_tokens: step.inputTokens ?? 20, output_tokens: 0 },
        },
      })}\n\n`,
    );

    if (step.type === 'tool_calls') {
      step.calls.forEach((call, idx) => {
        res.write(
          `event: content_block_start\ndata: ${JSON.stringify({
            type: 'content_block_start',
            index: idx,
            content_block: {
              type: 'tool_use',
              id: call.id,
              name: call.name,
              input: {},
            },
          })}\n\n`,
        );
        res.write(
          `event: content_block_delta\ndata: ${JSON.stringify({
            type: 'content_block_delta',
            index: idx,
            delta: { type: 'input_json_delta', partial_json: JSON.stringify(call.arguments) },
          })}\n\n`,
        );
        res.write(
          `event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: idx })}\n\n`,
        );
      });
      res.write(
        `event: message_delta\ndata: ${JSON.stringify({
          type: 'message_delta',
          delta: { stop_reason: 'tool_use', stop_sequence: null },
          usage: { output_tokens: step.outputTokens ?? 10 },
        })}\n\n`,
      );
    } else {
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
          delta: { type: 'text_delta', text: step.text },
        })}\n\n`,
      );
      res.write(
        `event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`,
      );
      res.write(
        `event: message_delta\ndata: ${JSON.stringify({
          type: 'message_delta',
          delta: { stop_reason: 'end_turn', stop_sequence: null },
          usage: { output_tokens: step.outputTokens ?? 10 },
        })}\n\n`,
      );
    }
    res.write(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
    res.end();
  });

  return {
    baseUrl: srv.baseUrl,
    getRequestCount: srv.getRequestCount,
    getCapturedBodies: () => [...capturedBodies],
    setScript: (steps) => {
      capturedBodies.length = 0;
      script = [...steps];
      stepIndex = 0;
    },
    close: srv.close,
  };
}
