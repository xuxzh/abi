import { z } from 'zod';
import {
  EGRESS_DEFAULT_MAX_MODEL_BYTES,
  EGRESS_DEFAULT_MAX_MODEL_CELL_CHARS,
  EGRESS_DEFAULT_MAX_MODEL_ROWS,
  EXPLORATION_EXPORT_DEFAULT_MAX_BYTES,
  EXPLORATION_EXPORT_DEFAULT_MAX_ROWS,
  EXPLORATION_EXPORT_DEFAULT_RATE_LIMIT_PER_MINUTE,
  EXPLORATION_RESULT_DEFAULT_RETENTION_DAYS,
} from './egress-gate.js';
import { paginatedResponseSchema } from './http.js';
import { LocaleSchema, type Locale } from './i18n.js';
import {
  TASK_CANCEL_GRACE_MS,
  TASK_MAX_ACTIVE_GLOBAL,
  TASK_MAX_ACTIVE_PER_USER,
  TASK_MAX_INPUT_BYTES,
  TASK_MAX_MODEL_CALLS,
  TASK_MAX_MODEL_RETRIES,
  TASK_MAX_OUTPUT_TOKENS,
  TASK_MAX_TOOL_CALLS,
  TASK_MAX_TOOL_CALLS_CEILING,
  TASK_MODEL_REQUEST_TIMEOUT_MS,
  TASK_RATE_LIMIT_PER_USER_PER_MINUTE,
  TASK_TIMEOUT_MS,
  TASK_UPSTREAM_IDLE_TIMEOUT_MS,
} from './tasks.js';

export const SYSTEM_SETTING_KEYS = [
  'instance.name',
  'instance.defaultLocale',
  'security.passwordPolicy',
  'security.sessionTtlHours',
  'audit.retentionDays',
  'conversation.retentionDays',
  'taskEvent.retentionDays',
  'modelUsage.retentionDays',
  'explorationResult.retentionDays',
  'model.defaultModelId',
  'agent.maxActiveTasksPerUser',
  'agent.maxActiveTasksGlobal',
  'agent.taskRateLimitPerUserPerMinute',
  'agent.maxModelCallsPerTask',
  'agent.maxModelRetriesPerStep',
  'agent.maxToolCallsPerTask',
  'agent.maxInputBytes',
  'agent.maxOutputTokens',
  'agent.taskTimeoutMs',
  'agent.modelRequestTimeoutMs',
  'agent.upstreamIdleTimeoutMs',
  'agent.cancelGraceMs',
  'exploration.maxModelRows',
  'exploration.maxModelBytes',
  'exploration.maxModelCellChars',
  'exploration.exportMaxRows',
  'exploration.exportMaxBytes',
  'exploration.exportRateLimitPerUserPerMinute',
] as const;

export const SystemSettingKeySchema = z.enum(SYSTEM_SETTING_KEYS);
export type SystemSettingKey = z.infer<typeof SystemSettingKeySchema>;

export const PasswordPolicySchema = z
  .object({
    minLength: z.number().int().min(8).max(64).default(8),
    requireCharClasses: z.number().int().min(0).max(4).default(0),
    forbiddenUsername: z.boolean().default(true),
  })
  .strict();
export type PasswordPolicy = z.infer<typeof PasswordPolicySchema>;

