import { describe, expect, it } from 'vitest';
import {
  AccessAuditItemSchema,
  AccessAuditListResponseSchema,
  AccessAuditOutcomeSchema,
  AccessAuditQuerySchema,
  AuditRetentionPurgeResponseSchema,
  DEFAULT_SYSTEM_SETTINGS,
  DataRetentionPurgeResponseSchema,
  OperationAuditItemSchema,
  OperationAuditListResponseSchema,
  OperationAuditOutcomeSchema,
  OperationAuditQuerySchema,
  PasswordPolicySchema,
  PublicSystemInfoSchema,
  SYSTEM_SETTING_KEYS,
  SystemSettingItemSchema,
  SystemSettingKeySchema,
  SystemSettingsResponseSchema,
  UpdateSystemSettingItemSchema,
  UpdateSystemSettingsRequestSchema,
} from '../system.js';

describe('@abi/shared system settings and audit contracts', () => {
  it('defines the canonical system settings including model.defaultModelId and valid defaults', () => {
    expect(SYSTEM_SETTING_KEYS).toEqual([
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
    ]);
    expect(SystemSettingKeySchema.safeParse('instance.name').success).toBe(true);
    expect(SystemSettingKeySchema.safeParse('conversation.retentionDays').success).toBe(true);
    expect(SystemSettingKeySchema.safeParse('taskEvent.retentionDays').success).toBe(true);
    expect(SystemSettingKeySchema.safeParse('modelUsage.retentionDays').success).toBe(true);
    expect(SystemSettingKeySchema.safeParse('explorationResult.retentionDays').success).toBe(true);
    expect(SystemSettingKeySchema.safeParse('exploration.maxModelRows').success).toBe(true);
    expect(SystemSettingKeySchema.safeParse('exploration.maxModelBytes').success).toBe(true);
    expect(SystemSettingKeySchema.safeParse('exploration.maxModelCellChars').success).toBe(true);
    expect(SystemSettingKeySchema.safeParse('exploration.exportMaxRows').success).toBe(true);
    expect(SystemSettingKeySchema.safeParse('exploration.exportMaxBytes').success).toBe(true);
    expect(
      SystemSettingKeySchema.safeParse('exploration.exportRateLimitPerUserPerMinute').success,
    ).toBe(true);
    expect(SystemSettingKeySchema.safeParse('model.defaultModelId').success).toBe(true);
    expect(SystemSettingKeySchema.safeParse('agent.maxModelCallsPerTask').success).toBe(true);
    expect(SystemSettingKeySchema.safeParse('legacy.notification.enabled').success).toBe(false);

    expect(DEFAULT_SYSTEM_SETTINGS['instance.name']).toBe('ABI');
    expect(DEFAULT_SYSTEM_SETTINGS['instance.defaultLocale']).toBe('zh-CN');
    expect(PasswordPolicySchema.parse(DEFAULT_SYSTEM_SETTINGS['security.passwordPolicy'])).toEqual({
      minLength: 8,
      requireCharClasses: 0,
      forbiddenUsername: true,
    });
    expect(DEFAULT_SYSTEM_SETTINGS['security.sessionTtlHours']).toBe(168);
    expect(DEFAULT_SYSTEM_SETTINGS['audit.retentionDays']).toBe(90);
    expect(DEFAULT_SYSTEM_SETTINGS['conversation.retentionDays']).toBe(180);
    expect(DEFAULT_SYSTEM_SETTINGS['taskEvent.retentionDays']).toBe(30);
    expect(DEFAULT_SYSTEM_SETTINGS['modelUsage.retentionDays']).toBe(365);
    expect(DEFAULT_SYSTEM_SETTINGS['explorationResult.retentionDays']).toBe(7);
    expect(DEFAULT_SYSTEM_SETTINGS['model.defaultModelId']).toBeNull();
    expect(DEFAULT_SYSTEM_SETTINGS['agent.maxActiveTasksPerUser']).toBe(2);
    expect(DEFAULT_SYSTEM_SETTINGS['agent.maxActiveTasksGlobal']).toBe(8);
    expect(DEFAULT_SYSTEM_SETTINGS['agent.taskRateLimitPerUserPerMinute']).toBe(20);
    expect(DEFAULT_SYSTEM_SETTINGS['agent.maxModelCallsPerTask']).toBe(10);
    expect(DEFAULT_SYSTEM_SETTINGS['agent.maxModelRetriesPerStep']).toBe(2);
    expect(DEFAULT_SYSTEM_SETTINGS['agent.maxToolCallsPerTask']).toBe(15);
    expect(DEFAULT_SYSTEM_SETTINGS['agent.maxInputBytes']).toBe(32_768);
    expect(DEFAULT_SYSTEM_SETTINGS['agent.maxOutputTokens']).toBe(4096);
    expect(DEFAULT_SYSTEM_SETTINGS['agent.taskTimeoutMs']).toBe(180_000);
    expect(DEFAULT_SYSTEM_SETTINGS['agent.modelRequestTimeoutMs']).toBe(90_000);
    expect(DEFAULT_SYSTEM_SETTINGS['agent.upstreamIdleTimeoutMs']).toBe(30_000);
    expect(DEFAULT_SYSTEM_SETTINGS['agent.cancelGraceMs']).toBe(5_000);
    expect(DEFAULT_SYSTEM_SETTINGS['exploration.maxModelRows']).toBe(50);
    expect(DEFAULT_SYSTEM_SETTINGS['exploration.maxModelBytes']).toBe(16_384);
    expect(DEFAULT_SYSTEM_SETTINGS['exploration.maxModelCellChars']).toBe(256);
    expect(DEFAULT_SYSTEM_SETTINGS['exploration.exportMaxRows']).toBe(5_000);
    expect(DEFAULT_SYSTEM_SETTINGS['exploration.exportMaxBytes']).toBe(10_485_760);
    expect(DEFAULT_SYSTEM_SETTINGS['exploration.exportRateLimitPerUserPerMinute']).toBe(5);
  });

  it('enforces password policy bounds and audit outcome enums', () => {
    expect(PasswordPolicySchema.safeParse({ minLength: 7 }).success).toBe(false);
    expect(PasswordPolicySchema.safeParse({ minLength: 65 }).success).toBe(false);
    expect(PasswordPolicySchema.safeParse({ requireCharClasses: 5 }).success).toBe(false);

    expect(OperationAuditOutcomeSchema.options).toEqual(['allowed', 'denied', 'failed']);
    expect(AccessAuditOutcomeSchema.options).toEqual(['allowed', 'denied']);
  });

  it('validates discriminated system setting items and optimistic-lock update requests', () => {
    const validItem = SystemSettingItemSchema.parse({
      key: 'security.sessionTtlHours',
      value: 24,
      version: 2,
      updatedBy: '11111111-1111-4111-8111-111111111111',
      updatedAt: '2026-12-31T10:00:00.000Z',
    });
    expect(validItem.value).toBe(24);
    expect(validItem.version).toBe(2);

    // Rejects mismatched value types for a given key
    expect(
      SystemSettingItemSchema.safeParse({
        key: 'security.sessionTtlHours',
        value: '24',
        version: 1,
        updatedBy: null,
        updatedAt: '2026-12-31T10:00:00.000Z',
      }).success,
    ).toBe(false);

    // Rejects out-of-range values
    expect(
      UpdateSystemSettingItemSchema.safeParse({
        key: 'audit.retentionDays',
        value: 3,
        version: 1,
      }).success,
    ).toBe(false);
    expect(
      UpdateSystemSettingItemSchema.safeParse({
        key: 'conversation.retentionDays',
        value: 6,
        version: 1,
      }).success,
    ).toBe(false);
    expect(
      UpdateSystemSettingItemSchema.safeParse({
        key: 'conversation.retentionDays',
        value: 3651,
        version: 1,
      }).success,
    ).toBe(false);
    expect(
      UpdateSystemSettingItemSchema.safeParse({
        key: 'taskEvent.retentionDays',
        value: 7,
        version: 1,
      }).success,
    ).toBe(true);
    expect(
      UpdateSystemSettingItemSchema.safeParse({
        key: 'modelUsage.retentionDays',
        value: 3650,
        version: 1,
      }).success,
    ).toBe(true);

    // Rejects missing or zero version
    expect(
      UpdateSystemSettingItemSchema.safeParse({
        key: 'instance.name',
        value: 'ABI Corp',
        version: 0,
      }).success,
    ).toBe(false);

    // Rejects duplicate keys in a single batch update
    expect(
      UpdateSystemSettingsRequestSchema.safeParse({
        items: [
          { key: 'instance.name', value: 'A', version: 1 },
          { key: 'instance.name', value: 'B', version: 1 },
        ],
      }).success,
    ).toBe(false);

    // Accepts valid batch update & response
    const update = UpdateSystemSettingsRequestSchema.parse({
      items: [
        { key: 'instance.name', value: 'ABI Analytics', version: 1 },
        { key: 'instance.defaultLocale', value: 'en', version: 1 },
      ],
    });
    expect(update.items).toHaveLength(2);

    expect(
      SystemSettingsResponseSchema.safeParse({
        items: [validItem],
      }).success,
    ).toBe(true);

    expect(
      PublicSystemInfoSchema.parse({
        instanceName: 'ABI Analytics',
        defaultLocale: 'en',
        passwordPolicy: {
          minLength: 12,
          requireCharClasses: 3,
          forbiddenUsername: true,
        },
      }),
    ).toEqual({
      instanceName: 'ABI Analytics',
      defaultLocale: 'en',
      passwordPolicy: {
        minLength: 12,
        requireCharClasses: 3,
        forbiddenUsername: true,
      },
    });
  });

  it('validates operation audit, access audit, and retention purge contracts', () => {
    const opQuery = OperationAuditQuerySchema.parse({
      from: '2026-12-01T00:00:00.000Z',
      to: '2026-12-31T23:59:59.000Z',
      actor: 'admin',
      action: 'system.settings.update',
      outcome: 'allowed',
      traceId: 'trace-123',
      page: '2',
      pageSize: '25',
    });
    expect(opQuery.page).toBe(2);
    expect(opQuery.pageSize).toBe(25);

    expect(
      OperationAuditQuerySchema.safeParse({
        from: '2026-12-31T00:00:00.000Z',
        to: '2026-12-01T00:00:00.000Z',
      }).success,
    ).toBe(false);

    const opItem = OperationAuditItemSchema.parse({
      id: '22222222-2222-4222-8222-222222222222',
      occurredAt: '2026-12-31T10:00:00.000Z',
      traceId: 'trace-123',
      actorUserId: '11111111-1111-4111-8111-111111111111',
      actorUsername: 'admin',
      action: 'system.settings.update',
      resourceKind: 'system_setting',
      resourceId: 'instance.name',
      outcome: 'allowed',
      httpMethod: 'PUT',
      httpPath: '/api/v1/system/settings',
      ipAddress: '127.0.0.1',
      userAgent: 'Vitest',
      detail: { before: 'ABI', after: 'ABI Analytics' },
    });
    expect(
      OperationAuditListResponseSchema.parse({
        items: [opItem],
        total: 1,
        page: 1,
        pageSize: 20,
      }).total,
    ).toBe(1);

    const accessQuery = AccessAuditQuerySchema.parse({
      username: 'alice',
      eventType: 'auth.login',
      outcome: 'denied',
      traceId: 'trace-456',
    });
    expect(accessQuery.page).toBe(1);
    expect(accessQuery.pageSize).toBe(20);

    const accessItem = AccessAuditItemSchema.parse({
      id: '33333333-3333-4333-8333-333333333333',
      occurredAt: '2026-12-31T10:00:00.000Z',
      traceId: 'trace-456',
      eventType: 'auth.login',
      userId: null,
      usernameAttempted: 'alice',
      sessionId: null,
      outcome: 'denied',
      reasonCode: 'INVALID_CREDENTIALS',
      ipAddress: '127.0.0.1',
      userAgent: 'Vitest',
    });
    expect(
      AccessAuditListResponseSchema.parse({
        items: [accessItem],
        total: 1,
        page: 1,
        pageSize: 20,
      }).items[0]?.eventType,
    ).toBe('auth.login');

    expect(
      AuditRetentionPurgeResponseSchema.parse({
        retentionDays: 90,
        cutoff: '2026-10-02T10:00:00.000Z',
        deletedOperations: 4,
        deletedAccess: 7,
      }),
    ).toEqual({
      retentionDays: 90,
      cutoff: '2026-10-02T10:00:00.000Z',
      deletedOperations: 4,
      deletedAccess: 7,
    });

    expect(
      DataRetentionPurgeResponseSchema.parse({
        conversationRetentionDays: 180,
        conversationCutoff: '2026-07-04T10:00:00.000Z',
        deletedConversations: 2,
        skippedActiveConversations: 1,
        taskEventRetentionDays: 30,
        taskEventCutoff: '2026-12-01T10:00:00.000Z',
        deletedTaskEvents: 15,
        modelUsageRetentionDays: 365,
        modelUsageCutoff: '2025-12-31T10:00:00.000Z',
        deletedModelUsage: 40,
        rateBucketCutoff: '2026-12-31T10:00:00.000Z',
        deletedRateBuckets: 9,
      }).deletedConversations,
    ).toBe(2);
  });
});
