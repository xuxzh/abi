import { BadRequestException, ConflictException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../core/config/app-config.js';
import type { PlatformDatabaseService } from '../core/database/platform-database.service.js';
import type { AuditWriteService } from '../system/audit/audit-write.service.js';
import { ModelOutboundGuardService } from './model-outbound-guard.service.js';
import { ModelProvidersService } from './model-providers.service.js';
import { ModelSecretService } from './model-secret.service.js';

function makeConfig(): AppConfig {
  return {
    nodeEnv: 'test',
    port: 3400,
    host: '127.0.0.1',
    platformDbUrl: 'postgresql://abi_app:pw@127.0.0.1:5432/abi_test',
    platformDbPoolMax: 10,
    jwtSecret: 'a'.repeat(32),
    dataSourceSecretKey: Buffer.alloc(32, 1).toString('base64'),
    modelSecretKey: Buffer.alloc(32, 7).toString('base64'),
    bootstrapAdminToken: null,
    accessTokenTtlSeconds: 900,
    authRateLimitEnabled: true,
    authRateLimitWindowSeconds: 300,
    authRateLimitMaxAttempts: 10,
    storagePath: './storage',
    sandboxStatus: 'placeholder',
    modelConfigured: false,
  };
}

function makeProviderRow(overrides: Record<string, unknown> = {}) {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    name: 'Primary OpenAI',
    protocol: 'openai_chat_completions',
    base_url: 'https://api.example.com/v1',
    auth_mode: 'api_key',
    allow_private_http: false,
    extra_header_names: ['X-Tenant'],
    status: 'active',
    config_version: 1,
    has_api_key: true,
    has_extra_headers: true,
    model_count: 1,
    created_at: new Date('2026-12-31T00:00:00.000Z'),
    updated_at: new Date('2026-12-31T00:00:00.000Z'),
    ...overrides,
  };
}

describe('ModelProvidersService', () => {
  const actorId = '99999999-9999-4999-8999-999999999999';

  function createHarness(options: {
    queryImpl: (sql: string, params?: unknown[]) => Promise<unknown[]>;
    dns?: Record<string, Array<{ address: string; family: 4 | 6 }>>;
  }) {
    const query = vi.fn(options.queryImpl);
    const db = {
      query,
      runInTransaction: async <T>(fn: (manager: unknown) => Promise<T>) => fn({}),
    } as unknown as PlatformDatabaseService;

    const secretService = new ModelSecretService(makeConfig(), db);
    const outboundGuard = new ModelOutboundGuardService(
      makeConfig(),
      async (hostname) =>
        options.dns?.[hostname] ?? [{ address: '93.184.216.34', family: 4 }],
    );
    const recordOperation = vi.fn(async () => undefined);
    const recordOperationBestEffort = vi.fn(async () => undefined);
    const auditWrite = {
      recordOperation,
      recordOperationBestEffort,
    } as unknown as AuditWriteService;

    const service = new ModelProvidersService(db, secretService, outboundGuard, auditWrite);
    return { service, query, recordOperation, recordOperationBestEffort, secretService };
  }

  it('rejects reusing stored credentials when changing baseUrl or protocol on update', async () => {
    const providerRow = makeProviderRow();
    const { service } = createHarness({
      queryImpl: async (sql) => {
        if (sql.includes('FROM abi_model_provider p')) {
          return [providerRow];
        }
        return [];
      },
    });

    await expect(
      service.updateProvider(actorId, providerRow.id as string, {
        baseUrl: 'https://other.example.com/v1',
      }),
    ).rejects.toThrow(BadRequestException);

    await expect(
      service.updateProvider(actorId, providerRow.id as string, {
        protocol: 'anthropic_messages',
      }),
    ).rejects.toThrow(BadRequestException);
  });

  it('rejects reusing stored credentials when testing against a changed target', async () => {
    const providerRow = makeProviderRow();
    const { service } = createHarness({
      queryImpl: async (sql) => {
        if (sql.includes('FROM abi_model_provider p')) {
          return [providerRow];
        }
        return [];
      },
    });

    await expect(
      service.testProviderConnection(actorId, providerRow.id as string, {
        baseUrl: 'https://evil.example.com/v1',
      }),
    ).rejects.toThrow(BadRequestException);
  });

  it('preserves credentials and does not invalidate model evidence when renaming only', async () => {
    let providerRow = makeProviderRow();
    const { service, query, recordOperation } = createHarness({
      queryImpl: async (sql) => {
        if (sql.includes('FROM abi_model_provider p')) {
          return [providerRow];
        }
        if (sql.startsWith('UPDATE abi_model_provider')) {
          providerRow = makeProviderRow({ name: 'Renamed Provider' });
          return [];
        }
        return [];
      },
    });

    const updated = await service.updateProvider(actorId, providerRow.id as string, {
      name: 'Renamed Provider',
    });

    expect(updated.name).toBe('Renamed Provider');
    expect(updated.hasApiKey).toBe(true);
    expect(updated.configVersion).toBe(1);
    const invalidatedCall = query.mock.calls.find(([sql]) =>
      String(sql).includes('SET text_ready = false'),
    );
    expect(invalidatedCall).toBeUndefined();
    expect(recordOperation).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'model_provider.updated',
        detail: expect.objectContaining({
          targetChanged: false,
          credentialsRotated: false,
          capabilityEvidenceInvalidated: false,
        }),
      }),
      expect.anything(),
    );
  });

  it('archives provider, cascades child models, and deletes all provider secrets', async () => {
    let providerRow = makeProviderRow();
    const { service, recordOperation } = createHarness({
      queryImpl: async (sql) => {
        if (sql.includes('FROM abi_model_provider p')) {
          return [providerRow];
        }
        if (sql.includes('UPDATE abi_model_provider')) {
          providerRow = makeProviderRow({
            status: 'archived',
            config_version: 2,
            has_api_key: false,
            has_extra_headers: false,
            extra_header_names: [],
            model_count: 0,
          });
          return [];
        }
        if (sql.includes('UPDATE abi_model') && sql.includes("SET status = 'archived'")) {
          return [{ id: 'aaaa' }, { id: 'bbbb' }];
        }
        if (sql.includes('DELETE FROM abi_model_provider_secret')) {
          return [
            { provider_id: providerRow.id },
            { provider_id: providerRow.id },
          ];
        }
        return [];
      },
    });

    const result = await service.archiveProvider(actorId, providerRow.id as string);
    expect(result.provider.status).toBe('archived');
    expect(result.provider.hasApiKey).toBe(false);
    expect(result.provider.hasExtraHeaders).toBe(false);
    expect(result.archivedModelCount).toBe(2);
    expect(result.clearedSecretCount).toBe(2);
    expect(recordOperation).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'model_provider.archived',
        detail: expect.objectContaining({
          archivedModelCount: 2,
          clearedSecretCount: 2,
        }),
      }),
      expect.anything(),
    );
  });

  it('refuses modifying an archived provider', async () => {
    const archivedRow = makeProviderRow({ status: 'archived' });
    const { service } = createHarness({
      queryImpl: async (sql) => {
        if (sql.includes('FROM abi_model_provider p')) {
          return [archivedRow];
        }
        return [];
      },
    });

    await expect(
      service.updateProvider(actorId, archivedRow.id as string, { name: 'Try Edit' }),
    ).rejects.toThrow(ConflictException);
    await expect(
      service.setProviderStatus(actorId, archivedRow.id as string, 'active'),
    ).rejects.toThrow(ConflictException);
  });
});