export const SystemSettingValueSchemas = {
  'instance.name': z.string().trim().min(1).max(128),
  'instance.defaultLocale': LocaleSchema,
  'security.passwordPolicy': PasswordPolicySchema,
  'security.sessionTtlHours': z.number().int().min(1).max(720),
  'audit.retentionDays': z.number().int().min(7).max(365),
  'conversation.retentionDays': z.number().int().min(7).max(3650),
  'taskEvent.retentionDays': z.number().int().min(7).max(3650),
  'modelUsage.retentionDays': z.number().int().min(7).max(3650),
  'explorationResult.retentionDays': z.number().int().min(1).max(90),
  'model.defaultModelId': z.string().uuid().nullable(),
  'agent.maxActiveTasksPerUser': z.number().int().min(1).max(20),
  'agent.maxActiveTasksGlobal': z.number().int().min(1).max(64),
  'agent.taskRateLimitPerUserPerMinute': z.number().int().min(1).max(300),
  'agent.maxModelCallsPerTask': z.number().int().min(1).max(20),
  'agent.maxModelRetriesPerStep': z.number().int().min(0).max(5),
  'agent.maxToolCallsPerTask': z.number().int().min(0).max(TASK_MAX_TOOL_CALLS_CEILING),
  'agent.maxInputBytes': z.number().int().min(1024).max(262_144),
  'agent.maxOutputTokens': z.number().int().min(128).max(32_768),
  'agent.taskTimeoutMs': z.number().int().min(5_000).max(600_000),
  'agent.modelRequestTimeoutMs': z.number().int().min(1_000).max(300_000),
  'agent.upstreamIdleTimeoutMs': z.number().int().min(1_000).max(120_000),
  'agent.cancelGraceMs': z.number().int().min(500).max(30_000),
  'exploration.maxModelRows': z.number().int().min(1).max(500),
  'exploration.maxModelBytes': z.number().int().min(1024).max(65_536),
  'exploration.maxModelCellChars': z.number().int().min(16).max(4_096),
  'exploration.exportMaxRows': z.number().int().min(100).max(10_000),
  'exploration.exportMaxBytes': z.number().int().min(65_536).max(52_428_800),
  'exploration.exportRateLimitPerUserPerMinute': z.number().int().min(1).max(60),
} as const;

export interface SystemSettingsMap {
  'instance.name': string;
  'instance.defaultLocale': Locale;
  'security.passwordPolicy': PasswordPolicy;
  'security.sessionTtlHours': number;
  'audit.retentionDays': number;
  'conversation.retentionDays': number;
  'taskEvent.retentionDays': number;
  'modelUsage.retentionDays': number;
  'explorationResult.retentionDays': number;
  'model.defaultModelId': string | null;
  'agent.maxActiveTasksPerUser': number;
  'agent.maxActiveTasksGlobal': number;
  'agent.taskRateLimitPerUserPerMinute': number;
  'agent.maxModelCallsPerTask': number;
  'agent.maxModelRetriesPerStep': number;
  'agent.maxToolCallsPerTask': number;
  'agent.maxInputBytes': number;
  'agent.maxOutputTokens': number;
  'agent.taskTimeoutMs': number;
  'agent.modelRequestTimeoutMs': number;
  'agent.upstreamIdleTimeoutMs': number;
  'agent.cancelGraceMs': number;
  'exploration.maxModelRows': number;
  'exploration.maxModelBytes': number;
  'exploration.maxModelCellChars': number;
  'exploration.exportMaxRows': number;
  'exploration.exportMaxBytes': number;
  'exploration.exportRateLimitPerUserPerMinute': number;
}

export const DEFAULT_SYSTEM_SETTINGS: Readonly<SystemSettingsMap> = {
  'instance.name': 'ABI',
  'instance.defaultLocale': 'zh-CN',
  'security.passwordPolicy': {
    minLength: 8,
    requireCharClasses: 0,
    forbiddenUsername: true,
  },
  'security.sessionTtlHours': 168,
  'audit.retentionDays': 90,
  'conversation.retentionDays': 180,
  'taskEvent.retentionDays': 30,
  'modelUsage.retentionDays': 365,
  'explorationResult.retentionDays': EXPLORATION_RESULT_DEFAULT_RETENTION_DAYS,
  'model.defaultModelId': null,
  'agent.maxActiveTasksPerUser': TASK_MAX_ACTIVE_PER_USER,
  'agent.maxActiveTasksGlobal': TASK_MAX_ACTIVE_GLOBAL,
  'agent.taskRateLimitPerUserPerMinute': TASK_RATE_LIMIT_PER_USER_PER_MINUTE,
  'agent.maxModelCallsPerTask': TASK_MAX_MODEL_CALLS,
  'agent.maxModelRetriesPerStep': TASK_MAX_MODEL_RETRIES,
  'agent.maxToolCallsPerTask': TASK_MAX_TOOL_CALLS,
  'agent.maxInputBytes': TASK_MAX_INPUT_BYTES,
  'agent.maxOutputTokens': TASK_MAX_OUTPUT_TOKENS,
  'agent.taskTimeoutMs': TASK_TIMEOUT_MS,
  'agent.modelRequestTimeoutMs': TASK_MODEL_REQUEST_TIMEOUT_MS,
  'agent.upstreamIdleTimeoutMs': TASK_UPSTREAM_IDLE_TIMEOUT_MS,
  'agent.cancelGraceMs': TASK_CANCEL_GRACE_MS,
  'exploration.maxModelRows': EGRESS_DEFAULT_MAX_MODEL_ROWS,
  'exploration.maxModelBytes': EGRESS_DEFAULT_MAX_MODEL_BYTES,
  'exploration.maxModelCellChars': EGRESS_DEFAULT_MAX_MODEL_CELL_CHARS,
  'exploration.exportMaxRows': EXPLORATION_EXPORT_DEFAULT_MAX_ROWS,
  'exploration.exportMaxBytes': EXPLORATION_EXPORT_DEFAULT_MAX_BYTES,
  'exploration.exportRateLimitPerUserPerMinute': EXPLORATION_EXPORT_DEFAULT_RATE_LIMIT_PER_MINUTE,
};

