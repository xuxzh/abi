import { z } from 'zod';
import { ModelProviderProtocolSchema } from './models.js';

export const TASK_STATUSES = [
  'accepted',
  'running',
  'cancelling',
  'succeeded',
  'failed',
  'cancelled',
  'interrupted',
] as const;
export const TaskStatusSchema = z.enum(TASK_STATUSES);
export type TaskStatus = z.infer<typeof TaskStatusSchema>;

export const ACTIVE_TASK_STATUSES = ['accepted', 'running', 'cancelling'] as const;
export type ActiveTaskStatus = (typeof ACTIVE_TASK_STATUSES)[number];

export const TERMINAL_TASK_STATUSES = [
  'succeeded',
  'failed',
  'cancelled',
  'interrupted',
] as const;
export type TerminalTaskStatus = (typeof TERMINAL_TASK_STATUSES)[number];

export const TASK_ACTIONS = ['send', 'regenerate', 'continue'] as const;
export const TaskActionSchema = z.enum(TASK_ACTIONS);
export type TaskAction = z.infer<typeof TaskActionSchema>;

export const TASK_HISTORY_MODES = ['default', 'include_history', 'current_turn_only'] as const;
export const TaskHistoryModeSchema = z.enum(TASK_HISTORY_MODES);
export type TaskHistoryMode = z.infer<typeof TaskHistoryModeSchema>;

export const TASK_TERMINATION_CATEGORIES = [
  'normal',
  'user_cancel',
  'restart',
  'network',
  'security',
  'error',
] as const;
export const TaskTerminationCategorySchema = z.enum(TASK_TERMINATION_CATEGORIES);
export type TaskTerminationCategory = z.infer<typeof TaskTerminationCategorySchema>;

export const TASK_MESSAGE_ROLES = ['user', 'assistant'] as const;
export const TaskMessageRoleSchema = z.enum(TASK_MESSAGE_ROLES);
export type TaskMessageRole = z.infer<typeof TaskMessageRoleSchema>;

export const TASK_MESSAGE_STATUSES = [
  'pending',
  'streaming',
  'completed',
  'partial',
  'hidden',
  'failed',
] as const;
export const TaskMessageStatusSchema = z.enum(TASK_MESSAGE_STATUSES);
export type TaskMessageStatus = z.infer<typeof TaskMessageStatusSchema>;

export const TASK_ALLOWED_TRANSITIONS: Record<TaskStatus, readonly TaskStatus[]> = {
  accepted: ['running', 'cancelled', 'failed', 'interrupted'],
  running: ['succeeded', 'failed', 'cancelling', 'interrupted'],
  cancelling: ['cancelled', 'interrupted'],
  succeeded: [],
  failed: [],
  cancelled: [],
  interrupted: [],
};

const ACTIVE_STATUS_SET = new Set<string>(ACTIVE_TASK_STATUSES);
const TERMINAL_STATUS_SET = new Set<string>(TERMINAL_TASK_STATUSES);

export function isActiveTaskStatus(status: TaskStatus): status is ActiveTaskStatus {
  return ACTIVE_STATUS_SET.has(status);
}

export function isTerminalTaskStatus(status: TaskStatus): status is TerminalTaskStatus {
  return TERMINAL_STATUS_SET.has(status);
}

export function canTransitionTaskStatus(from: TaskStatus, to: TaskStatus): boolean {
  return TASK_ALLOWED_TRANSITIONS[from].includes(to);
}

export const TASK_REQUEST_FINGERPRINT_VERSION = 1;
export const TASK_MAX_ACTIVE_PER_USER = 2;
export const TASK_MAX_ACTIVE_GLOBAL = 8;
export const TASK_MAX_ACTIVE_PER_CONVERSATION = 1;
export const TASK_RATE_LIMIT_PER_USER_PER_MINUTE = 20;
export const TASK_MAX_INPUT_BYTES = 32 * 1024;
export const TASK_MAX_OUTPUT_TOKENS = 4096;
export const TASK_MAX_MODEL_CALLS = 6;
export const TASK_MAX_MODEL_RETRIES = 2;
export const TASK_RETRY_BASE_DELAYS_MS = [500, 1500] as const;
export const TASK_RETRY_JITTER_RATIO = 0.2;
export const TASK_RETRY_MAX_RETRY_AFTER_MS = 30_000;
export const TASK_MAX_TOOL_CALLS = 10;
export const TASK_TIMEOUT_MS = 180_000;
export const TASK_MODEL_REQUEST_TIMEOUT_MS = 90_000;
export const TASK_UPSTREAM_IDLE_TIMEOUT_MS = 30_000;
export const TASK_CANCEL_GRACE_MS = 5_000;
export const TASK_SIGTERM_GRACE_MS = 10_000;
export const TASK_RATE_LIMIT_SCOPE = 'task_admission';

