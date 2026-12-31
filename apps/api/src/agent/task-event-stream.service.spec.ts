import { EventEmitter } from 'node:events';
import {
  TASK_SSE_BUFFER_MAX_BYTES,
  TASK_SSE_BUFFER_MAX_ITEMS,
  TASK_SSE_CONTROL_EVENT,
  TASK_SSE_EVENT_VERSION,
} from '@abi/shared';
import { BadRequestException } from '@nestjs/common';
import type { Request, Response } from 'express';
import { describe, expect, it, vi } from 'vitest';
import type { Clock } from '../core/clock/clock.js';
import type { PlatformDatabaseService } from '../core/database/platform-database.service.js';
import { SecurityInvalidationService } from '../core/runtime/security-invalidation.service.js';
import type { AuthorizationService } from '../identity/authorization.service.js';
import type { AuthContext } from '../identity/auth-context.js';
import type { SessionService } from '../identity/session.service.js';
import type { AuditWriteService } from '../system/audit/audit-write.service.js';
import {
  TaskEventStreamService,
  assertNoCredentialInQuery,
  parseLastEventIdHeader,
} from './task-event-stream.service.js';

const CONV_ID = '11111111-1111-4111-8111-111111111111';
const TASK_ID = '22222222-2222-4222-8222-222222222222';
const MSG_ID = '33333333-3333-4333-8333-333333333333';
const USER_ID = '44444444-4444-4444-8444-444444444444';
const SESSION_ID = '55555555-5555-4555-8555-555555555555';

function makeAuth(overrides?: Partial<AuthContext>): AuthContext {
  return {
    userId: USER_ID,
    sessionId: SESSION_ID,
    tokenFamilyId: '66666666-6666-4666-8666-666666666666',
    username: 'alice',
    displayName: 'Alice',
    email: null,
    status: 'active',
    locale: 'zh-CN',
    roles: [],
    permissions: ['chat.use'],
    ...overrides,
  };
}

class FakeResponse extends EventEmitter {
  statusCode = 200;
  headers: Record<string, string> = {};
  chunks: string[] = [];
  writableEnded = false;
  destroyed = false;

  status(code: number) {
    this.statusCode = code;
    return this;
  }
  setHeader(name: string, value: string) {
    this.headers[name.toLowerCase()] = value;
  }
  flushHeaders() {}
  write(chunk: string) {
    this.chunks.push(chunk);
    return true;
  }
  end() {
    this.writableEnded = true;
    this.emit('close');
  }
}

function makeFakeReq(headers: Record<string, string> = {}, query: Record<string, unknown> = {}) {
  const req = new EventEmitter() as EventEmitter & {
    headers: Record<string, string>;
    query: Record<string, unknown>;
  };
  req.headers = headers;
  req.query = query;
  return req as unknown as Request;
}

