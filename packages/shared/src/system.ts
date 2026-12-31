import { z } from 'zod';
import { paginatedResponseSchema } from './http.js';
import { LocaleSchema, type Locale } from './i18n.js';

export const SYSTEM_SETTING_KEYS = [
  'instance.name',
  'instance.defaultLocale',
  'security.passwordPolicy',
  'security.sessionTtlHours',
  'audit.retentionDays',
  'conversation.retentionDays',
  'taskEvent.retentionDays',
  'modelUsage.retentionDays',
  'model.defaultModelId',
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
  'model.defaultModelId': z.string().uuid().nullable(),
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
  'model.defaultModelId': string | null;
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
  'model.defaultModelId': null,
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
      key: z.literal('model.defaultModelId'),
      value: SystemSettingValueSchemas['model.defaultModelId'],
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
      key: z.literal('model.defaultModelId'),
      value: SystemSettingValueSchemas['model.defaultModelId'],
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
  })
  .strict();
export type DataRetentionPurgeResponse = z.infer<typeof DataRetentionPurgeResponseSchema>;
