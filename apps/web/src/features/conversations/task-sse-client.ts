import {
  TASK_SSE_CONTROL_EVENT,
  TaskSseControlEventSchema,
  isTerminalTaskSseEventType,
  parseTaskSseEvent,
  type TaskSseControlReason,
  type TaskSseEvent,
} from '@abi/shared';
import { getActiveLocale } from '@/i18n';
import { refreshSessionSingleFlight } from '@/lib/http';
import { useAuthStore } from '@/stores/auth-store';

export const SSE_RECONNECT_BACKOFF_MS = [1_000, 2_000, 4_000, 8_000, 15_000] as const;
export const SSE_POLLING_FALLBACK_INTERVAL_MS = 5_000;

export interface ParsedSseFrame {
  readonly id?: string;
  readonly event: string;
  readonly data: string;
}

/**
 * Parses a raw SSE block (separated by blank line) into a structured frame.
 * Comments (lines starting with `:`) and blocks without `data:` return null.
 */
export function parseSseFrame(rawBlock: string): ParsedSseFrame | null {
  let id: string | undefined;
  let event = 'message';
  const dataLines: string[] = [];

  for (const line of rawBlock.split(/\r\n|\n|\r/)) {
    if (line.length === 0 || line.startsWith(':')) {
      continue;
    }
    const colonIdx = line.indexOf(':');
    const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
    let value = colonIdx === -1 ? '' : line.slice(colonIdx + 1);
    if (value.startsWith(' ')) {
      value = value.slice(1);
    }

    if (field === 'id') {
      if (!value.includes('\0')) {
        id = value;
      }
    } else if (field === 'event') {
      event = value;
    } else if (field === 'data') {
      dataLines.push(value);
    }
  }

  if (dataLines.length === 0) {
    return null;
  }

  return {
    ...(id !== undefined ? { id } : {}),
    event,
    data: dataLines.join('\n'),
  };
}

/**
 * Incrementally decodes UTF-8 byte chunks (preserving split multibyte sequences)
 * and emits complete SSE frames whenever a blank line delimiter arrives.
 */
export class SseStreamParser {
  private readonly decoder = new TextDecoder('utf-8', { fatal: false });
  private buffer = '';

  pushChunk(chunk: Uint8Array): ParsedSseFrame[] {
    this.buffer += this.decoder.decode(chunk, { stream: true });
    return this.drain(false);
  }

  flush(): ParsedSseFrame[] {
    this.buffer += this.decoder.decode();
    return this.drain(true);
  }

  private drain(final: boolean): ParsedSseFrame[] {
    // Normalize CRLF and lone CR to LF before splitting frame blocks.
    const normalized = this.buffer.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const frames: ParsedSseFrame[] = [];
    let startIdx = 0;

    while (true) {
      const delimiterIdx = normalized.indexOf('\n\n', startIdx);
      if (delimiterIdx === -1) {
        break;
      }
      const block = normalized.slice(startIdx, delimiterIdx);
      startIdx = delimiterIdx + 2;
      const frame = parseSseFrame(block);
      if (frame) {
        frames.push(frame);
      }
    }

    this.buffer = normalized.slice(startIdx);
    if (final && this.buffer.trim().length > 0) {
      const trailing = parseSseFrame(this.buffer);
      if (trailing) {
        frames.push(trailing);
      }
      this.buffer = '';
    }

    return frames;
  }
}

export interface TaskSseSubscriptionOptions {
  readonly conversationId: string;
  readonly taskId: string;
  readonly initialLastSeq?: number;
  readonly onEvent: (event: TaskSseEvent) => void;
  readonly onControl?: (reason: TaskSseControlReason) => void;
  readonly onTerminal?: (event: TaskSseEvent) => void;
  readonly onForbidden?: () => void;
  readonly onNotFound?: () => void;
  readonly onSecurityTerminated?: () => void;
  readonly onSnapshotRequired?: () => Promise<{
    readonly coveredEventSeq: number;
    readonly terminal: boolean;
  } | null>;
  readonly onPollingFallback?: () => void;
  readonly onReconcile?: () => void;
  readonly fetchImpl?: typeof fetch;
  readonly refreshSession?: () => Promise<{ readonly accessToken: string } | null>;
  readonly getAccessToken?: () => string | null;
  readonly getSessionGeneration?: () => number;
  readonly backoffScheduleMs?: readonly number[];
  readonly jitterMs?: () => number;
  readonly pollingFallbackMs?: number;
}