const settingMetaShape = {
  version: z.number().int().min(1),
  updatedBy: z.string().uuid().nullable(),
  updatedAt: z.string().datetime({ offset: true }),
};

export const SystemSettingItemSchema = z.discriminatedUnion('key', [
  z
    .object({
      key: z.literal('instance.name'),
      value: SystemSettingValueSchemas['instance.name'],
      ...settingMetaShape,
    })
    .strict(),
  z
    .object({
      key: z.literal('instance.defaultLocale'),
      value: SystemSettingValueSchemas['instance.defaultLocale'],
      ...settingMetaShape,
    })
    .strict(),
  z
    .object({
      key: z.literal('security.passwordPolicy'),
      value: SystemSettingValueSchemas['security.passwordPolicy'],
      ...settingMetaShape,
    })
    .strict(),
  z
    .object({
      key: z.literal('security.sessionTtlHours'),
      value: SystemSettingValueSchemas['security.sessionTtlHours'],
      ...settingMetaShape,
    })
    .strict(),
  z
    .object({
      key: z.literal('audit.retentionDays'),
      value: SystemSettingValueSchemas['audit.retentionDays'],
      ...settingMetaShape,
    })
    .strict(),
  z
    .object({
      key: z.literal('conversation.retentionDays'),
      value: SystemSettingValueSchemas['conversation.retentionDays'],
      ...settingMetaShape,
    })
    .strict(),
  z
    .object({
      key: z.literal('taskEvent.retentionDays'),
      value: SystemSettingValueSchemas['taskEvent.retentionDays'],
      ...settingMetaShape,
    })
    .strict(),
  z
    .object({
      key: z.literal('modelUsage.retentionDays'),
      value: SystemSettingValueSchemas['modelUsage.retentionDays'],
      ...settingMetaShape,
    })
    .strict(),
  z
    .object({
      key: z.literal('explorationResult.retentionDays'),
      value: SystemSettingValueSchemas['explorationResult.retentionDays'],
      ...settingMetaShape,
    })
    .strict(),
  z
    .object({
      key: z.literal('model.defaultModelId'),
      value: SystemSettingValueSchemas['model.defaultModelId'],
      ...settingMetaShape,
    })
    .strict(),
  z
    .object({
      key: z.literal('agent.maxActiveTasksPerUser'),
      value: SystemSettingValueSchemas['agent.maxActiveTasksPerUser'],
      ...settingMetaShape,
    })
    .strict(),
  z
    .object({
      key: z.literal('agent.maxActiveTasksGlobal'),
      value: SystemSettingValueSchemas['agent.maxActiveTasksGlobal'],
      ...settingMetaShape,
    })
    .strict(),
  z
    .object({
      key: z.literal('agent.taskRateLimitPerUserPerMinute'),
      value: SystemSettingValueSchemas['agent.taskRateLimitPerUserPerMinute'],
      ...settingMetaShape,
    })
    .strict(),
  z
    .object({
      key: z.literal('agent.maxModelCallsPerTask'),
      value: SystemSettingValueSchemas['agent.maxModelCallsPerTask'],
      ...settingMetaShape,
    })
    .strict(),
  z
    .object({
      key: z.literal('agent.maxModelRetriesPerStep'),
      value: SystemSettingValueSchemas['agent.maxModelRetriesPerStep'],
      ...settingMetaShape,
    })
    .strict(),
  z
    .object({
      key: z.literal('agent.maxToolCallsPerTask'),
      value: SystemSettingValueSchemas['agent.maxToolCallsPerTask'],
      ...settingMetaShape,
    })
    .strict(),
  z
    .object({
      key: z.literal('agent.maxInputBytes'),
      value: SystemSettingValueSchemas['agent.maxInputBytes'],
      ...settingMetaShape,
    })
    .strict(),
  z
    .object({
      key: z.literal('agent.maxOutputTokens'),
      value: SystemSettingValueSchemas['agent.maxOutputTokens'],
      ...settingMetaShape,
    })
    .strict(),
  z
    .object({
      key: z.literal('agent.taskTimeoutMs'),
      value: SystemSettingValueSchemas['agent.taskTimeoutMs'],
      ...settingMetaShape,
    })
    .strict(),
  z
    .object({
      key: z.literal('agent.modelRequestTimeoutMs'),
      value: SystemSettingValueSchemas['agent.modelRequestTimeoutMs'],
      ...settingMetaShape,
    })
    .strict(),
  z
    .object({
      key: z.literal('agent.upstreamIdleTimeoutMs'),
      value: SystemSettingValueSchemas['agent.upstreamIdleTimeoutMs'],
      ...settingMetaShape,
    })
    .strict(),
  z
    .object({
      key: z.literal('agent.cancelGraceMs'),
      value: SystemSettingValueSchemas['agent.cancelGraceMs'],
      ...settingMetaShape,
    })
    .strict(),
  z
    .object({
      key: z.literal('exploration.maxModelRows'),
      value: SystemSettingValueSchemas['exploration.maxModelRows'],
      ...settingMetaShape,
    })
    .strict(),
  z
    .object({
      key: z.literal('exploration.maxModelBytes'),
      value: SystemSettingValueSchemas['exploration.maxModelBytes'],
      ...settingMetaShape,
    })
    .strict(),
  z
    .object({
      key: z.literal('exploration.maxModelCellChars'),
      value: SystemSettingValueSchemas['exploration.maxModelCellChars'],
      ...settingMetaShape,
    })
    .strict(),
  z
    .object({
      key: z.literal('exploration.exportMaxRows'),
      value: SystemSettingValueSchemas['exploration.exportMaxRows'],
      ...settingMetaShape,
    })
    .strict(),
  z
    .object({
      key: z.literal('exploration.exportMaxBytes'),
      value: SystemSettingValueSchemas['exploration.exportMaxBytes'],
      ...settingMetaShape,
    })
    .strict(),
  z
    .object({
      key: z.literal('exploration.exportRateLimitPerUserPerMinute'),
      value: SystemSettingValueSchemas['exploration.exportRateLimitPerUserPerMinute'],
      ...settingMetaShape,
    })
    .strict(),
]);
export type SystemSettingItem = z.infer<typeof SystemSettingItemSchema>;

