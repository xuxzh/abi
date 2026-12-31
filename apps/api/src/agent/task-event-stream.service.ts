import {
  TASK_SSE_BUFFER_MAX_BYTES,
  TASK_SSE_BUFFER_MAX_ITEMS,
  TASK_SSE_BUFFER_RETENTION_MS,
  TASK_SSE_CONTROL_EVENT,
  TASK_SSE_EVENT_VERSION,
  TASK_SSE_HEARTBEAT_INTERVAL_MS,
  isTerminalTaskSseEventType,
  isTerminalTaskStatus,
  parseTaskSseEvent,
  type TaskMessageRole,
  type TaskMessageStatus,
  type TaskSnapshotResponse,
  type TaskSseControlReason,
  type TaskSseEvent,
  type TaskStatus,
  type TaskTerminationCategory,
} from '@abi/shared';
import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { CLOCK, type Clock } from '../core/clock/clock.js';
import { PlatformDatabaseService } from '../core/database/platform-database.service.js';
import type { MutationAuditMeta } from '../core/http/mutation-meta.js';
import {
  SecurityInvalidationService,
  type SecurityInvalidationEvent,
} from '../core/runtime/security-invalidation.service.js';
import { AuthorizationService } from '../identity/authorization.service.js';
import type { AuthContext } from '../identity/auth-context.js';
import { SessionService } from '../identity/session.service.js';
import { AuditWriteService } from '../system/audit/audit-write.service.js';

const FORBIDDEN_QUERY_CREDENTIAL_PARAMS = [
  'token',
  'access_token',
  'accesstoken',
  'authorization',
  'bearer',
  'api_key',
  'apikey',
  'password',
  'secret',
] as const;

const DEFAULT_REVALIDATE_INTERVAL_MS = 5_000;

interface BufferedEvent {
  readonly seq: number;
  readonly event: TaskSseEvent;
  readonly serialized: string;
  readonly byteLength: number;
}

interface TaskStreamState {
  readonly taskId: string;
  readonly conversationId: string;
  lastSeq: number;
  evictedUpToSeq: number;
  terminal: boolean;
  securityTerminated: boolean;
  buffer: BufferedEvent[];
  bufferBytes: number;
  evictTimer?: NodeJS.Timeout;
  subscribers: Set<SubscriberEntry>;
}

interface SubscriberEntry {
  readonly userId: string;
  readonly sessionId: string;
  readonly conversationId: string;
  readonly taskId: string;
  readonly res: Response;
  lastSentSeq: number;
  closed: boolean;
  revalidating: boolean;
  heartbeatTimer?: NodeJS.Timeout;
  revalidateTimer?: NodeJS.Timeout;
  tokenExpiryTimer?: NodeJS.Timeout;
  cleanup?: () => void;
}

interface TaskOwnershipRow {
  id: string;
  conversation_id: string;
  owner_user_id: string;
  status: TaskStatus;
  termination_category: TaskTerminationCategory | null;
  covered_event_seq: number | string | null;
}

interface TaskSnapshotRow {
  id: string;
  conversation_id: string;
  owner_user_id: string;
  status: TaskStatus;
  reason_code: string | null;
  termination_category: TaskTerminationCategory | null;
  next_event_seq: number | string;
  model_calls_used: number | string;
  tool_calls_used: number | string;
  last_error_code: string | null;
  last_error_message_key: string | null;
  accepted_at: Date | string;
  started_at: Date | string | null;
  finished_at: Date | string | null;
  message_id: string | null;
  message_role: TaskMessageRole | null;
  message_status: TaskMessageStatus | null;
  message_content: string | null;
  covered_event_seq: number | string | null;
  message_created_at: Date | string | null;
  message_updated_at: Date | string | null;
}

interface PersistedTaskEventRow {
  seq: number | string;
  event_type: string;
  payload: Record<string, unknown>;
  created_at: Date | string;
}

