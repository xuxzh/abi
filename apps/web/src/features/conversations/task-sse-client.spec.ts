import type { TaskSseEvent } from '@abi/shared';
import { describe, expect, it, vi } from 'vitest';
import {
  SseStreamParser,
  subscribeToTaskEvents,
} from './task-sse-client';

const CONV_ID = '11111111-1111-4111-8111-111111111111';
const TASK_ID = '22222222-2222-4222-8222-222222222222';
const OTHER_TASK_ID = '99999999-9999-4999-8999-999999999999';
const MSG_ID = '33333333-3333-4333-8333-333333333333';

function makeDeltaFrame(seq: number, delta: string, taskId = TASK_ID): string {
  return (
    `id: ${seq}\n` +
    `event: message.delta\n` +
    `data: ${JSON.stringify({
      v: 1,
      conversationId: CONV_ID,
      taskId,
      seq,
      at: '2026-12-31T15:00:00.000Z',
      payload: { messageId: MSG_ID, delta },
    })}\n\n`
  );
}

function makeTerminalFrame(seq: number): string {
  return (
    `id: ${seq}\n` +
    `event: task.succeeded\n` +
    `data: ${JSON.stringify({
      v: 1,
      conversationId: CONV_ID,
      taskId: TASK_ID,
      seq,
      at: '2026-12-31T15:00:01.000Z',
      payload: { status: 'succeeded', assistantMessageId: MSG_ID },
    })}\n\n`
  );
}

function makeByteStream(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(chunk);
      }
      controller.close();
    },
  });
}

