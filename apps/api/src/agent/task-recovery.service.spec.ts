import { describe, expect, it, vi } from 'vitest';
import type { Clock } from '../core/clock/clock.js';
import type { PlatformDatabaseService } from '../core/database/platform-database.service.js';
import { TaskRecoveryService } from './task-recovery.service.js';

interface FakeTaskRow {
  id: string;
  conversation_id: string;
  status: 'accepted' | 'running' | 'cancelling' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted';
  reason_code: string | null;
  termination_category: 'normal' | 'user_cancel' | 'restart' | 'network' | 'security' | 'error' | null;
  assistant_message_id: string | null;
  next_event_seq: number;
}

interface FakeMessageRow {
  id: string;
  task_id: string;
  role: 'user' | 'assistant';
  status: 'pending' | 'streaming' | 'completed' | 'partial' | 'hidden' | 'failed';
  content: string;
  covered_event_seq: number;
}

interface FakeUsageRow {
  id: string;
  task_id: string | null;
  status: 'pending' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted' | 'unknown';
  usage_available: boolean;
  estimated_cost: string | null;
  error_code: string | null;
  finished_at: string | null;
}

function createFakeDb(seed: {
  tasks: FakeTaskRow[];
  messages: FakeMessageRow[];
  usages: FakeUsageRow[];
}) {
  const events: Array<{ taskId: string; seq: number; eventType: string; payload: Record<string, unknown> }> = [];
  const queries: string[] = [];

  const query = vi.fn(async (sql: string, params: unknown[] = []) => {
    queries.push(sql);

    if (sql.includes('FROM abi_agent_task') && sql.includes("status IN ('accepted', 'running', 'cancelling')")) {
      const limit = Number(params[0] ?? 50);
      return seed.tasks
        .filter((t) => t.status === 'accepted' || t.status === 'running' || t.status === 'cancelling')
        .slice(0, limit)
        .map((t) => ({ ...t }));
    }

    if (sql.startsWith('UPDATE abi_agent_task')) {
      const [id, nextStatus, reasonCode, terminationCategory] = params as [
        string,
        FakeTaskRow['status'],
        string,
        FakeTaskRow['termination_category'],
      ];
      const task = seed.tasks.find((t) => t.id === id);
      if (task) {
        task.status = nextStatus;
        task.reason_code = reasonCode;
        task.termination_category = terminationCategory;
        task.next_event_seq += 1;
      }
      return [];
    }

    if (sql.includes('FROM abi_agent_message') && sql.includes("role = 'assistant'")) {
      const taskId = String(params[0]);
      return seed.messages
        .filter((m) => m.task_id === taskId && m.role === 'assistant')
        .map((m) => ({ ...m }));
    }

    if (sql.startsWith('UPDATE abi_agent_message')) {
      const [id, status, content, coveredSeq] = params as [
        string,
        FakeMessageRow['status'],
        string,
        number,
      ];
      const msg = seed.messages.find((m) => m.id === id);
      if (msg) {
        msg.status = status;
        msg.content = content;
        msg.covered_event_seq = coveredSeq;
      }
      return [];
    }

    if (sql.startsWith('UPDATE abi_model_usage') && sql.includes('WHERE task_id = $1')) {
      const [taskId, finishedAt, errorCode] = params as [string, string, string];
      for (const u of seed.usages) {
        if (u.task_id === taskId && u.status === 'pending') {
          u.status = 'interrupted';
          u.finished_at = finishedAt;
          u.error_code = u.error_code ?? errorCode;
        }
      }
      return [];
    }

    if (sql.startsWith('UPDATE abi_model_usage') && sql.includes("status = 'unknown'")) {
      const [finishedAt, errorCode, limit] = params as [string, string, number];
      const pending = seed.usages.filter((u) => u.status === 'pending').slice(0, limit);
      for (const u of pending) {
        u.status = 'unknown';
        u.finished_at = finishedAt;
        u.error_code = u.error_code ?? errorCode;
      }
      return pending.map((u) => ({ id: u.id }));
    }

    if (sql.startsWith('INSERT INTO abi_agent_task_event')) {
      const [, taskId, seq, eventType, payloadJson] = params as [
        string,
        string,
        number,
        string,
        string,
      ];
      events.push({
        taskId,
        seq,
        eventType,
        payload: JSON.parse(payloadJson) as Record<string, unknown>,
      });
      return [];
    }

    if (sql.startsWith('UPDATE abi_agent_conversation')) {
      return [];
    }

    return [];
  });

  const db = {
    query,
    runInTransaction: vi.fn(async <T>(fn: (manager: { query: typeof query }) => Promise<T>) =>
      fn({ query }),
    ),
  } as unknown as PlatformDatabaseService;

  return { db, events, queries };
}