export interface TaskSseSubscriptionHandle {
  readonly subscriptionId: number;
  readonly close: () => void;
  readonly reconnect: () => void;
  readonly getLastSeq: () => number;
}

let nextSubscriptionId = 1;

export function subscribeToTaskEvents(
  options: TaskSseSubscriptionOptions,
): TaskSseSubscriptionHandle {
  const subscriptionId = nextSubscriptionId++;
  const fetchFn = options.fetchImpl ?? fetch;
  const getToken = options.getAccessToken ?? (() => useAuthStore.getState().accessToken);
  const getGeneration =
    options.getSessionGeneration ?? (() => useAuthStore.getState().sessionGeneration);
  const refreshFn =
    options.refreshSession ?? (() => refreshSessionSingleFlight({ silent: false }));
  const backoff = options.backoffScheduleMs ?? SSE_RECONNECT_BACKOFF_MS;
  const jitter = options.jitterMs ?? (() => Math.floor(Math.random() * 250));
  const pollingIntervalMs = options.pollingFallbackMs ?? SSE_POLLING_FALLBACK_INTERVAL_MS;

  const expectedGeneration = getGeneration();
  let lastSeq = Math.max(0, options.initialLastSeq ?? 0);
  let closed = false;
  let completed = false;
  let failedAttempts = 0;
  let snapshotRetries = 0;
  let authRetriedOnce = false;
  let activeController: AbortController | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let pollingTimer: ReturnType<typeof setInterval> | null = null;

  const isAlive = (): boolean => {
    if (closed || completed) return false;
    if (getGeneration() !== expectedGeneration) {
      close();
      return false;
    }
    return true;
  };

  const clearTimers = () => {
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (pollingTimer !== null) {
      clearInterval(pollingTimer);
      pollingTimer = null;
    }
  };

  const onOnline = () => {
    if (!isAlive()) return;
    options.onReconcile?.();
    reconnect();
  };

  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('online', onOnline);
  }

  const close = () => {
    if (closed) return;
    closed = true;
    clearTimers();
    activeController?.abort();
    activeController = null;
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('online', onOnline);
    }
  };

  const enterPollingFallback = () => {
    if (!isAlive()) return;
    if (pollingTimer !== null) return;
    options.onPollingFallback?.();
    pollingTimer = setInterval(() => {
      if (!isAlive()) return;
      options.onReconcile?.();
    }, pollingIntervalMs);
  };

  const scheduleReconnect = () => {
    if (!isAlive()) return;
    if (failedAttempts >= backoff.length) {
      enterPollingFallback();
      return;
    }
    const baseDelay = backoff[failedAttempts] ?? backoff[backoff.length - 1] ?? 15_000;
    failedAttempts += 1;
    const delay = Math.max(0, baseDelay + jitter());
    clearTimers();
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (!isAlive()) return;
      void connect();
    }, delay);
  };

  const handleParsedFrame = (frame: ParsedSseFrame): boolean => {
    if (!isAlive()) return false;

    if (frame.event === TASK_SSE_CONTROL_EVENT) {
      let json: unknown;
      try {
        json = JSON.parse(frame.data);
      } catch {
        return true;
      }
      const ctrl = TaskSseControlEventSchema.safeParse(json);
      if (!ctrl.success) {
        return true;
      }
      options.onControl?.(ctrl.data.reason);

      switch (ctrl.data.reason) {
        case 'auth_expired':
          if (!authRetriedOnce) {
            authRetriedOnce = true;
            void refreshFn().then((refreshed) => {
              if (!isAlive()) return;
              if (refreshed) {
                void connect(refreshed.accessToken);
              } else {
                close();
              }
            });
          } else {
            close();
          }
          return false;
        case 'forbidden':
          completed = true;
          close();
          options.onForbidden?.();
          return false;
        case 'not_found':
          completed = true;
          close();
          options.onNotFound?.();
          return false;
        case 'security_terminated':
          completed = true;
          close();
          options.onSecurityTerminated?.();
          return false;
        case 'snapshot_required': {
          if (!options.onSnapshotRequired || snapshotRetries >= 3) {
            scheduleReconnect();
            return false;
          }
          snapshotRetries += 1;
          void options
            .onSnapshotRequired()
            .then((result) => {
              if (!isAlive()) return;
              if (!result) {
                scheduleReconnect();
                return;
              }
              if (result.terminal) {
                completed = true;
                close();
                return;
              }
              lastSeq = Math.max(0, result.coveredEventSeq);
              void connect();
            })
            .catch(() => {
              if (!isAlive()) return;
              scheduleReconnect();
            });
          return false;
        }
        case 'closing':
          scheduleReconnect();
          return false;
      }
    }

    let rawJson: unknown;
    try {
      rawJson = JSON.parse(frame.data);
    } catch {
      // Ignore malformed JSON frames cleanly.
      return true;
    }

    const event = parseTaskSseEvent(frame.event, rawJson);
    if (!event) {
      return true;
    }

    // Strict scoping & deduplication by (conversationId, taskId, seq).
    if (event.conversationId !== options.conversationId || event.taskId !== options.taskId) {
      return true;
    }
    if (event.seq <= lastSeq) {
      return true;
    }
    lastSeq = event.seq;
    snapshotRetries = 0;
    options.onEvent(event);

    if (isTerminalTaskSseEventType(event.event)) {
      completed = true;
      close();
      options.onTerminal?.(event);
      return false;
    }

    return true;
  };

  const connect = async (tokenOverride?: string): Promise<void> => {
    if (!isAlive()) return;

    activeController?.abort();
    const controller = new AbortController();
    activeController = controller;

    const url = `/api/v1/conversations/${encodeURIComponent(options.conversationId)}/tasks/${encodeURIComponent(options.taskId)}/events`;
    const headers: Record<string, string> = {
      Accept: 'text/event-stream',
      'Accept-Language': getActiveLocale(),
    };
    const token = tokenOverride ?? getToken();
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
    if (lastSeq > 0) {
      headers['Last-Event-ID'] = String(lastSeq);
    }

    let response: Response;
    try {
      response = await fetchFn(url, {
        method: 'GET',
        headers,
        credentials: 'include',
        signal: controller.signal,
      });
    } catch {
      if (controller.signal.aborted || !isAlive()) {
        return;
      }
      scheduleReconnect();
      return;
    }

    if (!isAlive() || controller.signal.aborted) {
      return;
    }

    if (response.status === 401) {
      if (authRetriedOnce) {
        completed = true;
        close();
        return;
      }
      authRetriedOnce = true;
      const refreshed = await refreshFn();
      if (!isAlive()) {
        return;
      }
      if (refreshed) {
        void connect(refreshed.accessToken);
      } else {
        completed = true;
        close();
      }
      return;
    }

    if (response.status === 403) {
      completed = true;
      close();
      options.onForbidden?.();
      return;
    }

    if (response.status === 404) {
      completed = true;
      close();
      options.onNotFound?.();
      return;
    }

    if (!response.ok || !response.body) {
      scheduleReconnect();
      return;
    }

    // Successful handshake resets backoff counter and auth retry flag.
    failedAttempts = 0;
    authRetriedOnce = false;
    clearTimers();

    const parser = new SseStreamParser();
    const reader = response.body.getReader();

    try {
      while (isAlive() && !controller.signal.aborted) {
        const { done, value } = await reader.read();
        if (!isAlive() || controller.signal.aborted) {
          void reader.cancel().catch(() => undefined);
          return;
        }
        if (done) {
          const tailFrames = parser.flush();
          for (const frame of tailFrames) {
            if (!handleParsedFrame(frame)) {
              return;
            }
          }
          break;
        }
        if (value && value.byteLength > 0) {
          const frames = parser.pushChunk(value);
          for (const frame of frames) {
            if (!handleParsedFrame(frame)) {
              void reader.cancel().catch(() => undefined);
              return;
            }
          }
        }
      }
    } catch {
      if (controller.signal.aborted || !isAlive()) {
        return;
      }
    } finally {
      reader.releaseLock();
    }

    if (isAlive() && !completed) {
      scheduleReconnect();
    }
  };

  const reconnect = () => {
    if (!isAlive()) return;
    failedAttempts = 0;
    authRetriedOnce = false;
    clearTimers();
    void connect();
  };

  void connect();

  return {
    subscriptionId,
    close,
    reconnect,
    getLastSeq: () => lastSeq,
  };
}