export const SystemSettingsResponseSchema = z
  .object({
    items: z.array(SystemSettingItemSchema),
  })
  .strict();
export type SystemSettingsResponse = z.infer<typeof SystemSettingsResponseSchema>;

export const UpdateSystemSettingItemSchema = z.discriminatedUnion('key', [
  z
    .object({
      key: z.literal('instance.name'),
      value: SystemSettingValueSchemas['instance.name'],
      version: z.number().int().min(1),
    })
    .strict(),
  z
    .object({
      key: z.literal('instance.defaultLocale'),
      value: SystemSettingValueSchemas['instance.defaultLocale'],
      version: z.number().int().min(1),
    })
    .strict(),
  z
    .object({
      key: z.literal('security.passwordPolicy'),
      value: SystemSettingValueSchemas['security.passwordPolicy'],
      version: z.number().int().min(1),
    })
    .strict(),
  z
    .object({
      key: z.literal('security.sessionTtlHours'),
      value: SystemSettingValueSchemas['security.sessionTtlHours'],
      version: z.number().int().min(1),
    })
    .strict(),
  z
    .object({
      key: z.literal('audit.retentionDays'),
      value: SystemSettingValueSchemas['audit.retentionDays'],
      version: z.number().int().min(1),
    })
    .strict(),
  z
    .object({
      key: z.literal('conversation.retentionDays'),
      value: SystemSettingValueSchemas['conversation.retentionDays'],
      version: z.number().int().min(1),
    })
    .strict(),
  z
    .object({
      key: z.literal('taskEvent.retentionDays'),
      value: SystemSettingValueSchemas['taskEvent.retentionDays'],
      version: z.number().int().min(1),
    })
    .strict(),
  z
    .object({
      key: z.literal('modelUsage.retentionDays'),
      value: SystemSettingValueSchemas['modelUsage.retentionDays'],
      version: z.number().int().min(1),
    })
    .strict(),
  z
    .object({
      key: z.literal('explorationResult.retentionDays'),
      value: SystemSettingValueSchemas['explorationResult.retentionDays'],
      version: z.number().int().min(1),
    })
    .strict(),
  z
    .object({
      key: z.literal('model.defaultModelId'),
      value: SystemSettingValueSchemas['model.defaultModelId'],
      version: z.number().int().min(1),
    })
    .strict(),
  z
    .object({
      key: z.literal('agent.maxActiveTasksPerUser'),
      value: SystemSettingValueSchemas['agent.maxActiveTasksPerUser'],
      version: z.number().int().min(1),
    })
    .strict(),
  z
    .object({
      key: z.literal('agent.maxActiveTasksGlobal'),
      value: SystemSettingValueSchemas['agent.maxActiveTasksGlobal'],
      version: z.number().int().min(1),
    })
    .strict(),
  z
    .object({
      key: z.literal('agent.taskRateLimitPerUserPerMinute'),
      value: SystemSettingValueSchemas['agent.taskRateLimitPerUserPerMinute'],
      version: z.number().int().min(1),
    })
    .strict(),
  z
    .object({
      key: z.literal('agent.maxModelCallsPerTask'),
      value: SystemSettingValueSchemas['agent.maxModelCallsPerTask'],
      version: z.number().int().min(1),
    })
    .strict(),
  z
    .object({
      key: z.literal('agent.maxModelRetriesPerStep'),
      value: SystemSettingValueSchemas['agent.maxModelRetriesPerStep'],
      version: z.number().int().min(1),
    })
    .strict(),
  z
    .object({
      key: z.literal('agent.maxToolCallsPerTask'),
      value: SystemSettingValueSchemas['agent.maxToolCallsPerTask'],
      version: z.number().int().min(1),
    })
    .strict(),
  z
    .object({
      key: z.literal('agent.maxInputBytes'),
      value: SystemSettingValueSchemas['agent.maxInputBytes'],
      version: z.number().int().min(1),
    })
    .strict(),
  z
    .object({
      key: z.literal('agent.maxOutputTokens'),
      value: SystemSettingValueSchemas['agent.maxOutputTokens'],
      version: z.number().int().min(1),
    })
    .strict(),
  z
    .object({
      key: z.literal('agent.taskTimeoutMs'),
      value: SystemSettingValueSchemas['agent.taskTimeoutMs'],
      version: z.number().int().min(1),
    })
    .strict(),
  z
    .object({
      key: z.literal('agent.modelRequestTimeoutMs'),
      value: SystemSettingValueSchemas['agent.modelRequestTimeoutMs'],
      version: z.number().int().min(1),
    })
    .strict(),
  z
    .object({
      key: z.literal('agent.upstreamIdleTimeoutMs'),
      value: SystemSettingValueSchemas['agent.upstreamIdleTimeoutMs'],
      version: z.number().int().min(1),
    })
    .strict(),
  z
    .object({
      key: z.literal('agent.cancelGraceMs'),
      value: SystemSettingValueSchemas['agent.cancelGraceMs'],
      version: z.number().int().min(1),
    })
    .strict(),
  z
    .object({
      key: z.literal('exploration.maxModelRows'),
      value: SystemSettingValueSchemas['exploration.maxModelRows'],
      version: z.number().int().min(1),
    })
    .strict(),
  z
    .object({
      key: z.literal('exploration.maxModelBytes'),
      value: SystemSettingValueSchemas['exploration.maxModelBytes'],
      version: z.number().int().min(1),
    })
    .strict(),
  z
    .object({
      key: z.literal('exploration.maxModelCellChars'),
      value: SystemSettingValueSchemas['exploration.maxModelCellChars'],
      version: z.number().int().min(1),
    })
    .strict(),
  z
    .object({
      key: z.literal('exploration.exportMaxRows'),
      value: SystemSettingValueSchemas['exploration.exportMaxRows'],
      version: z.number().int().min(1),
    })
    .strict(),
  z
    .object({
      key: z.literal('exploration.exportMaxBytes'),
      value: SystemSettingValueSchemas['exploration.exportMaxBytes'],
      version: z.number().int().min(1),
    })
    .strict(),
  z
    .object({
      key: z.literal('exploration.exportRateLimitPerUserPerMinute'),
      value: SystemSettingValueSchemas['exploration.exportRateLimitPerUserPerMinute'],
      version: z.number().int().min(1),
    })
    .strict(),
]);
export type UpdateSystemSettingItem = z.infer<typeof UpdateSystemSettingItemSchema>;

