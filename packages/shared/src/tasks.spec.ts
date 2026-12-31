import { describe, expect, it } from 'vitest';
import {
  ConversationMessagesResponseSchema,
  CancelTaskResponseSchema,
  SubmitTaskRequestSchema,
  TASK_ALLOWED_TRANSITIONS,
  TASK_CANCEL_GRACE_MS,
  TASK_MAX_INPUT_BYTES,
  TASK_MODEL_REQUEST_TIMEOUT_MS,
  TASK_STATUSES,
  TASK_UPSTREAM_IDLE_TIMEOUT_MS,
  PendingSubmissionRecordSchema,
  SealRequestResponseSchema,
  TaskReceiptSchema,
  canTransitionTaskStatus,
  isActiveTaskStatus,
  isTerminalTaskStatus,
} from './tasks.js';

const UUID_1 = '11111111-1111-4111-8111-111111111111';
const UUID_2 = '22222222-2222-4222-8222-222222222222';
const UUID_3 = '33333333-3333-4333-8333-333333333333';

describe('tasks shared contract', () => {
  it('enforces the ADR 0004 seven-state transition matrix', () => {
    expect(TASK_STATUSES).toEqual([
      'accepted',
      'running',
      'cancelling',
      'succeeded',
      'failed',
      'cancelled',
      'interrupted',
    ]);

    expect(TASK_ALLOWED_TRANSITIONS.accepted).toEqual([
      'running',
      'cancelled',
      'failed',
      'interrupted',
    ]);
    expect(TASK_ALLOWED_TRANSITIONS.running).toEqual([
      'succeeded',
      'failed',
      'cancelling',
      'interrupted',
    ]);
    expect(TASK_ALLOWED_TRANSITIONS.cancelling).toEqual(['cancelled', 'interrupted']);
    expect(TASK_ALLOWED_TRANSITIONS.succeeded).toEqual([]);
    expect(TASK_ALLOWED_TRANSITIONS.failed).toEqual([]);
    expect(TASK_ALLOWED_TRANSITIONS.cancelled).toEqual([]);
    expect(TASK_ALLOWED_TRANSITIONS.interrupted).toEqual([]);

    expect(canTransitionTaskStatus('accepted', 'running')).toBe(true);
    expect(canTransitionTaskStatus('accepted', 'succeeded')).toBe(false);
    expect(canTransitionTaskStatus('cancelling', 'succeeded')).toBe(false);
    expect(canTransitionTaskStatus('running', 'cancelled')).toBe(false);
    expect(canTransitionTaskStatus('succeeded', 'failed')).toBe(false);

    expect(isActiveTaskStatus('accepted')).toBe(true);
    expect(isActiveTaskStatus('running')).toBe(true);
    expect(isActiveTaskStatus('cancelling')).toBe(true);
    expect(isActiveTaskStatus('succeeded')).toBe(false);
    expect(isTerminalTaskStatus('cancelled')).toBe(true);
    expect(isTerminalTaskStatus('running')).toBe(false);
  });

  it('preserves meaningful whitespace and optional vs null semantics in SubmitTaskRequestSchema', () => {
    const parsed = SubmitTaskRequestSchema.parse({
      clientRequestId: UUID_1,
      content: '  keep leading and trailing spaces\n  ',
      modelId: null,
    });
    expect(parsed.content).toBe('  keep leading and trailing spaces\n  ');
    expect(parsed.modelId).toBeNull();
    expect(parsed.skillId).toBeUndefined();
    expect(parsed.action).toBeUndefined();
    expect(parsed.historyMode).toBeUndefined();
    expect(parsed.relatedTaskId).toBeUndefined();
  });

  it('rejects whitespace-only content and UTF-8 payloads over 32 KiB', () => {
    expect(
      SubmitTaskRequestSchema.safeParse({
        clientRequestId: UUID_1,
        content: '   \n\t  ',
      }).success,
    ).toBe(false);

    const oversized = '中'.repeat(Math.floor(TASK_MAX_INPUT_BYTES / 3) + 1);
    expect(
      SubmitTaskRequestSchema.safeParse({
        clientRequestId: UUID_1,
        content: oversized,
      }).success,
    ).toBe(false);
  });

  it('validates TaskReceiptSchema strictly', () => {
    const receipt = TaskReceiptSchema.parse({
      conversationId: UUID_1,
      clientRequestId: UUID_2,
      taskId: UUID_3,
      acceptedAt: '2026-12-31T12:00:00.000Z',
      status: 'accepted',
      action: 'send',
      reasonCode: null,
    });
    expect(receipt.status).toBe('accepted');

    expect(
      TaskReceiptSchema.safeParse({
        ...receipt,
        extraField: true,
      }).success,
    ).toBe(false);
  });

  it('defines ADR 0004 request and idle timeout constants', () => {
    expect(TASK_MODEL_REQUEST_TIMEOUT_MS).toBe(90_000);
    expect(TASK_UPSTREAM_IDLE_TIMEOUT_MS).toBe(30_000);
  });

  it('validates ConversationMessagesResponseSchema preserving unknown usage as null', () => {
    const parsed = ConversationMessagesResponseSchema.parse({
      conversationId: UUID_1,
      messages: [
        {
          id: UUID_2,
          taskId: UUID_3,
          role: 'assistant',
          status: 'completed',
          content: 'Hello **world**',
          createdAt: '2026-12-31T12:00:01.000Z',
          updatedAt: '2026-12-31T12:00:02.000Z',
        },
      ],
      tasks: [
        {
          id: UUID_3,
          clientRequestId: UUID_2,
          action: 'regenerate',
          relatedTaskId: UUID_1,
          status: 'succeeded',
          reasonCode: null,
          terminationCategory: 'normal',
          modelId: UUID_1,
          modelDisplayName: 'Test Model',
          providerName: 'Local Mock',
          modelCallsUsed: 1,
          durationMs: 420,
          errorCode: null,
          errorMessageKey: null,
          usage: {
            usageAvailable: false,
            inputTokens: null,
            outputTokens: null,
            cacheReadTokens: null,
            cacheWriteTokens: null,
            currency: null,
            estimatedCost: null,
          },
          acceptedAt: '2026-12-31T12:00:00.000Z',
          startedAt: '2026-12-31T12:00:00.100Z',
          finishedAt: '2026-12-31T12:00:00.520Z',
        },
      ],
    });
    expect(parsed.tasks[0]?.relatedTaskId).toBe(UUID_1);
    expect(parsed.tasks[0]?.usage.usageAvailable).toBe(false);
    expect(parsed.tasks[0]?.usage.inputTokens).toBeNull();
    expect(parsed.tasks[0]?.usage.outputTokens).toBeNull();

    expect(
      ConversationMessagesResponseSchema.safeParse({
        ...parsed,
        unexpected: 1,
      }).success,
    ).toBe(false);
  });

  it('validates SealRequestResponseSchema strictly for accepted and sealed outcomes', () => {
    const receipt = {
      conversationId: UUID_1,
      clientRequestId: UUID_2,
      taskId: UUID_3,
      acceptedAt: '2026-12-31T12:00:00.000Z',
      status: 'accepted' as const,
      action: 'send' as const,
      reasonCode: null,
    };

    const accepted = SealRequestResponseSchema.parse({
      status: 'accepted',
      receipt,
      sealedAt: null,
    });
    expect(accepted.status).toBe('accepted');

    const sealed = SealRequestResponseSchema.parse({
      status: 'sealed',
      conversationId: UUID_1,
      clientRequestId: UUID_2,
      sealedAt: '2026-12-31T12:01:00.000Z',
      receipt: null,
    });
    expect(sealed.status).toBe('sealed');

    expect(
      SealRequestResponseSchema.safeParse({
        status: 'sealed',
        conversationId: UUID_1,
        clientRequestId: UUID_2,
        sealedAt: '2026-12-31T12:01:00.000Z',
        receipt,
      }).success,
    ).toBe(false);
  });

  it('restricts PendingSubmissionRecordSchema strictly to IDs and lastEventSeq (no body/credentials)', () => {
    const valid = PendingSubmissionRecordSchema.parse({
      userId: UUID_1,
      clientCreationId: UUID_2,
      conversationId: UUID_1,
      clientRequestId: UUID_3,
      taskId: null,
      lastEventSeq: 0,
    });
    expect(valid.clientRequestId).toBe(UUID_3);

    expect(
      PendingSubmissionRecordSchema.safeParse({
        ...valid,
        content: 'must never be persisted',
      }).success,
    ).toBe(false);

    expect(
      PendingSubmissionRecordSchema.safeParse({
        ...valid,
        accessToken: 'secret-token',
      }).success,
    ).toBe(false);
  });

  it('validates CancelTaskResponseSchema and defines 5s cancel grace window', () => {
    expect(TASK_CANCEL_GRACE_MS).toBe(5_000);

    const cancelling = CancelTaskResponseSchema.parse({
      conversationId: UUID_1,
      taskId: UUID_3,
      status: 'cancelling',
      previousStatus: 'running',
      acceptedCancel: true,
      reasonCode: 'USER_CANCELLED',
      terminationCategory: 'user_cancel',
      cancellingAt: '2026-12-31T12:00:05.000Z',
      finishedAt: null,
    });
    expect(cancelling.acceptedCancel).toBe(true);
    expect(cancelling.status).toBe('cancelling');

    const alreadyTerminal = CancelTaskResponseSchema.parse({
      conversationId: UUID_1,
      taskId: UUID_3,
      status: 'succeeded',
      previousStatus: 'succeeded',
      acceptedCancel: false,
      reasonCode: null,
      terminationCategory: 'normal',
      cancellingAt: null,
      finishedAt: '2026-12-31T12:00:06.000Z',
    });
    expect(alreadyTerminal.acceptedCancel).toBe(false);
    expect(alreadyTerminal.status).toBe('succeeded');

    expect(
      CancelTaskResponseSchema.safeParse({
        ...cancelling,
        extra: true,
      }).success,
    ).toBe(false);
  });
});
