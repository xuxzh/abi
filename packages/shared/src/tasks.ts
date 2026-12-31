import { z } from 'zod';
import { DataSourceEgressPolicySchema } from './data-sources.js';
import { EgressDecisionSchema } from './egress-gate.js';
import {
  DataSourceScopeSchema,
  ExplorationClarificationOptionSchema,
} from './exploration.js';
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

export const TASK_REQUEST_FINGERPRINT_VERSION = 2;
export const TASK_MAX_ACTIVE_PER_USER = 2;
export const TASK_MAX_ACTIVE_GLOBAL = 8;
export const TASK_MAX_ACTIVE_PER_CONVERSATION = 1;
export const TASK_RATE_LIMIT_PER_USER_PER_MINUTE = 20;
export const TASK_MAX_INPUT_BYTES = 32 * 1024;
export const TASK_MAX_OUTPUT_TOKENS = 4096;
export const TASK_MAX_MODEL_CALLS = 10;
export const TASK_MAX_MODEL_RETRIES = 2;
export const TASK_RETRY_BASE_DELAYS_MS = [500, 1500] as const;
export const TASK_RETRY_JITTER_RATIO = 0.2;
export const TASK_RETRY_MAX_RETRY_AFTER_MS = 30_000;
export const TASK_MAX_TOOL_CALLS = 15;
export const TASK_MAX_TOOL_CALLS_CEILING = 50;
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

export const SubmitClarificationResponseSchema = z
  .object({
    clarificationId: z.string().uuid(),
    selectedOptionIds: z.array(z.string().trim().min(1).max(64)).max(8).optional(),
    freeText: z.string().trim().max(1000).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    const hasSelected = Array.isArray(value.selectedOptionIds) && value.selectedOptionIds.length > 0;
    const hasFreeText = typeof value.freeText === 'string' && value.freeText.trim().length > 0;
    if (!hasSelected && !hasFreeText) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['selectedOptionIds'],
        message: 'Clarification response must include at least one selected option or free text',
      });
    }
  });
export type SubmitClarificationResponse = z.infer<typeof SubmitClarificationResponseSchema>;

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
    dataSourceScope: DataSourceScopeSchema.optional(),
    clarificationResponse: SubmitClarificationResponseSchema.optional(),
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
    usageComplete: z.enum(['complete', 'partial', 'unknown']).optional(),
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
    coveredEventSeq: z.number().int().nonnegative().optional(),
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

// ---------------------------------------------------------------------------
// Task SSE streaming contract (ADR 0004 Q7, Q31–Q36, Q42)
// ---------------------------------------------------------------------------

export const TASK_SSE_EVENT_VERSION = 1 as const;
export const TASK_SSE_HEARTBEAT_INTERVAL_MS = 15_000;
export const TASK_SSE_BUFFER_MAX_ITEMS = 512;
export const TASK_SSE_BUFFER_MAX_BYTES = 512 * 1024;
export const TASK_SSE_BUFFER_RETENTION_MS = 60_000;
export const TASK_SSE_SNAPSHOT_INTERVAL_MS = 1_000;
export const TASK_SSE_SNAPSHOT_BYTES = 4 * 1024;
export const TASK_SSE_CONTROL_EVENT = 'stream.control' as const;

export const TASK_SSE_EVENT_TYPES = [
  'task.accepted',
  'task.started',
  'task.cancelling',
  'message.started',
  'model.retrying',
  'message.delta',
  'tool.started',
  'tool.completed',
  'tool.failed',
  'exploration.query_executed',
  'exploration.presentation_ready',
  'exploration.clarification_requested',
  'task.succeeded',
  'task.failed',
  'task.cancelled',
  'task.interrupted',
] as const;
export const TaskSseEventTypeSchema = z.enum(TASK_SSE_EVENT_TYPES);
export type TaskSseEventType = z.infer<typeof TaskSseEventTypeSchema>;

export const TERMINAL_TASK_SSE_EVENT_TYPES = [
  'task.succeeded',
  'task.failed',
  'task.cancelled',
  'task.interrupted',
] as const;
const TERMINAL_SSE_EVENT_SET = new Set<string>(TERMINAL_TASK_SSE_EVENT_TYPES);