export const UpdateSystemSettingsRequestSchema = z
  .object({
    items: z.array(UpdateSystemSettingItemSchema).min(1).max(SYSTEM_SETTING_KEYS.length),
  })
  .strict()
  .superRefine((data, ctx) => {
    const seen = new Set<SystemSettingKey>();
    for (let i = 0; i < data.items.length; i++) {
      const item = data.items[i]!;
      if (seen.has(item.key)) {
        ctx.addIssue({
          code: 'custom',
          path: ['items', i, 'key'],
          message: `Duplicate setting key: ${item.key}`,
        });
      }
      seen.add(item.key);
    }
  });
export type UpdateSystemSettingsRequest = z.infer<typeof UpdateSystemSettingsRequestSchema>;

export const PublicSystemInfoSchema = z
  .object({
    instanceName: SystemSettingValueSchemas['instance.name'],
    defaultLocale: SystemSettingValueSchemas['instance.defaultLocale'],
    passwordPolicy: PasswordPolicySchema,
  })
  .strict();
export type PublicSystemInfo = z.infer<typeof PublicSystemInfoSchema>;

export const OperationAuditOutcomeSchema = z.enum(['allowed', 'denied', 'failed']);
export type OperationAuditOutcome = z.infer<typeof OperationAuditOutcomeSchema>;

