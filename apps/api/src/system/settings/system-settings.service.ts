import {
  DEFAULT_LOCALE,
  DEFAULT_SYSTEM_SETTINGS,
  SYSTEM_SETTING_KEYS,
  SystemSettingValueSchemas,
  normalizeLocale,
  type DefaultModelSettingResponse,
  type Locale,
  type PasswordPolicy,
  type PublicSystemInfo,
  type SystemSettingItem,
  type SystemSettingKey,
  type SystemSettingsResponse,
  type UpdateSystemSettingItem,
} from '@abi/shared';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { CLOCK, type Clock } from '../../core/clock/clock.js';
import { SystemSettingEntity } from '../../core/database/entities/system-setting.entity.js';
import { toIsoString, unpackMutationRows } from '../../core/database/pg-helpers.js';
import { PlatformDatabaseService } from '../../core/database/platform-database.service.js';
import { setDefaultLocaleResolver } from '../../core/http/default-locale.hook.js';
import type { ActorAuditMeta } from '../../core/http/mutation-meta.js';
import { emitStructuredLog } from '../../core/logging/structured-logger.js';
import { AuthorizationService } from '../../identity/index.js';
import { AuditWriteService } from '../audit/audit-write.service.js';

interface SettingRow {
  key: SystemSettingKey;
  value: unknown;
  version: number;
  updated_by: string | null;
  updated_at: Date | string;
}

const SETTING_ORDER = new Map<SystemSettingKey, number>(
  SYSTEM_SETTING_KEYS.map((key, index) => [key, index]),
);

function parseSettingItem(row: SettingRow): SystemSettingItem {
  const schema = SystemSettingValueSchemas[row.key];
  const parsed = schema.safeParse(row.value);
  const value = parsed.success ? parsed.data : DEFAULT_SYSTEM_SETTINGS[row.key];
  const updatedAt = toIsoString(row.updated_at);

  return {
    key: row.key,
    value,
    version: row.version,
    updatedBy: row.updated_by,
    updatedAt,
  } as SystemSettingItem;
}

@Injectable()
export class SystemSettingsService implements OnModuleInit, OnModuleDestroy {
  private cachedDefaultLocale: Locale = DEFAULT_LOCALE;
  private readonly localeResolver = () => this.cachedDefaultLocale;

  constructor(
    @Inject(PlatformDatabaseService) private readonly db: PlatformDatabaseService,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(AuthorizationService) private readonly authz: AuthorizationService,
    @Inject(AuditWriteService) private readonly audit: AuditWriteService,
  ) {
    setDefaultLocaleResolver(this.localeResolver);
  }

  async onModuleInit(): Promise<void> {
    await this.refreshDefaultLocaleCache();
  }

  onModuleDestroy(): void {
    setDefaultLocaleResolver(null);
  }

  getCachedDefaultLocale(): Locale {
    return this.cachedDefaultLocale;
  }

  async refreshDefaultLocaleCache(): Promise<Locale> {
    try {
      const repo = this.db.getRepository(SystemSettingEntity);
      const row = await repo.findOne({ where: { key: 'instance.defaultLocale' } });
      const normalized =
        row && typeof row.value === 'string' ? normalizeLocale(row.value) : null;
      this.cachedDefaultLocale = normalized ?? DEFAULT_SYSTEM_SETTINGS['instance.defaultLocale'];
    } catch (error) {
      const message =
        error instanceof Error ? error.message : 'Unable to refresh default locale setting';
      emitStructuredLog('warn', SystemSettingsService.name, message);
    }
    return this.cachedDefaultLocale;
  }

  async getPublicInfo(): Promise<PublicSystemInfo> {
    const rows = await this.db.query<Pick<SettingRow, 'key' | 'value'>>(
      `SELECT key, value
       FROM abi_system_setting
       WHERE key IN ('instance.name', 'instance.defaultLocale', 'security.passwordPolicy')`,
    );

    let instanceName: string = DEFAULT_SYSTEM_SETTINGS['instance.name'];
    let defaultLocale: Locale = DEFAULT_SYSTEM_SETTINGS['instance.defaultLocale'];
    let passwordPolicy: PasswordPolicy = DEFAULT_SYSTEM_SETTINGS['security.passwordPolicy'];

    for (const row of rows) {
      if (row.key === 'instance.name') {
        const parsed = SystemSettingValueSchemas['instance.name'].safeParse(row.value);
        if (parsed.success) {
          instanceName = parsed.data;
        }
      } else if (row.key === 'instance.defaultLocale') {
        const parsed = SystemSettingValueSchemas['instance.defaultLocale'].safeParse(row.value);
        if (parsed.success) {
          defaultLocale = parsed.data;
        }
      } else if (row.key === 'security.passwordPolicy') {
        const parsed = SystemSettingValueSchemas['security.passwordPolicy'].safeParse(row.value);
        if (parsed.success) {
          passwordPolicy = parsed.data;
        }
      }
    }

    this.cachedDefaultLocale = defaultLocale;
    return { instanceName, defaultLocale, passwordPolicy };
  }

  async getSettings(manager?: EntityManager): Promise<SystemSettingsResponse> {
    const rows = await this.db.query<SettingRow>(
      `SELECT key, value, version, updated_by, updated_at
       FROM abi_system_setting`,
      [],
      manager,
    );

    const items = rows
      .filter((row): row is SettingRow => SETTING_ORDER.has(row.key))
      .map(parseSettingItem)
      .sort((a, b) => (SETTING_ORDER.get(a.key) ?? 0) - (SETTING_ORDER.get(b.key) ?? 0));

    const localeItem = items.find((item) => item.key === 'instance.defaultLocale');
    if (localeItem && localeItem.key === 'instance.defaultLocale' && !manager) {
      this.cachedDefaultLocale = localeItem.value;
    }

    return { items };
  }