export function isTerminalTaskSseEventType(eventType: string): boolean {
  return TERMINAL_SSE_EVENT_SET.has(eventType);
}

export const TASK_SSE_CONTROL_REASONS = [
  'auth_expired',
  'forbidden',
  'security_terminated',
  'snapshot_required',
  'closing',
  'not_found',
] as const;
export const TaskSseControlReasonSchema = z.enum(TASK_SSE_CONTROL_REASONS);
export type TaskSseControlReason = z.infer<typeof TaskSseControlReasonSchema>;

export const TaskSseControlEventSchema = z
  .object({
    reason: TaskSseControlReasonSchema,
  })
  .strict();
export type TaskSseControlEvent = z.infer<typeof TaskSseControlEventSchema>;

export const TaskSnapshotMessageSchema = z
  .object({
    id: z.string().uuid(),
    role: TaskMessageRoleSchema,
    status: TaskMessageStatusSchema,
    content: z.string(),
    coveredEventSeq: z.number().int().nonnegative(),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .strict();
export type TaskSnapshotMessage = z.infer<typeof TaskSnapshotMessageSchema>;

export const TaskSnapshotProgressSchema = z
  .object({
    modelCallsUsed: z.number().int().nonnegative(),
    toolCallsUsed: z.number().int().nonnegative(),
    lastErrorCode: z.string().nullable(),
    lastErrorMessageKey: z.string().nullable(),
  })
  .strict();
export type TaskSnapshotProgress = z.infer<typeof TaskSnapshotProgressSchema>;

export const TaskSnapshotResponseSchema = z
  .object({
    conversationId: z.string().uuid(),
    taskId: z.string().uuid(),
    status: TaskStatusSchema,
    reasonCode: z.string().nullable(),
    terminationCategory: TaskTerminationCategorySchema.nullable(),
    coveredEventSeq: z.number().int().nonnegative(),
    lastSeq: z.number().int().nonnegative(),
    message: TaskSnapshotMessageSchema.nullable(),
    progress: TaskSnapshotProgressSchema,
    acceptedAt: z.string(),
    startedAt: z.string().nullable(),
    finishedAt: z.string().nullable(),
  })
  .strict();
export type TaskSnapshotResponse = z.infer<typeof TaskSnapshotResponseSchema>;

export const TaskAcceptedPayloadSchema = z
  .object({
    taskId: z.string().uuid().optional(),
    conversationId: z.string().uuid().optional(),
    clientRequestId: z.string().uuid().optional(),
    action: TaskActionSchema.optional(),
    status: z.literal('accepted').optional(),
    modelId: z.string().uuid().nullable().optional(),
    providerId: z.string().uuid().nullable().optional(),
    skillId: z.string().nullable().optional(),
    acceptedAt: z.string().optional(),
  })
  .passthrough();

export const TaskStartedPayloadSchema = z
  .object({
    taskId: z.string().uuid().optional(),
    conversationId: z.string().uuid().optional(),
    modelId: z.string().uuid().nullable().optional(),
    providerId: z.string().uuid().nullable().optional(),
    startedAt: z.string().optional(),
  })
  .passthrough();

export const TaskCancellingPayloadSchema = z
  .object({
    taskId: z.string().uuid().optional(),
    conversationId: z.string().uuid().optional(),
    status: z.literal('cancelling').optional(),
    reasonCode: z.string().nullable().optional(),
    terminationCategory: TaskTerminationCategorySchema.nullable().optional(),
  })
  .passthrough();

export const MessageStartedPayloadSchema = z
  .object({
    taskId: z.string().uuid().optional(),
    messageId: z.string().uuid(),
    role: z.literal('assistant').optional(),
  })
  .passthrough();

export const ModelRetryingPayloadSchema = z
  .object({
    taskId: z.string().uuid().optional(),
    attempt: z.number().int().positive(),
    maxAttempts: z.number().int().positive().optional(),
    reasonCode: z.string().nullable().optional(),
    delayMs: z.number().int().nonnegative().optional(),
  })
  .strict();

export const MessageDeltaPayloadSchema = z
  .object({
    messageId: z.string().uuid(),
    delta: z.string(),
  })
  .strict();

export const ToolStartedPayloadSchema = z
  .object({
    toolCallId: z.string().min(1).max(128),
    toolName: z.string().min(1).max(128),
  })
  .strict();

export const ToolCompletedPayloadSchema = z
  .object({
    toolCallId: z.string().min(1).max(128),
    toolName: z.string().min(1).max(128),
    durationMs: z.number().int().nonnegative().optional(),
  })
  .strict();

export const ToolFailedPayloadSchema = z
  .object({
    toolCallId: z.string().min(1).max(128),
    toolName: z.string().min(1).max(128),
    errorCode: z.string().min(1).max(64).nullable().optional(),
    durationMs: z.number().int().nonnegative().optional(),
  })
  .strict();

export const ExplorationQueryExecutedPayloadSchema = z
  .object({
    resultId: z.string().uuid(),
    dataSourceId: z.string().uuid(),
    rowCount: z.number().int().nonnegative(),
    truncated: z.boolean(),
    durationMs: z.number().int().nonnegative(),
    egressPolicy: DataSourceEgressPolicySchema,
    egressDecision: EgressDecisionSchema,
    sqlFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();
export type ExplorationQueryExecutedPayload = z.infer<typeof ExplorationQueryExecutedPayloadSchema>;

export const ExplorationPresentationReadyPayloadSchema = z
  .object({
    presentationId: z.string().uuid(),
    title: z.string().min(1).max(200),
    blockTypes: z.array(z.enum(['kpi_cards', 'table', 'chart'])).max(20),
    blockCount: z.number().int().nonnegative(),
  })
  .strict();
export type ExplorationPresentationReadyPayload = z.infer<
  typeof ExplorationPresentationReadyPayloadSchema
>;

export const ExplorationClarificationRequestedPayloadSchema = z
  .object({
    clarificationId: z.string().uuid(),
    question: z.string().min(1).max(500),
    ambiguityTags: z.array(z.string().min(1).max(64)).max(8),
    options: z.array(ExplorationClarificationOptionSchema).max(8),
    allowFreeText: z.boolean(),
  })
  .strict();
export type ExplorationClarificationRequestedPayload = z.infer<
  typeof ExplorationClarificationRequestedPayloadSchema
>;

export const TaskTerminalPayloadSchema = z
  .object({
    taskId: z.string().uuid().optional(),
    conversationId: z.string().uuid().optional(),
    assistantMessageId: z.string().uuid().nullable().optional(),
    status: z.enum(TERMINAL_TASK_STATUSES).optional(),
    reasonCode: z.string().nullable().optional(),
    terminationCategory: TaskTerminationCategorySchema.nullable().optional(),
    modelCallsUsed: z.number().int().nonnegative().optional(),
    durationMs: z.number().int().nonnegative().nullable().optional(),
    errorCode: z.string().nullable().optional(),
    errorMessageKey: z.string().nullable().optional(),
    usage: TaskUsageSummarySchema.optional(),
    graceExpired: z.boolean().optional(),
  })
  .passthrough();

const TaskSseEnvelopeBaseShape = {
  v: z.literal(TASK_SSE_EVENT_VERSION),
  conversationId: z.string().uuid(),
  taskId: z.string().uuid(),
  seq: z.number().int().positive(),
  at: z.string(),
} as const;

export const TaskSsePayloadSchemas = {
  'task.accepted': TaskAcceptedPayloadSchema,
  'task.started': TaskStartedPayloadSchema,
  'task.cancelling': TaskCancellingPayloadSchema,
  'message.started': MessageStartedPayloadSchema,
  'model.retrying': ModelRetryingPayloadSchema,
  'message.delta': MessageDeltaPayloadSchema,
  'tool.started': ToolStartedPayloadSchema,
  'tool.completed': ToolCompletedPayloadSchema,
  'tool.failed': ToolFailedPayloadSchema,
  'exploration.query_executed': ExplorationQueryExecutedPayloadSchema,
  'exploration.presentation_ready': ExplorationPresentationReadyPayloadSchema,
  'exploration.clarification_requested': ExplorationClarificationRequestedPayloadSchema,
  'task.succeeded': TaskTerminalPayloadSchema,
  'task.failed': TaskTerminalPayloadSchema,
  'task.cancelled': TaskTerminalPayloadSchema,
  'task.interrupted': TaskTerminalPayloadSchema,
} as const;

export const TaskSseEventSchema = z.discriminatedUnion('event', [
  z
    .object({
      ...TaskSseEnvelopeBaseShape,
      event: z.literal('task.accepted'),
      payload: TaskAcceptedPayloadSchema,
    })
    .strict(),
  z
    .object({
      ...TaskSseEnvelopeBaseShape,
      event: z.literal('task.started'),
      payload: TaskStartedPayloadSchema,
    })
    .strict(),
  z
    .object({
      ...TaskSseEnvelopeBaseShape,
      event: z.literal('task.cancelling'),
      payload: TaskCancellingPayloadSchema,
    })
    .strict(),
  z
    .object({
      ...TaskSseEnvelopeBaseShape,
      event: z.literal('message.started'),
      payload: MessageStartedPayloadSchema,
    })
    .strict(),
  z
    .object({
      ...TaskSseEnvelopeBaseShape,
      event: z.literal('model.retrying'),
      payload: ModelRetryingPayloadSchema,
    })
    .strict(),
  z
    .object({
      ...TaskSseEnvelopeBaseShape,
      event: z.literal('message.delta'),
      payload: MessageDeltaPayloadSchema,
    })
    .strict(),
  z
    .object({
      ...TaskSseEnvelopeBaseShape,
      event: z.literal('tool.started'),
      payload: ToolStartedPayloadSchema,
    })
    .strict(),
  z
    .object({
      ...TaskSseEnvelopeBaseShape,
      event: z.literal('tool.completed'),
      payload: ToolCompletedPayloadSchema,
    })
    .strict(),
  z
    .object({
      ...TaskSseEnvelopeBaseShape,
      event: z.literal('tool.failed'),
      payload: ToolFailedPayloadSchema,
    })
    .strict(),
  z
    .object({
      ...TaskSseEnvelopeBaseShape,
      event: z.literal('exploration.query_executed'),
      payload: ExplorationQueryExecutedPayloadSchema,
    })
    .strict(),
  z
    .object({
      ...TaskSseEnvelopeBaseShape,
      event: z.literal('exploration.presentation_ready'),
      payload: ExplorationPresentationReadyPayloadSchema,
    })
    .strict(),
  z
    .object({
      ...TaskSseEnvelopeBaseShape,
      event: z.literal('exploration.clarification_requested'),
      payload: ExplorationClarificationRequestedPayloadSchema,
    })
    .strict(),
  z
    .object({
      ...TaskSseEnvelopeBaseShape,
      event: z.literal('task.succeeded'),
      payload: TaskTerminalPayloadSchema,
    })
    .strict(),
  z
    .object({
      ...TaskSseEnvelopeBaseShape,
      event: z.literal('task.failed'),
      payload: TaskTerminalPayloadSchema,
    })
    .strict(),
  z
    .object({
      ...TaskSseEnvelopeBaseShape,
      event: z.literal('task.cancelled'),
      payload: TaskTerminalPayloadSchema,
    })
    .strict(),
  z
    .object({
      ...TaskSseEnvelopeBaseShape,
      event: z.literal('task.interrupted'),
      payload: TaskTerminalPayloadSchema,
    })
    .strict(),
]);
export type TaskSseEvent = z.infer<typeof TaskSseEventSchema>;

/**
 * Parses and strictly validates an SSE event payload given the SSE `event:` name.
 * Rejects unknown event names, mismatched schema versions, non-positive seq, and extra envelope keys.
 */
export function parseTaskSseEvent(eventName: string, rawData: unknown): TaskSseEvent | null {
  if (!TaskSseEventTypeSchema.safeParse(eventName).success) {
    return null;
  }
  if (!rawData || typeof rawData !== 'object' || Array.isArray(rawData)) {
    return null;
  }
  const obj = rawData as Record<string, unknown>;
  const parsed = TaskSseEventSchema.safeParse({
    ...obj,
    event: eventName,
  });
  return parsed.success ? parsed.data : null;
}