describe('TaskEventStreamService', () => {
  const fixedClock: Clock = { now: () => new Date('2026-12-31T15:00:00.000Z') };

  it('rejects credentials in query parameters and safely parses Last-Event-ID', () => {
    expect(() => assertNoCredentialInQuery({ token: 'secret' })).toThrow(BadRequestException);
    expect(() => assertNoCredentialInQuery({ access_token: 'secret' })).toThrow(BadRequestException);
    expect(() => assertNoCredentialInQuery({ apiKey: 'secret' })).toThrow(BadRequestException);
    expect(() => assertNoCredentialInQuery({ foo: 'bar' })).not.toThrow();

    expect(parseLastEventIdHeader(undefined)).toBe(0);
    expect(parseLastEventIdHeader('invalid')).toBe(0);
    expect(parseLastEventIdHeader('-5')).toBe(0);
    expect(parseLastEventIdHeader('12')).toBe(12);
    expect(parseLastEventIdHeader(['7', '8'])).toBe(7);
  });

  it('caps in-memory delta buffer at 512 items and replays strictly after Last-Event-ID without dupes', async () => {
    const db = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes('FROM abi_agent_task t')) {
          return [
            {
              id: TASK_ID,
              conversation_id: CONV_ID,
              owner_user_id: USER_ID,
              status: 'running',
              termination_category: null,
            },
          ];
        }
        if (sql.includes('FROM abi_agent_task_event')) {
          return [];
        }
        return [];
      }),
    } as unknown as PlatformDatabaseService;

    const sessions = {
      validateSession: vi.fn(async () => makeAuth()),
    } as unknown as SessionService;
    const authorization = {
      hasPermissions: vi.fn(async () => true),
    } as unknown as AuthorizationService;
    const audit = {
      recordOperationBestEffort: vi.fn(async () => undefined),
    } as unknown as AuditWriteService;

    const svc = new TaskEventStreamService(db, sessions, authorization, audit, fixedClock);
    svc.onModuleInit();

    for (let i = 1; i <= TASK_SSE_BUFFER_MAX_ITEMS + 20; i++) {
      svc.emitDelta(CONV_ID, TASK_ID, MSG_ID, `c${i}`);
    }

    const res = new FakeResponse();
    await svc.openStream({
      auth: makeAuth(),
      conversationId: CONV_ID,
      taskId: TASK_ID,
      accessTokenExpMs: null,
      meta: { httpMethod: 'GET', httpPath: '/events', ipAddress: null, userAgent: null },
      req: makeFakeReq({ 'last-event-id': String(TASK_SSE_BUFFER_MAX_ITEMS + 18) }),
      res: res as unknown as Response,
    });

    expect(res.headers['x-accel-buffering']).toBe('no');
    expect(res.headers['content-type']).toBe('text/event-stream; charset=utf-8');
    const full = res.chunks.join('');
    expect(full).toContain(`id: ${TASK_SSE_BUFFER_MAX_ITEMS + 19}`);
    expect(full).toContain(`id: ${TASK_SSE_BUFFER_MAX_ITEMS + 20}`);
    expect(full).not.toContain(`id: ${TASK_SSE_BUFFER_MAX_ITEMS + 18}\n`);

    svc.onModuleDestroy();
  });

  it('purges buffered deltas on security termination and disconnects with security_terminated control frame', async () => {
    const db = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes('FROM abi_agent_task t')) {
          return [
            {
              id: TASK_ID,
              conversation_id: CONV_ID,
              owner_user_id: USER_ID,
              status: 'running',
              termination_category: null,
            },
          ];
        }
        return [];
      }),
    } as unknown as PlatformDatabaseService;

    const sessions = {
      validateSession: vi.fn(async () => makeAuth()),
    } as unknown as SessionService;
    const authorization = {
      hasPermissions: vi.fn(async () => true),
    } as unknown as AuthorizationService;
    const audit = {
      recordOperationBestEffort: vi.fn(async () => undefined),
    } as unknown as AuditWriteService;

    const svc = new TaskEventStreamService(db, sessions, authorization, audit, fixedClock);
    svc.onModuleInit();

    const res = new FakeResponse();
    await svc.openStream({
      auth: makeAuth(),
      conversationId: CONV_ID,
      taskId: TASK_ID,
      accessTokenExpMs: null,
      meta: { httpMethod: 'GET', httpPath: '/events', ipAddress: null, userAgent: null },
      req: makeFakeReq(),
      res: res as unknown as Response,
    });

    svc.emitDelta(CONV_ID, TASK_ID, MSG_ID, 'secret-partial');
    expect(res.chunks.join('')).toContain('secret-partial');

    svc.terminateTaskForSecurity(TASK_ID, CONV_ID);
    expect(res.writableEnded).toBe(true);
    expect(res.chunks.join('')).toContain(`event: ${TASK_SSE_CONTROL_EVENT}`);
    expect(res.chunks.join('')).toContain('"reason":"security_terminated"');

    // Reconnecting after security termination must NEVER replay buffered delta.
    const res2 = new FakeResponse();
    await svc.openStream({
      auth: makeAuth(),
      conversationId: CONV_ID,
      taskId: TASK_ID,
      accessTokenExpMs: null,
      meta: { httpMethod: 'GET', httpPath: '/events', ipAddress: null, userAgent: null },
      req: makeFakeReq(),
      res: res2 as unknown as Response,
    });
    expect(res2.chunks.join('')).not.toContain('secret-partial');
    expect(res2.chunks.join('')).toContain('"reason":"security_terminated"');
    expect(res2.writableEnded).toBe(true);

    svc.onModuleDestroy();
  });

  it('closes active SSE stream with auth_expired immediately when session_revoked event fires', async () => {
    const invalidation = new SecurityInvalidationService();
    const db = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes('FROM abi_agent_task t')) {
          return [
            {
              id: TASK_ID,
              conversation_id: CONV_ID,
              owner_user_id: USER_ID,
              status: 'running',
              termination_category: null,
            },
          ];
        }
        return [];
      }),
    } as unknown as PlatformDatabaseService;

    const sessions = {
      validateSession: vi.fn(async () => null),
    } as unknown as SessionService;
    const authorization = {
      hasPermissions: vi.fn(async () => true),
    } as unknown as AuthorizationService;
    const audit = {
      recordOperationBestEffort: vi.fn(async () => undefined),
    } as unknown as AuditWriteService;

    const svc = new TaskEventStreamService(
      db,
      sessions,
      authorization,
      audit,
      fixedClock,
      invalidation,
    );
    svc.onModuleInit();

    const res = new FakeResponse();
    await svc.openStream({
      auth: makeAuth(),
      conversationId: CONV_ID,
      taskId: TASK_ID,
      accessTokenExpMs: null,
      meta: { httpMethod: 'GET', httpPath: '/events', ipAddress: null, userAgent: null },
      req: makeFakeReq(),
      res: res as unknown as Response,
    });

    invalidation.emit({ type: 'session_revoked', sessionId: SESSION_ID, userId: USER_ID });
    await new Promise((r) => setTimeout(r, 20));

    expect(res.writableEnded).toBe(true);
    expect(res.chunks.join('')).toContain('"reason":"auth_expired"');
    expect(TASK_SSE_EVENT_VERSION).toBe(1);

    svc.onModuleDestroy();
  });

  it('signals snapshot_required on buffer overflow (512 items or 512 KiB) and after restart when covered_event_seq > lastEventId', async () => {
    const db = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes('FROM abi_agent_task t')) {
          return [
            {
              id: TASK_ID,
              conversation_id: CONV_ID,
              owner_user_id: USER_ID,
              status: 'running',
              termination_category: null,
              covered_event_seq: 10,
            },
          ];
        }
        return [];
      }),
    } as unknown as PlatformDatabaseService;

    const sessions = {
      validateSession: vi.fn(async () => makeAuth()),
    } as unknown as SessionService;
    const authorization = {
      hasPermissions: vi.fn(async () => true),
    } as unknown as AuthorizationService;
    const audit = {
      recordOperationBestEffort: vi.fn(async () => undefined),
    } as unknown as AuditWriteService;

    const svc = new TaskEventStreamService(db, sessions, authorization, audit, fixedClock);
    svc.onModuleInit();

    // Case 1: Empty buffer after restart with PG covered_event_seq = 10 > Last-Event-ID = 3
    const restartRes = new FakeResponse();
    await svc.openStream({
      auth: makeAuth(),
      conversationId: CONV_ID,
      taskId: TASK_ID,
      accessTokenExpMs: null,
      meta: { httpMethod: 'GET', httpPath: '/events', ipAddress: null, userAgent: null },
      req: makeFakeReq({ 'last-event-id': '3' }),
      res: restartRes as unknown as Response,
    });
    expect(restartRes.chunks.join('')).toContain(`event: ${TASK_SSE_CONTROL_EVENT}`);
    expect(restartRes.chunks.join('')).toContain('"reason":"snapshot_required"');
    expect(restartRes.writableEnded).toBe(true);

    // Case 2: Byte-size cap (512 KiB) triggers eviction with fewer than 512 items.
    const bigChunk = 'x'.repeat(20 * 1024);
    const itemsToOverflowBytes = Math.ceil(TASK_SSE_BUFFER_MAX_BYTES / (20 * 1024)) + 4;
    expect(itemsToOverflowBytes).toBeLessThan(TASK_SSE_BUFFER_MAX_ITEMS);
    for (let i = 1; i <= itemsToOverflowBytes; i++) {
      svc.emitDelta(CONV_ID, TASK_ID, MSG_ID, bigChunk);
    }

    const overflowRes = new FakeResponse();
    await svc.openStream({
      auth: makeAuth(),
      conversationId: CONV_ID,
      taskId: TASK_ID,
      accessTokenExpMs: null,
      meta: { httpMethod: 'GET', httpPath: '/events', ipAddress: null, userAgent: null },
      req: makeFakeReq({ 'last-event-id': '1' }),
      res: overflowRes as unknown as Response,
    });
    expect(overflowRes.chunks.join('')).toContain('"reason":"snapshot_required"');
    expect(overflowRes.writableEnded).toBe(true);

    // Reconnecting right at the latest seq has no gap.
    const caughtUpRes = new FakeResponse();
    await svc.openStream({
      auth: makeAuth(),
      conversationId: CONV_ID,
      taskId: TASK_ID,
      accessTokenExpMs: null,
      meta: { httpMethod: 'GET', httpPath: '/events', ipAddress: null, userAgent: null },
      req: makeFakeReq({ 'last-event-id': String(itemsToOverflowBytes) }),
      res: caughtUpRes as unknown as Response,
    });
    expect(caughtUpRes.chunks.join('')).not.toContain('"reason":"snapshot_required"');

    svc.onModuleDestroy();
  });

  it('returns authorized task snapshot and hides content on security termination', async () => {
    let terminationCategory: string | null = null;
    let messageStatus = 'streaming';
    let messageContent = 'partial hello';

    const db = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes('FROM abi_agent_task t')) {
          return [
            {
              id: TASK_ID,
              conversation_id: CONV_ID,
              owner_user_id: USER_ID,
              status: terminationCategory === 'security' ? 'failed' : 'running',
              reason_code: terminationCategory === 'security' ? 'MODEL_GRANT_REVOKED' : null,
              termination_category: terminationCategory,
              next_event_seq: 15,
              model_calls_used: 1,
              tool_calls_used: 0,
              last_error_code: null,
              last_error_message_key: null,
              accepted_at: '2026-12-31T15:00:00.000Z',
              started_at: '2026-12-31T15:00:00.200Z',
              finished_at: null,
              message_id: MSG_ID,
              message_role: 'assistant',
              message_status: messageStatus,
              message_content: messageContent,
              covered_event_seq: 12,
              message_created_at: '2026-12-31T15:00:00.300Z',
              message_updated_at: '2026-12-31T15:00:01.000Z',
            },
          ];
        }
        return [];
      }),
    } as unknown as PlatformDatabaseService;

    const sessions = {
      validateSession: vi.fn(async () => makeAuth()),
    } as unknown as SessionService;
    const authorization = {
      hasPermissions: vi.fn(async () => true),
    } as unknown as AuthorizationService;
    const audit = {
      recordOperationBestEffort: vi.fn(async () => undefined),
    } as unknown as AuditWriteService;

    const svc = new TaskEventStreamService(db, sessions, authorization, audit, fixedClock);
    svc.onModuleInit();

    const snap = await svc.getTaskSnapshot({
      auth: makeAuth(),
      conversationId: CONV_ID,
      taskId: TASK_ID,
      meta: { httpMethod: 'GET', httpPath: '/snapshot', ipAddress: null, userAgent: null },
    });
    expect(snap.coveredEventSeq).toBe(12);
    expect(snap.lastSeq).toBe(14);
    expect(snap.message?.content).toBe('partial hello');
    expect(snap.progress.modelCallsUsed).toBe(1);

    // Security termination MUST hide content completely.
    terminationCategory = 'security';
    messageStatus = 'partial';
    messageContent = 'must-never-leak';
    const hiddenSnap = await svc.getTaskSnapshot({
      auth: makeAuth(),
      conversationId: CONV_ID,
      taskId: TASK_ID,
      meta: { httpMethod: 'GET', httpPath: '/snapshot', ipAddress: null, userAgent: null },
    });
    expect(hiddenSnap.message?.status).toBe('hidden');
    expect(hiddenSnap.message?.content).toBe('');
    expect(hiddenSnap.coveredEventSeq).toBe(0);

    svc.onModuleDestroy();
  });
});