  async getDefaultModelSetting(manager?: EntityManager): Promise<DefaultModelSettingResponse> {
    const rows = await this.db.query<SettingRow>(
      `SELECT key, value, version, updated_by, updated_at
       FROM abi_system_setting
       WHERE key = 'model.defaultModelId'`,
      [],
      manager,
    );
    const row = rows[0];
    if (!row) {
      throw new NotFoundException({
        errorCode: 'NOT_FOUND',
        messageKey: 'system.settingNotFound',
      });
    }
    const parsed = SystemSettingValueSchemas['model.defaultModelId'].safeParse(row.value);
    return {
      modelId: parsed.success ? parsed.data : null,
      version: row.version,
      updatedBy: row.updated_by,
      updatedAt: toIsoString(row.updated_at),
    };
  }

  async updateDefaultModelSetting(
    modelId: string | null,
    version: number,
    actor: ActorAuditMeta,
  ): Promise<DefaultModelSettingResponse> {
    await this.updateSettings([{ key: 'model.defaultModelId', value: modelId, version }], actor);
    return this.getDefaultModelSetting();
  }

  async updateSettings(
    items: readonly UpdateSystemSettingItem[],
    actor: ActorAuditMeta,
  ): Promise<SystemSettingsResponse> {
    const seen = new Set<SystemSettingKey>();
    for (const item of items) {
      if (seen.has(item.key)) {
        throw new BadRequestException({
          errorCode: 'VALIDATION_ERROR',
          messageKey: 'system.duplicateSettingKey',
        });
      }
      seen.add(item.key);
    }

    if (seen.has('model.defaultModelId')) {
      const hasModelManage = await this.authz.hasPermissions(actor.userId ?? '', ['model.manage']);
      if (!hasModelManage) {
        throw new ForbiddenException({
          errorCode: 'FORBIDDEN',
          messageKey: 'error.FORBIDDEN',
        });
      }
    }

    const now = this.clock.now();
    let nextDefaultLocale: Locale | null = null;

    const response = await this.db.runInTransaction(async (manager) => {
      for (const item of items) {
        if (item.key === 'model.defaultModelId' && item.value !== null) {
          const modelRows = await this.db.query<{
            id: string;
            status: string;
            provider_status: string;
          }>(
            `SELECT m.id, m.status, p.status AS provider_status
             FROM abi_model m
             INNER JOIN abi_model_provider p ON p.id = m.provider_id
             WHERE m.id = $1
             FOR SHARE`,
            [item.value],
            manager,
          );
          const targetModel = modelRows[0];
          if (!targetModel) {
            throw new NotFoundException({
              errorCode: 'NOT_FOUND',
              messageKey: 'model.notFound',
            });
          }
          if (targetModel.status === 'archived') {
            throw new ConflictException({
              errorCode: 'CONFLICT',
              messageKey: 'model.archived',
            });
          }
          if (targetModel.provider_status === 'archived') {
            throw new ConflictException({
              errorCode: 'CONFLICT',
              messageKey: 'model.providerArchived',
            });
          }
        }

        const lockedRows = await this.db.query<SettingRow>(
          `SELECT key, value, version, updated_by, updated_at
           FROM abi_system_setting
           WHERE key = $1
           FOR UPDATE`,
          [item.key],
          manager,
        );
        const current = lockedRows[0];
        if (!current) {
          throw new NotFoundException({
            errorCode: 'NOT_FOUND',
            messageKey: 'system.settingNotFound',
          });
        }

        if (current.version !== item.version) {
          throw new ConflictException({
            errorCode: 'CONFLICT',
            messageKey: 'system.settingVersionConflict',
            errors: [
              {
                field: item.key,
                code: 'VERSION_CONFLICT',
                message: `Expected version ${item.version}, current version is ${current.version}`,
              },
            ],
          });
        }

        const updatedRaw = await this.db.query(
          `UPDATE abi_system_setting
           SET value = $1::jsonb,
               version = version + 1,
               updated_by = $2,
               updated_at = $3
           WHERE key = $4 AND version = $5
           RETURNING key, value, version, updated_by, updated_at`,
          [JSON.stringify(item.value), actor.userId, now, item.key, item.version],
          manager,
        );
        const updated = unpackMutationRows<SettingRow>(updatedRaw)[0];
        if (!updated) {
          throw new ConflictException({
            errorCode: 'CONFLICT',
            messageKey: 'system.settingVersionConflict',
          });
        }

        await this.audit.recordOperation(
          {
            occurredAt: now,
            actorUserId: actor.userId,
            actorUsername: actor.username,
            action: 'system.settings.update',
            resourceKind: 'system_setting',
            resourceId: item.key,
            outcome: 'allowed',
            httpMethod: actor.httpMethod,
            httpPath: actor.httpPath,
            ipAddress: actor.ipAddress,
            userAgent: actor.userAgent,
            detail: {
              key: item.key,
              before: current.value,
              after: item.value,
              previousVersion: current.version,
              nextVersion: updated.version,
            },
          },
          manager,
        );

        if (item.key === 'instance.defaultLocale') {
          nextDefaultLocale = item.value;
        }
      }

      return this.getSettings(manager);
    });

    if (nextDefaultLocale) {
      this.cachedDefaultLocale = nextDefaultLocale;
    }

    return response;
  }
}