describe('task-sse-client', () => {
  it('decodes multibyte UTF-8 characters split across arbitrary chunk boundaries', () => {
    const encoder = new TextEncoder();
    const raw = encoder.encode(makeDeltaFrame(1, '你好🚀世界'));
    // Split every 3 bytes to guarantee cutting through UTF-8 multibyte sequences.
    const parser = new SseStreamParser();
    const frames = [];
    for (let i = 0; i < raw.length; i += 3) {
      frames.push(...parser.pushChunk(raw.slice(i, i + 3)));
    }
    frames.push(...parser.flush());
    expect(frames).toHaveLength(1);
    const parsed = JSON.parse(frames[0]!.data) as { payload: { delta: string } };
    expect(parsed.payload.delta).toBe('你好🚀世界');
  });

  it('ignores malformed frames, heartbeats, wrong-task events, and duplicate seq values', async () => {
    const encoder = new TextEncoder();
    const stream = makeByteStream([
      encoder.encode(
        ': heartbeat\n\n' +
          'event: message.delta\ndata: {not-json}\n\n' +
          'event: unknown.event\ndata: {"v":1}\n\n' +
          makeDeltaFrame(1, 'hi', OTHER_TASK_ID) +
          makeDeltaFrame(2, 'first') +
          makeDeltaFrame(2, 'duplicate') +
          makeDeltaFrame(1, 'out-of-order') +
          makeTerminalFrame(3),
      ),
    ]);

    const events: TaskSseEvent[] = [];
    const onTerminal = vi.fn();

    const fetchImpl = vi.fn(async () => new Response(stream, { status: 200 })) as unknown as typeof fetch;

    subscribeToTaskEvents({
      conversationId: CONV_ID,
      taskId: TASK_ID,
      fetchImpl,
      getAccessToken: () => 'tok-1',
      getSessionGeneration: () => 1,
      onEvent: (ev) => events.push(ev),
      onTerminal,
    });

    await new Promise((r) => setTimeout(r, 30));

    expect(events.map((e) => `${e.event}:${e.seq}`)).toEqual([
      'message.delta:2',
      'task.succeeded:3',
    ]);
    expect(onTerminal).toHaveBeenCalledTimes(1);
  });

  it('refreshes once on 401 handshake and stops on 403/404 without infinite loop', async () => {
    const encoder = new TextEncoder();
    const refreshSession = vi.fn(async () => ({ accessToken: 'tok-refreshed' }));
    let calls = 0;
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls += 1;
      const url = String(input);
      expect(url).not.toContain('tok-');
      if (calls === 1) {
        return new Response('unauthorized', { status: 401 });
      }
      const headers = new Headers(init?.headers);
      expect(headers.get('Authorization')).toBe('Bearer tok-refreshed');
      return new Response(makeByteStream([encoder.encode(makeTerminalFrame(4))]), { status: 200 });
    }) as unknown as typeof fetch;

    const onTerminal = vi.fn();
    subscribeToTaskEvents({
      conversationId: CONV_ID,
      taskId: TASK_ID,
      fetchImpl,
      refreshSession,
      getAccessToken: () => 'tok-expired',
      getSessionGeneration: () => 1,
      onEvent: () => undefined,
      onTerminal,
    });

    await new Promise((r) => setTimeout(r, 30));
    expect(refreshSession).toHaveBeenCalledTimes(1);
    expect(calls).toBe(2);
    expect(onTerminal).toHaveBeenCalledTimes(1);

    // 403 stops and invokes onForbidden.
    const onForbidden = vi.fn();
    subscribeToTaskEvents({
      conversationId: CONV_ID,
      taskId: TASK_ID,
      fetchImpl: vi.fn(async () => new Response('forbidden', { status: 403 })) as unknown as typeof fetch,
      getAccessToken: () => 'tok',
      getSessionGeneration: () => 1,
      onEvent: () => undefined,
      onForbidden,
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(onForbidden).toHaveBeenCalledTimes(1);

    // 404 stops and invokes onNotFound.
    const onNotFound = vi.fn();
    subscribeToTaskEvents({
      conversationId: CONV_ID,
      taskId: TASK_ID,
      fetchImpl: vi.fn(async () => new Response('not found', { status: 404 })) as unknown as typeof fetch,
      getAccessToken: () => 'tok',
      getSessionGeneration: () => 1,
      onEvent: () => undefined,
      onNotFound,
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(onNotFound).toHaveBeenCalledTimes(1);
  });

  it('discards late events when sessionGeneration changes mid-stream', async () => {
    const encoder = new TextEncoder();
    let generation = 1;
    let streamController!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        streamController = controller;
      },
    });

    const events: TaskSseEvent[] = [];
    subscribeToTaskEvents({
      conversationId: CONV_ID,
      taskId: TASK_ID,
      fetchImpl: vi.fn(async () => new Response(stream, { status: 200 })) as unknown as typeof fetch,
      getAccessToken: () => 'tok',
      getSessionGeneration: () => generation,
      onEvent: (ev) => events.push(ev),
    });

    await new Promise((r) => setTimeout(r, 15));
    streamController.enqueue(encoder.encode(makeDeltaFrame(1, 'before-switch')));
    await new Promise((r) => setTimeout(r, 15));
    expect(events).toHaveLength(1);

    // Simulate user switch / logout incrementing sessionGeneration.
    generation = 2;
    streamController.enqueue(encoder.encode(makeDeltaFrame(2, 'stale-after-switch')));
    await new Promise((r) => setTimeout(r, 15));
    expect(events).toHaveLength(1);
  });

  it('recovers from snapshot_required by calling onSnapshotRequired and resuming from coveredEventSeq', async () => {
    const encoder = new TextEncoder();
    const seenLastEventIds: Array<string | null> = [];
    let attempt = 0;

    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      attempt += 1;
      const headers = new Headers(init?.headers);
      seenLastEventIds.push(headers.get('Last-Event-ID'));
      if (attempt === 1) {
        return new Response(
          makeByteStream([
            encoder.encode(
              'event: stream.control\ndata: {"reason":"snapshot_required"}\n\n',
            ),
          ]),
          { status: 200 },
        );
      }
      return new Response(
        makeByteStream([
          encoder.encode(makeDeltaFrame(10, 'duplicate-covered')),
          encoder.encode(makeDeltaFrame(11, '-after-snapshot')),
          encoder.encode(makeTerminalFrame(12)),
        ]),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    const events: TaskSseEvent[] = [];
    const onSnapshotRequired = vi.fn(async () => ({
      coveredEventSeq: 10,
      terminal: false,
    }));
    const onTerminal = vi.fn();

    subscribeToTaskEvents({
      conversationId: CONV_ID,
      taskId: TASK_ID,
      initialLastSeq: 2,
      fetchImpl,
      getAccessToken: () => 'tok',
      getSessionGeneration: () => 1,
      onEvent: (ev) => events.push(ev),
      onSnapshotRequired,
      onTerminal,
    });

    await new Promise((r) => setTimeout(r, 50));

    expect(onSnapshotRequired).toHaveBeenCalledTimes(1);
    expect(seenLastEventIds).toEqual(['2', '10']);
    expect(events.map((e) => `${e.event}:${e.seq}`)).toEqual([
      'message.delta:11',
      'task.succeeded:12',
    ]);
    expect(onTerminal).toHaveBeenCalledTimes(1);
  });

  it('stops subscribing immediately when onSnapshotRequired reports a terminal snapshot', async () => {
    const encoder = new TextEncoder();
    const fetchImpl = vi.fn(async () =>
      new Response(
        makeByteStream([
          encoder.encode(
            'event: stream.control\ndata: {"reason":"snapshot_required"}\n\n',
          ),
        ]),
        { status: 200 },
      ),
    ) as unknown as typeof fetch;

    const onSnapshotRequired = vi.fn(async () => ({
      coveredEventSeq: 42,
      terminal: true,
    }));

    subscribeToTaskEvents({
      conversationId: CONV_ID,
      taskId: TASK_ID,
      fetchImpl,
      getAccessToken: () => 'tok',
      getSessionGeneration: () => 1,
      onEvent: () => undefined,
      onSnapshotRequired,
    });

    await new Promise((r) => setTimeout(r, 50));

    expect(onSnapshotRequired).toHaveBeenCalledTimes(1);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('backs off 1, 2, 4, 8, 15s then falls back to 5s REST polling, supports manual reconnect and online reconcile', async () => {
    vi.useFakeTimers();
    try {
      const fetchImpl = vi.fn(async () => {
        throw new Error('offline');
      }) as unknown as typeof fetch;
      const onPollingFallback = vi.fn();
      const onReconcile = vi.fn();

      const handle = subscribeToTaskEvents({
        conversationId: CONV_ID,
        taskId: TASK_ID,
        fetchImpl,
        getAccessToken: () => 'tok',
        getSessionGeneration: () => 1,
        jitterMs: () => 0,
        onEvent: () => undefined,
        onPollingFallback,
        onReconcile,
      });

      await vi.advanceTimersByTimeAsync(0);
      expect(fetchImpl).toHaveBeenCalledTimes(1);

      for (const delay of [1_000, 2_000, 4_000, 8_000, 15_000]) {
        await vi.advanceTimersByTimeAsync(delay);
      }
      // Initial + 5 retries = 6 attempts total before polling fallback.
      expect(fetchImpl).toHaveBeenCalledTimes(6);
      expect(onPollingFallback).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(5_000);
      expect(onReconcile).toHaveBeenCalledTimes(1);

      // Browser coming back online triggers immediate reconcile + reconnect.
      window.dispatchEvent(new Event('online'));
      await vi.advanceTimersByTimeAsync(0);
      expect(onReconcile).toHaveBeenCalledTimes(2);
      expect(fetchImpl).toHaveBeenCalledTimes(7);

      // Closing clears all timers.
      handle.close();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(fetchImpl).toHaveBeenCalledTimes(7);
      expect(onReconcile).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