const utf8Encoder = new TextEncoder();

export const ModelRecipientSchema = z
  .object({
    providerId: z.string().uuid(),
    providerName: z.string().min(1).max(128),
    protocol: ModelProviderProtocolSchema,
    providerConfigVersion: z.number().int().min(1),
  })
  .strict();
export type ModelRecipient = z.infer<typeof ModelRecipientSchema>;

export const ConfirmedRecipientSchema = z
  .object({
    providerId: z.string().uuid(),
    protocol: ModelProviderProtocolSchema,
    providerConfigVersion: z.number().int().min(1),
  })
  .strict();
export type ConfirmedRecipient = z.infer<typeof ConfirmedRecipientSchema>;

export function isSameModelRecipient(
  a: Pick<ConfirmedRecipient, 'providerId' | 'protocol' | 'providerConfigVersion'>,
  b: Pick<ConfirmedRecipient, 'providerId' | 'protocol' | 'providerConfigVersion'>,
): boolean {
  return (
    a.providerId === b.providerId &&
    a.protocol === b.protocol &&
    a.providerConfigVersion === b.providerConfigVersion
  );
}

export const SubmitTaskRequestSchema = z
  .object({
    clientRequestId: z.string().uuid(),
    // Preserve optional vs explicit values so the versioned request fingerprint
    // distinguishes omission from explicit choices or explicit clears (null).
    action: TaskActionSchema.optional(),
    content: z.string().min(1),
    modelId: z.string().uuid().nullable().optional(),
    skillId: z.string().min(1).max(64).nullable().optional(),
    historyMode: TaskHistoryModeSchema.optional(),
    confirmedRecipient: ConfirmedRecipientSchema.nullable().optional(),
    relatedTaskId: z.string().uuid().nullable().optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.content.trim().length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['content'],
        message: 'Task content must not be empty or whitespace-only',
      });
    }
    if (utf8Encoder.encode(value.content).byteLength > TASK_MAX_INPUT_BYTES) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['content'],
        message: `Task content must not exceed ${TASK_MAX_INPUT_BYTES} UTF-8 bytes`,
      });
    }
  });
export type SubmitTaskRequest = z.infer<typeof SubmitTaskRequestSchema>;

export const TaskReceiptSchema = z
  .object({
    conversationId: z.string().uuid(),
    clientRequestId: z.string().uuid(),
    taskId: z.string().uuid(),
    acceptedAt: z.string(),
    status: TaskStatusSchema,
    action: TaskActionSchema,
    reasonCode: z.string().nullable(),
  })
  .strict();
export type TaskReceipt = z.infer<typeof TaskReceiptSchema>;

export const SubmitTaskResponseSchema = z
  .object({
    receipt: TaskReceiptSchema,
    replayed: z.boolean(),
  })
  .strict();
export type SubmitTaskResponse = z.infer<typeof SubmitTaskResponseSchema>;

export const ModelCostCompletenessSchema = z.enum(['complete', 'partial', 'unknown']);
export type ModelCostCompleteness = z.infer<typeof ModelCostCompletenessSchema>;

export const CurrencyCostSummarySchema = z
  .object({
    currency: z.enum(['CNY', 'USD']),
    totalCalls: z.number().int().nonnegative(),
    knownCostCalls: z.number().int().nonnegative(),
    unknownCostCalls: z.number().int().nonnegative(),
    completeness: ModelCostCompletenessSchema,
    knownCost: z.string().nullable(),
    totalCost: z.string().nullable(),
  })
  .strict();
export type CurrencyCostSummary = z.infer<typeof CurrencyCostSummarySchema>;

