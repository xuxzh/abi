import { describe, expect, it } from 'vitest';
import {
  SubmitTaskRequestSchema,
  TASK_ALLOWED_TRANSITIONS,
  TASK_MAX_INPUT_BYTES,
  TASK_STATUSES,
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
});