describe('TaskRecoveryService', () => {
  it('recovers orphaned tasks in multiple batches while preserving terminal states, security hiding, and unknown usage', async () => {
    const tasks: FakeTaskRow[] = [
      {
        id: 't-accepted',
        conversation_id: 'c-1',
        status: 'accepted',
        reason_code: null,
        termination_category: null,
        assistant_message_id: null,
        next_event_seq: 2,
      },
      {
        id: 't-running-partial',
        conversation_id: 'c-2',
        status: 'running',
        reason_code: null,
        termination_category: null,
        assistant_message_id: 'm-2',
        next_event_seq: 4,
      },
      {
        id: 't-cancelling',
        conversation_id: 'c-3',
        status: 'cancelling',
        reason_code: 'USER_CANCEL',
        termination_category: 'user_cancel',
        assistant_message_id: 'm-3',
        next_event_seq: 5,
      },
      {
        id: 't-running-security',
        conversation_id: 'c-4',
        status: 'running',
        reason_code: 'MODEL_ACCESS_REVOKED',
        termination_category: 'security',
        assistant_message_id: 'm-4',
        next_event_seq: 4,
      },
      {
        id: 't-terminal-succeeded',
        conversation_id: 'c-5',
        status: 'succeeded',
        reason_code: null,
        termination_category: 'normal',
        assistant_message_id: 'm-5',
        next_event_seq: 5,
      },
    ];

    const messages: FakeMessageRow[] = [
      {
        id: 'm-2',
        task_id: 't-running-partial',
        role: 'assistant',
        status: 'streaming',
        content: 'partial compliant fragment',
        covered_event_seq: 3,
      },
      {
        id: 'm-3',
        task_id: 't-cancelling',
        role: 'assistant',
        status: 'streaming',
        content: '',
        covered_event_seq: 4,
      },
      {
        id: 'm-4',
        task_id: 't-running-security',
        role: 'assistant',
        status: 'streaming',
        content: 'SECRET_MUST_BE_HIDDEN',
        covered_event_seq: 3,
      },
      {
        id: 'm-5',
        task_id: 't-terminal-succeeded',
        role: 'assistant',
        status: 'completed',
        content: 'done answer',
        covered_event_seq: 4,
      },
    ];

    const usages: FakeUsageRow[] = [
      {
        id: 'u-running',
        task_id: 't-running-partial',
        status: 'pending',
        usage_available: false,
        estimated_cost: null,
        error_code: null,
        finished_at: null,
      },
      {
        id: 'u-orphan-probe',
        task_id: null,
        status: 'pending',
        usage_available: false,
        estimated_cost: null,
        error_code: null,
        finished_at: null,
      },
    ];

    const fake = createFakeDb({ tasks, messages, usages });
    const clock: Clock = { now: () => new Date('2026-12-31T12:00:00.000Z') };
    const service = new TaskRecoveryService(fake.db, clock);

    const result = await service.recoverOrphanedTasks({ batchSize: 2 });

    expect(result).toEqual({
      recoveredCount: 4,
      interruptedCount: 3,
      cancelledCount: 1,
      unknownUsageCount: 1,
      batches: 2,
    });

    // accepted -> interrupted (outcomeUnknown false since never claimed)
    expect(tasks[0]!.status).toBe('interrupted');
    expect(tasks[0]!.termination_category).toBe('restart');
    expect(tasks[0]!.reason_code).toBe('PROCESS_RESTART');
    const acceptedEvt = fake.events.find((e) => e.taskId === 't-accepted');
    expect(acceptedEvt?.eventType).toBe('task.interrupted');
    expect(acceptedEvt?.payload.outcomeUnknown).toBe(false);

    // running -> interrupted, partial compliant text preserved as 'partial'
    expect(tasks[1]!.status).toBe('interrupted');
    expect(tasks[1]!.termination_category).toBe('restart');
    expect(messages[0]!.status).toBe('partial');
    expect(messages[0]!.content).toBe('partial compliant fragment');
    const runningEvt = fake.events.find((e) => e.taskId === 't-running-partial');
    expect(runningEvt?.payload.outcomeUnknown).toBe(true);

    // cancelling -> cancelled, existing reason & category preserved
    expect(tasks[2]!.status).toBe('cancelled');
    expect(tasks[2]!.reason_code).toBe('USER_CANCEL');
    expect(tasks[2]!.termination_category).toBe('user_cancel');
    expect(messages[1]!.status).toBe('failed');

    // security termination category preserved and hidden content wiped
    expect(tasks[3]!.status).toBe('interrupted');
    expect(tasks[3]!.termination_category).toBe('security');
    expect(tasks[3]!.reason_code).toBe('MODEL_ACCESS_REVOKED');
    expect(messages[2]!.status).toBe('hidden');
    expect(messages[2]!.content).toBe('');

    // terminal task untouched
    expect(tasks[4]!.status).toBe('succeeded');
    expect(messages[3]!.content).toBe('done answer');

    // pending usages finalized without inventing cost
    expect(usages[0]!.status).toBe('interrupted');
    expect(usages[0]!.estimated_cost).toBeNull();
    expect(usages[1]!.status).toBe('unknown');
    expect(usages[1]!.estimated_cost).toBeNull();

    // never touches rate limit buckets
    expect(fake.queries.some((q) => q.includes('abi_agent_rate_bucket'))).toBe(false);
  });
});