function toIsoString(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function formatSseFrame(eventName: string, data: unknown, id?: number): string {
  const lines: string[] = [];
  if (typeof id === 'number' && Number.isInteger(id) && id > 0) {
    lines.push(`id: ${id}`);
  }
  lines.push(`event: ${eventName}`);
  lines.push(`data: ${JSON.stringify(data)}`);
  return `${lines.join('\n')}\n\n`;
}

export function assertNoCredentialInQuery(query: Record<string, unknown> | undefined): void {
  if (!query) return;
  for (const key of Object.keys(query)) {
    if (FORBIDDEN_QUERY_CREDENTIAL_PARAMS.includes(key.toLowerCase() as (typeof FORBIDDEN_QUERY_CREDENTIAL_PARAMS)[number])) {
      throw new BadRequestException({
        errorCode: 'VALIDATION_ERROR',
        messageKey: 'task.credentialsInUrlForbidden',
      });
    }
  }
}

export function parseLastEventIdHeader(rawHeader: string | string[] | undefined): number {
  const value = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
  if (!value || !/^\d+$/.test(value.trim())) {
    return 0;
  }
  const parsed = Number.parseInt(value.trim(), 10);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    return 0;
  }
  return parsed;
}

@Injectable()
export class TaskEventStreamService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(TaskEventStreamService.name);
  private readonly tasks = new Map<string, TaskStreamState>();
  private unsubscribeInvalidation?: () => void;
  private heartbeatIntervalMs = TASK_SSE_HEARTBEAT_INTERVAL_MS;
  private revalidateIntervalMs = DEFAULT_REVALIDATE_INTERVAL_MS;
  private bufferRetentionMs = TASK_SSE_BUFFER_RETENTION_MS;
  private shuttingDown = false;

  constructor(
    @Inject(PlatformDatabaseService) private readonly db: PlatformDatabaseService,
    @Inject(SessionService) private readonly sessions: SessionService,
    @Inject(AuthorizationService) private readonly authorization: AuthorizationService,
    @Inject(AuditWriteService) private readonly audit: AuditWriteService,
    @Inject(CLOCK) private readonly clock: Clock,
    @Optional()
    @Inject(SecurityInvalidationService)
    private readonly invalidation?: SecurityInvalidationService,
  ) {}

  onModuleInit(): void {
    this.unsubscribeInvalidation = this.invalidation?.subscribe((event) => {
      this.handleSecurityInvalidation(event);
    });
  }

  onModuleDestroy(): void {
    this.shuttingDown = true;
    this.unsubscribeInvalidation?.();
    this.unsubscribeInvalidation = undefined;

    for (const state of this.tasks.values()) {
      if (state.evictTimer) {
        clearTimeout(state.evictTimer);
        state.evictTimer = undefined;
      }
      for (const sub of [...state.subscribers]) {
        this.closeSubscriberWithControl(sub, 'closing');
      }
    }
    this.tasks.clear();
  }

  setIntervalsForTesting(options: {
    readonly heartbeatMs?: number;
    readonly revalidateMs?: number;
    readonly retentionMs?: number;
  }): void {
    if (options.heartbeatMs !== undefined) {
      this.heartbeatIntervalMs = Math.max(10, options.heartbeatMs);
    }
    if (options.revalidateMs !== undefined) {
      this.revalidateIntervalMs = Math.max(20, options.revalidateMs);
    }
    if (options.retentionMs !== undefined) {
      this.bufferRetentionMs = Math.max(20, options.retentionMs);
    }
  }

  private getOrCreateState(taskId: string, conversationId: string): TaskStreamState {
    let state = this.tasks.get(taskId);
    if (!state) {
      state = {
        taskId,
        conversationId,
        lastSeq: 0,
        evictedUpToSeq: 0,
        terminal: false,
        securityTerminated: false,
        buffer: [],
        bufferBytes: 0,
        subscribers: new Set(),
      };
      this.tasks.set(taskId, state);
    }
    return state;
  }

  /**
   * Synchronizes the in-memory monotonic seq watermark with a known PG `next_event_seq - 1`.
   */
  syncLastSeq(taskId: string, conversationId: string, knownSeq: number): void {
    if (!Number.isInteger(knownSeq) || knownSeq <= 0) return;
    const state = this.getOrCreateState(taskId, conversationId);
    if (knownSeq > state.lastSeq) {
      state.lastSeq = knownSeq;
    }
  }

  /**
   * Returns the minimum safe next `seq` for persisting a PG event so it never collides
   * with in-memory `message.delta` events already emitted for this task.
   */
  getNextMinSeq(taskId: string): number {
    const state = this.tasks.get(taskId);
    return state ? state.lastSeq + 1 : 1;
  }

  /**
   * Emits a text delta strictly into the bounded in-memory buffer and live subscribers.
   * Never writes per-token rows to PostgreSQL.
   */
  emitDelta(
    conversationId: string,
    taskId: string,
    messageId: string,
    delta: string,
    minSeq?: number,
  ): number {
    if (this.shuttingDown || delta.length === 0) {
      return this.tasks.get(taskId)?.lastSeq ?? 0;
    }
    const state = this.getOrCreateState(taskId, conversationId);
    if (state.terminal || state.securityTerminated) {
      return state.lastSeq;
    }
    if (typeof minSeq === 'number' && minSeq > state.lastSeq + 1) {
      state.lastSeq = minSeq - 1;
    }
    const seq = state.lastSeq + 1;
    const at = this.clock.now().toISOString();
    const parsed = parseTaskSseEvent('message.delta', {
      v: TASK_SSE_EVENT_VERSION,
      conversationId,
      taskId,
      seq,
      at,
      payload: {
        messageId,
        delta,
      },
    });
    if (!parsed) {
      return state.lastSeq;
    }
    state.lastSeq = seq;
    this.appendAndBroadcast(state, parsed);
    return seq;
  }

  /**
   * Broadcasts an already-persisted PG event to active subscribers and caches it in the bounded buffer.
   */
  publishPersistedEvent(input: {
    readonly conversationId: string;
    readonly taskId: string;
    readonly seq: number;
    readonly eventType: string;
    readonly payload: Record<string, unknown>;
    readonly at?: string;
  }): void {
    if (this.shuttingDown) return;
    const state = this.getOrCreateState(input.taskId, input.conversationId);
    if (state.securityTerminated && input.eventType === 'message.delta') {
      return;
    }
    const at = input.at ?? this.clock.now().toISOString();
    const parsed = parseTaskSseEvent(input.eventType, {
      v: TASK_SSE_EVENT_VERSION,
      conversationId: input.conversationId,
      taskId: input.taskId,
      seq: input.seq,
      at,
      payload: input.payload,
    });
    if (!parsed) {
      this.logger.warn(`Dropping invalid SSE event ${input.eventType} for task ${input.taskId}`);
      return;
    }
    if (input.seq > state.lastSeq) {
      state.lastSeq = input.seq;
    }
    this.appendAndBroadcast(state, parsed);

    if (isTerminalTaskSseEventType(input.eventType)) {
      state.terminal = true;
      this.scheduleEviction(state);
      for (const sub of [...state.subscribers]) {
        this.closeSubscriber(sub);
      }
    }
  }

  /**
   * Immediately purges all buffered deltas for a security-terminated task, emits a
   * `security_terminated` control notification, and closes all active streams (ADR 0004 Q54).
   */
  terminateTaskForSecurity(taskId: string, conversationId: string): void {
    const state = this.getOrCreateState(taskId, conversationId);
    state.securityTerminated = true;
    state.terminal = true;
    state.buffer = [];
    state.bufferBytes = 0;

    for (const sub of [...state.subscribers]) {
      this.closeSubscriberWithControl(sub, 'security_terminated');
    }
    this.scheduleEviction(state);
  }

  private appendAndBroadcast(state: TaskStreamState, event: TaskSseEvent): void {
    const serialized = formatSseFrame(event.event, {
      v: event.v,
      conversationId: event.conversationId,
      taskId: event.taskId,
      seq: event.seq,
      at: event.at,
      payload: event.payload,
    }, event.seq);
    const byteLength = Buffer.byteLength(serialized, 'utf8');

    // Enforce bounded in-memory buffer (512 items / 512 KiB).
    state.buffer.push({ seq: event.seq, event, serialized, byteLength });
    state.bufferBytes += byteLength;
    while (
      state.buffer.length > TASK_SSE_BUFFER_MAX_ITEMS ||
      (state.bufferBytes > TASK_SSE_BUFFER_MAX_BYTES && state.buffer.length > 1)
    ) {
      const removed = state.buffer.shift();
      if (removed) {
        state.bufferBytes -= removed.byteLength;
        if (removed.seq > state.evictedUpToSeq) {
          state.evictedUpToSeq = removed.seq;
        }
      }
    }

    for (const sub of [...state.subscribers]) {
      if (sub.closed || event.seq <= sub.lastSentSeq) {
        continue;
      }
      if (this.writeSafe(sub, serialized)) {
        sub.lastSentSeq = event.seq;
      }
    }
  }

  private scheduleEviction(state: TaskStreamState): void {
    if (state.evictTimer) {
      clearTimeout(state.evictTimer);
    }
    state.evictTimer = setTimeout(() => {
      if (state.subscribers.size === 0) {
        this.tasks.delete(state.taskId);
      }
    }, this.bufferRetentionMs);
    state.evictTimer.unref?.();
  }

  /**
   * Returns an authorized snapshot of a task's current state, assistant message,
   * coveredEventSeq, and progress. Security-terminated tasks NEVER expose partial text.
   */
  async getTaskSnapshot(input: {
    readonly auth: AuthContext;
    readonly conversationId: string;
    readonly taskId: string;
    readonly meta: MutationAuditMeta;
  }): Promise<TaskSnapshotResponse> {
    const rows = (await this.db.query(
      `SELECT
         t.id,
         t.conversation_id,
         c.owner_user_id,
         t.status,
         t.reason_code,
         t.termination_category,
         t.next_event_seq,
         t.model_calls_used,
         t.tool_calls_used,
         t.last_error_code,
         t.last_error_message_key,
         t.accepted_at,
         t.started_at,
         t.finished_at,
         m.id AS message_id,
         m.role AS message_role,
         m.status AS message_status,
         m.content AS message_content,
         m.covered_event_seq,
         m.created_at AS message_created_at,
         m.updated_at AS message_updated_at
       FROM abi_agent_task t
       INNER JOIN abi_agent_conversation c ON c.id = t.conversation_id
       LEFT JOIN abi_agent_message m ON m.id = t.assistant_message_id
       WHERE t.id = $1 AND t.conversation_id = $2
       LIMIT 1`,
      [input.taskId, input.conversationId],
    )) as TaskSnapshotRow[];

    const row = rows[0];
    if (!row) {
      throw new NotFoundException({
        errorCode: 'NOT_FOUND',
        messageKey: 'task.notFound',
      });
    }

    if (row.owner_user_id !== input.auth.userId) {
      await this.audit.recordOperationBestEffort({
        actorUserId: input.auth.userId,
        actorUsername: input.auth.username,
        action: 'conversation.cross_user_access_denied',
        resourceKind: 'conversation',
        resourceId: input.conversationId,
        outcome: 'denied',
        httpMethod: input.meta.httpMethod,
        httpPath: input.meta.httpPath,
        ipAddress: input.meta.ipAddress,
        userAgent: input.meta.userAgent,
        detail: {
          attemptedAction: 'task.snapshot.read',
          taskId: input.taskId,
          reasonCode: 'NOT_OWNER',
        },
      });
      throw new NotFoundException({
        errorCode: 'NOT_FOUND',
        messageKey: 'task.notFound',
      });
    }

    const state = this.tasks.get(input.taskId);
    const hiddenBySecurity =
      row.termination_category === 'security' ||
      row.message_status === 'hidden' ||
      state?.securityTerminated === true;
    const rawCoveredSeq = Math.max(0, Number(row.covered_event_seq ?? 0) || 0);
    const coveredEventSeq = hiddenBySecurity ? 0 : rawCoveredSeq;
    const nextSeq = Math.max(1, Number(row.next_event_seq ?? 1) || 1);
    const lastSeq = hiddenBySecurity
      ? Math.max(0, nextSeq - 1)
      : Math.max(0, nextSeq - 1, state?.lastSeq ?? 0, coveredEventSeq);

    const message =
      row.message_id && row.message_role && row.message_status && row.message_created_at && row.message_updated_at
        ? {
            id: row.message_id,
            role: row.message_role,
            status: hiddenBySecurity ? ('hidden' as const) : row.message_status,
            content: hiddenBySecurity ? '' : (row.message_content ?? ''),
            coveredEventSeq: hiddenBySecurity ? 0 : rawCoveredSeq,
            createdAt: toIsoString(row.message_created_at),
            updatedAt: toIsoString(row.message_updated_at),
          }
        : null;

    return {
      conversationId: row.conversation_id,
      taskId: row.id,
      status: row.status,
      reasonCode: row.reason_code ?? null,
      terminationCategory: row.termination_category ?? null,
      coveredEventSeq,
      lastSeq,
      message,
      progress: {
        modelCallsUsed: Math.max(0, Number(row.model_calls_used ?? 0) || 0),
        toolCallsUsed: Math.max(0, Number(row.tool_calls_used ?? 0) || 0),
        lastErrorCode: row.last_error_code ?? null,
        lastErrorMessageKey: row.last_error_message_key ?? null,
      },
      acceptedAt: toIsoString(row.accepted_at),
      startedAt: row.started_at ? toIsoString(row.started_at) : null,
      finishedAt: row.finished_at ? toIsoString(row.finished_at) : null,
    };
  }

  /**
   * Opens a task-level SSE subscription after verifying ownership, task association,
   * and zero credentials in URL query parameters.
   */
  async openStream(input: {
    readonly auth: AuthContext;
    readonly conversationId: string;
    readonly taskId: string;
    readonly accessTokenExpMs: number | null;
    readonly meta: MutationAuditMeta;
    readonly req: Request;
    readonly res: Response;
  }): Promise<void> {
    assertNoCredentialInQuery(input.req.query as Record<string, unknown> | undefined);
    const lastEventId = parseLastEventIdHeader(input.req.headers['last-event-id']);

    // Verify conversation ownership and exact task association before opening SSE headers.
    const rows = (await this.db.query(
      `SELECT
         t.id,
         t.conversation_id,
         c.owner_user_id,
         t.status,
         t.termination_category,
         m.covered_event_seq
       FROM abi_agent_task t
       INNER JOIN abi_agent_conversation c ON c.id = t.conversation_id
       LEFT JOIN abi_agent_message m ON m.id = t.assistant_message_id
       WHERE t.id = $1 AND t.conversation_id = $2
       LIMIT 1`,
      [input.taskId, input.conversationId],
    )) as TaskOwnershipRow[];

    const row = rows[0];
    if (!row) {
      throw new NotFoundException({
        errorCode: 'NOT_FOUND',
        messageKey: 'task.notFound',
      });
    }

    if (row.owner_user_id !== input.auth.userId) {
      await this.audit.recordOperationBestEffort({
        actorUserId: input.auth.userId,
        actorUsername: input.auth.username,
        action: 'conversation.cross_user_access_denied',
        resourceKind: 'conversation',
        resourceId: input.conversationId,
        outcome: 'denied',
        httpMethod: input.meta.httpMethod,
        httpPath: input.meta.httpPath,
        ipAddress: input.meta.ipAddress,
        userAgent: input.meta.userAgent,
        detail: {
          attemptedAction: 'task.events.subscribe',
          taskId: input.taskId,
          reasonCode: 'NOT_OWNER',
        },
      });
      throw new NotFoundException({
        errorCode: 'NOT_FOUND',
        messageKey: 'task.notFound',
      });
    }

    const state = this.getOrCreateState(input.taskId, input.conversationId);
    const isSecurityTerminated = row.termination_category === 'security' || state.securityTerminated;
    const isAlreadyTerminal = isTerminalTaskStatus(row.status);

    // Prepare SSE response headers. Never let reverse proxies buffer SSE.
    const res = input.res;
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    if (isSecurityTerminated) {
      state.securityTerminated = true;
      state.terminal = true;
      state.buffer = [];
      state.bufferBytes = 0;
    }

    // Detect gaps where in-memory deltas were evicted (512 items / 512 KiB) or lost on restart
    // so the client replaces local state with the authoritative PG snapshot before resuming.
    const coveredEventSeq = Math.max(0, Number(row.covered_event_seq ?? 0) || 0);
    const hasBufferGap =
      !isSecurityTerminated &&
      (state.evictedUpToSeq > lastEventId ||
        (state.buffer.length === 0 && coveredEventSeq > lastEventId));
    if (hasBufferGap) {
      if (!res.writableEnded && !res.destroyed) {
        res.write(formatSseFrame(TASK_SSE_CONTROL_EVENT, { reason: 'snapshot_required' }));
        res.end();
      }
      return;
    }

    // Load persisted events after Last-Event-ID and merge with bounded in-memory buffer.
    const persistedRows = (await this.db.query(
      `SELECT seq, event_type, payload, created_at
       FROM abi_agent_task_event
       WHERE task_id = $1 AND conversation_id = $2 AND seq > $3
       ORDER BY seq ASC`,
      [input.taskId, input.conversationId, lastEventId],
    )) as PersistedTaskEventRow[];

    const mergedBySeq = new Map<number, string>();
    let highestSeq = lastEventId;

    for (const pRow of persistedRows) {
      const seq = Number(pRow.seq);
      if (!Number.isInteger(seq) || seq <= lastEventId) continue;
      if (isSecurityTerminated && pRow.event_type === 'message.delta') continue;
      const parsed = parseTaskSseEvent(pRow.event_type, {
        v: TASK_SSE_EVENT_VERSION,
        conversationId: input.conversationId,
        taskId: input.taskId,
        seq,
        at: toIsoString(pRow.created_at),
        payload: pRow.payload ?? {},
      });
      if (!parsed) continue;
      mergedBySeq.set(
        seq,
        formatSseFrame(
          parsed.event,
          {
            v: parsed.v,
            conversationId: parsed.conversationId,
            taskId: parsed.taskId,
            seq: parsed.seq,
            at: parsed.at,
            payload: parsed.payload,
          },
          seq,
        ),
      );
      if (seq > highestSeq) highestSeq = seq;
    }

    if (!isSecurityTerminated) {
      for (const buffered of state.buffer) {
        if (buffered.seq <= lastEventId) continue;
        if (!mergedBySeq.has(buffered.seq)) {
          mergedBySeq.set(buffered.seq, buffered.serialized);
          if (buffered.seq > highestSeq) highestSeq = buffered.seq;
        }
      }
    }

    const sortedSeqs = [...mergedBySeq.keys()].sort((a, b) => a - b);
    for (const seq of sortedSeqs) {
      const frame = mergedBySeq.get(seq);
      if (frame && !res.writableEnded && !res.destroyed) {
        res.write(frame);
      }
    }

    if (highestSeq > state.lastSeq) {
      state.lastSeq = highestSeq;
    }

    if (isSecurityTerminated) {
      if (!res.writableEnded && !res.destroyed) {
        res.write(formatSseFrame(TASK_SSE_CONTROL_EVENT, { reason: 'security_terminated' }));
        res.end();
      }
      return;
    }

    if (isAlreadyTerminal || state.terminal) {
      if (!res.writableEnded && !res.destroyed) {
        res.end();
      }
      return;
    }

    const sub: SubscriberEntry = {
      userId: input.auth.userId,
      sessionId: input.auth.sessionId,
      conversationId: input.conversationId,
      taskId: input.taskId,
      res,
      lastSentSeq: highestSeq,
      closed: false,
      revalidating: false,
    };

    const onDisconnect = () => {
      // Plain disconnect NEVER cancels an eligible background task (ADR 0004 Q35).
      this.closeSubscriber(sub);
    };
    sub.cleanup = () => {
      input.req.off('close', onDisconnect);
      res.off('close', onDisconnect);
    };
    input.req.on('close', onDisconnect);
    res.on('close', onDisconnect);

    sub.heartbeatTimer = setInterval(() => {
      if (!sub.closed) {
        this.writeSafe(sub, ': heartbeat\n\n');
      }
    }, this.heartbeatIntervalMs);
    sub.heartbeatTimer.unref?.();

    sub.revalidateTimer = setInterval(() => {
      void this.revalidateSubscriber(sub);
    }, this.revalidateIntervalMs);
    sub.revalidateTimer.unref?.();

    if (typeof input.accessTokenExpMs === 'number') {
      const delayMs = Math.max(0, input.accessTokenExpMs - this.clock.now().getTime());
      sub.tokenExpiryTimer = setTimeout(() => {
        this.closeSubscriberWithControl(sub, 'auth_expired');
      }, delayMs);
      sub.tokenExpiryTimer.unref?.();
    }

    state.subscribers.add(sub);
  }

  private handleSecurityInvalidation(event: SecurityInvalidationEvent): void {
    for (const state of this.tasks.values()) {
      for (const sub of [...state.subscribers]) {
        if (this.eventAffectsSubscriber(event, sub)) {
          void this.revalidateSubscriber(sub);
        }
      }
    }
  }

  private eventAffectsSubscriber(event: SecurityInvalidationEvent, sub: SubscriberEntry): boolean {
    switch (event.type) {
      case 'session_revoked':
        return (
          (event.sessionId !== undefined && sub.sessionId === event.sessionId) ||
          (event.userId !== undefined && sub.userId === event.userId)
        );
      case 'user_disabled':
      case 'user_roles_changed':
        return sub.userId === event.userId;
      case 'role_members_changed':
        return event.userIds.includes(sub.userId);
      case 'role_permissions_changed':
      case 'role_deleted':
      case 'model_grant_revoked':
      case 'model_changed':
      case 'provider_changed':
        return true;
    }
  }

  private async revalidateSubscriber(sub: SubscriberEntry): Promise<void> {
    if (sub.closed || sub.revalidating) return;
    sub.revalidating = true;
    try {
      const validSession = await this.sessions.validateSession(sub.userId, sub.sessionId);
      if (sub.closed) return;
      if (!validSession) {
        this.closeSubscriberWithControl(sub, 'auth_expired');
        return;
      }

      const hasChatUse = await this.authorization.hasPermissions(sub.userId, ['chat.use']);
      if (sub.closed) return;
      if (!hasChatUse) {
        this.closeSubscriberWithControl(sub, 'forbidden');
        return;
      }

      const taskRows = (await this.db.query(
        `SELECT status, termination_category
         FROM abi_agent_task
         WHERE id = $1 AND conversation_id = $2
         LIMIT 1`,
        [sub.taskId, sub.conversationId],
      )) as Array<{ status: TaskStatus; termination_category: TaskTerminationCategory | null }>;
      if (sub.closed) return;
      const taskRow = taskRows[0];
      if (!taskRow) {
        this.closeSubscriberWithControl(sub, 'not_found');
        return;
      }
      if (taskRow.termination_category === 'security') {
        this.closeSubscriberWithControl(sub, 'security_terminated');
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : 'unknown';
      this.logger.warn(`SSE revalidation error for task ${sub.taskId}: ${msg}`);
    } finally {
      sub.revalidating = false;
    }
  }

  private writeSafe(sub: SubscriberEntry, chunk: string): boolean {
    if (sub.closed || sub.res.writableEnded || sub.res.destroyed) {
      this.closeSubscriber(sub);
      return false;
    }
    try {
      sub.res.write(chunk);
      return true;
    } catch {
      this.closeSubscriber(sub);
      return false;
    }
  }

  private closeSubscriberWithControl(sub: SubscriberEntry, reason: TaskSseControlReason): void {
    if (sub.closed) return;
    if (!sub.res.writableEnded && !sub.res.destroyed) {
      try {
        sub.res.write(formatSseFrame(TASK_SSE_CONTROL_EVENT, { reason }));
      } catch {
        // Ignore broken pipe during close.
      }
    }
    this.closeSubscriber(sub);
  }

  private closeSubscriber(sub: SubscriberEntry): void {
    if (sub.closed) return;
    sub.closed = true;
    if (sub.heartbeatTimer) {
      clearInterval(sub.heartbeatTimer);
      sub.heartbeatTimer = undefined;
    }
    if (sub.revalidateTimer) {
      clearInterval(sub.revalidateTimer);
      sub.revalidateTimer = undefined;
    }
    if (sub.tokenExpiryTimer) {
      clearTimeout(sub.tokenExpiryTimer);
      sub.tokenExpiryTimer = undefined;
    }
    sub.cleanup?.();
    sub.cleanup = undefined;

    const state = this.tasks.get(sub.taskId);
    state?.subscribers.delete(sub);

    if (!sub.res.writableEnded && !sub.res.destroyed) {
      try {
        sub.res.end();
      } catch {
        // Ignore close errors.
      }
    }
  }
}