export const AccessAuditOutcomeSchema = z.enum(['allowed', 'denied']);
export type AccessAuditOutcome = z.infer<typeof AccessAuditOutcomeSchema>;

function validateTimeRange(
  data: { readonly from?: string; readonly to?: string },
  ctx: z.RefinementCtx,
): void {
  if (data.from && data.to) {
    const fromMs = Date.parse(data.from);
    const toMs = Date.parse(data.to);
    if (!Number.isNaN(fromMs) && !Number.isNaN(toMs) && fromMs > toMs) {
      ctx.addIssue({
        code: 'custom',
        path: ['from'],
        message: 'Start time must not be after end time',
      });
    }
  }
}

export const OperationAuditQuerySchema = z
  .object({
    from: z.string().datetime({ offset: true }).optional(),
    to: z.string().datetime({ offset: true }).optional(),
    actor: z.string().trim().min(1).max(128).optional(),
    action: z.string().trim().min(1).max(128).optional(),
    outcome: OperationAuditOutcomeSchema.optional(),
    traceId: z.string().trim().min(1).max(128).optional(),
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(200).default(20),
  })
  .strict()
  .superRefine(validateTimeRange);
export type OperationAuditQuery = z.infer<typeof OperationAuditQuerySchema>;

export const OperationAuditItemSchema = z
  .object({
    id: z.string().uuid(),
    occurredAt: z.string().datetime({ offset: true }),
    traceId: z.string().nullable(),
    actorUserId: z.string().uuid().nullable(),
    actorUsername: z.string().nullable(),
    action: z.string(),
    resourceKind: z.string().nullable(),
    resourceId: z.string().nullable(),
    outcome: OperationAuditOutcomeSchema,
    httpMethod: z.string().nullable(),
    httpPath: z.string().nullable(),
    ipAddress: z.string().nullable(),
    userAgent: z.string().nullable(),
    detail: z.record(z.string(), z.unknown()).nullable(),
  })
  .strict();