export const TaskUsageSummarySchema = z
  .object({
    usageAvailable: z.boolean(),
    inputTokens: z.number().int().nonnegative().nullable(),
    outputTokens: z.number().int().nonnegative().nullable(),
    cacheReadTokens: z.number().int().nonnegative().nullable(),
    cacheWriteTokens: z.number().int().nonnegative().nullable(),
    currency: z.enum(['CNY', 'USD']).nullable(),
    estimatedCost: z.string().nullable(),
  })
  .strict();
export type TaskUsageSummary = z.infer<typeof TaskUsageSummarySchema>;

export const TaskMessageItemSchema = z
  .object({
    id: z.string().uuid(),
    taskId: z.string().uuid(),
    role: TaskMessageRoleSchema,
    status: TaskMessageStatusSchema,
    content: z.string(),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .strict();
export type TaskMessageItem = z.infer<typeof TaskMessageItemSchema>;

export const TaskSummaryItemSchema = z
  .object({
    id: z.string().uuid(),
    clientRequestId: z.string().uuid(),
    action: TaskActionSchema,
    relatedTaskId: z.string().uuid().nullable().optional(),
    status: TaskStatusSchema,
    reasonCode: z.string().nullable(),
    terminationCategory: TaskTerminationCategorySchema.nullable(),
    modelId: z.string().uuid().nullable(),
    modelDisplayName: z.string().nullable(),
    providerName: z.string().nullable(),
    modelCallsUsed: z.number().int().nonnegative(),
    durationMs: z.number().int().nonnegative().nullable(),
    errorCode: z.string().nullable(),
    errorMessageKey: z.string().nullable(),
    usage: TaskUsageSummarySchema,
    acceptedAt: z.string(),
    startedAt: z.string().nullable(),
    finishedAt: z.string().nullable(),
  })
  .strict();
export type TaskSummaryItem = z.infer<typeof TaskSummaryItemSchema>;

export const ConversationMessagesResponseSchema = z
  .object({
    conversationId: z.string().uuid(),
    messages: z.array(TaskMessageItemSchema),
    tasks: z.array(TaskSummaryItemSchema),
    lastModelId: z.string().uuid().nullable().optional(),
    lastRecipient: ModelRecipientSchema.nullable().optional(),
    contextStartTaskId: z.string().uuid().nullable().optional(),
  })
  .strict();
export type ConversationMessagesResponse = z.infer<typeof ConversationMessagesResponseSchema>;

export const SealRequestResponseSchema = z.discriminatedUnion('status', [
  z
    .object({
      status: z.literal('accepted'),
      receipt: TaskReceiptSchema,
      sealedAt: z.null(),
    })
    .strict(),
  z
    .object({
      status: z.literal('sealed'),
      conversationId: z.string().uuid(),
      clientRequestId: z.string().uuid(),
      sealedAt: z.string(),
      receipt: z.null(),
    })
    .strict(),
]);
export type SealRequestResponse = z.infer<typeof SealRequestResponseSchema>;

export const CancelTaskResponseSchema = z
  .object({
    conversationId: z.string().uuid(),
    taskId: z.string().uuid(),
    status: TaskStatusSchema,
    previousStatus: TaskStatusSchema,
    acceptedCancel: z.boolean(),
    reasonCode: z.string().nullable(),
    terminationCategory: TaskTerminationCategorySchema.nullable(),
    cancellingAt: z.string().nullable(),
    finishedAt: z.string().nullable(),
  })
  .strict();
export type CancelTaskResponse = z.infer<typeof CancelTaskResponseSchema>;

/**
 * Strict sessionStorage recovery payload (ADR 0004 Q40).
 * Only identifiers and lastEventSeq are permitted — never credentials, headers, or message bodies.
 */
export const PendingSubmissionRecordSchema = z
  .object({
    userId: z.string().uuid(),
    clientCreationId: z.string().uuid().nullable(),
    conversationId: z.string().uuid().nullable(),
    clientRequestId: z.string().uuid().nullable(),
    taskId: z.string().uuid().nullable(),
    lastEventSeq: z.number().int().min(0).nullable(),
  })
  .strict();
export type PendingSubmissionRecord = z.infer<typeof PendingSubmissionRecordSchema>;