export type OperationAuditItem = z.infer<typeof OperationAuditItemSchema>;

export const OperationAuditListResponseSchema = paginatedResponseSchema(OperationAuditItemSchema);
export type OperationAuditListResponse = z.infer<typeof OperationAuditListResponseSchema>;

export const AccessAuditQuerySchema = z
  .object({
    from: z.string().datetime({ offset: true }).optional(),
    to: z.string().datetime({ offset: true }).optional(),
    username: z.string().trim().min(1).max(128).optional(),
    eventType: z.string().trim().min(1).max(64).optional(),
    outcome: AccessAuditOutcomeSchema.optional(),
    traceId: z.string().trim().min(1).max(128).optional(),
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(200).default(20),
  })
  .strict()
  .superRefine(validateTimeRange);
export type AccessAuditQuery = z.infer<typeof AccessAuditQuerySchema>;

export const AccessAuditItemSchema = z
  .object({
    id: z.string().uuid(),
    occurredAt: z.string().datetime({ offset: true }),
    traceId: z.string().nullable(),
    eventType: z.string(),
    userId: z.string().uuid().nullable(),
    usernameAttempted: z.string().nullable(),
    sessionId: z.string().uuid().nullable(),
    outcome: AccessAuditOutcomeSchema,
    reasonCode: z.string().nullable(),
    ipAddress: z.string().nullable(),
    userAgent: z.string().nullable(),
  })
  .strict();
export type AccessAuditItem = z.infer<typeof AccessAuditItemSchema>;

export const AccessAuditListResponseSchema = paginatedResponseSchema(AccessAuditItemSchema);
export type AccessAuditListResponse = z.infer<typeof AccessAuditListResponseSchema>;

export const AuditRetentionPurgeResponseSchema = z
  .object({
    retentionDays: z.number().int().min(7).max(365),
    cutoff: z.string().datetime({ offset: true }),
    deletedOperations: z.number().int().min(0),
    deletedAccess: z.number().int().min(0),
  })
  .strict();
export type AuditRetentionPurgeResponse = z.infer<typeof AuditRetentionPurgeResponseSchema>;

export const DataRetentionPurgeResponseSchema = z
  .object({
    conversationRetentionDays: z.number().int().min(7).max(3650),
    conversationCutoff: z.string().datetime({ offset: true }),
    deletedConversations: z.number().int().min(0),
    skippedActiveConversations: z.number().int().min(0),
    taskEventRetentionDays: z.number().int().min(7).max(3650),
    taskEventCutoff: z.string().datetime({ offset: true }),
    deletedTaskEvents: z.number().int().min(0),
    modelUsageRetentionDays: z.number().int().min(7).max(3650),
    modelUsageCutoff: z.string().datetime({ offset: true }),
    deletedModelUsage: z.number().int().min(0),
    rateBucketCutoff: z.string().datetime({ offset: true }),
    deletedRateBuckets: z.number().int().min(0),
    explorationResultRetentionDays: z.number().int().min(1).max(90).optional(),
    explorationResultCutoff: z.string().datetime({ offset: true }).optional(),
    purgedExplorationResults: z.number().int().min(0).optional(),
  })
  .strict();
export type DataRetentionPurgeResponse = z.infer<typeof DataRetentionPurgeResponseSchema>;
