import {
  hasProviderTargetChanged,
  isModelChatReady,
  normalizeProviderBaseUrl,
  type ArchiveModelProviderResponse,
  type AvailableModelCatalogResponse,
  type AvailableModelItem,
  type CreateModelProviderRequest,
  type CreateModelRequest,
  type ModelCurrency,
  type ModelListResponse,
  type ModelProbeStatus,
  type ModelProviderAuthMode,
  type ModelProviderListResponse,
  type ModelProviderProtocol,
  type ModelProviderStatus,
  type ModelProviderSummary,
  type ModelStatus,
  type ModelSummary,
  type TestModelProviderConnectionRequest,
  type TestModelProviderConnectionResponse,
  type UpdateModelProviderRequest,
  type UpdateModelRequest,
} from '@abi/shared';
import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { PlatformDatabaseService } from '../core/database/platform-database.service.js';
import { unpackMutationRows } from '../core/database/pg-helpers.js';
import type { MutationAuditMeta } from '../core/http/mutation-meta.js';
import { currentTraceId } from '../core/http/request-context.js';
import { SecurityInvalidationService } from '../core/runtime/security-invalidation.service.js';
import { AuditWriteService } from '../system/audit/audit-write.service.js';
import { ModelOutboundGuardService } from './model-outbound-guard.service.js';
import { ModelSecretService } from './model-secret.service.js';

interface ProviderRow {
  id: string;
  name: string;
  protocol: ModelProviderProtocol;
  base_url: string;
  auth_mode: ModelProviderAuthMode;
  allow_private_http: boolean;
  extra_header_names: string[] | null;
  status: ModelProviderStatus;
  config_version: number;
  has_api_key: boolean;
  has_extra_headers: boolean;
  model_count: string | number;
  created_at: Date;
  updated_at: Date;
}

interface ModelRow {
  id: string;
  provider_id: string;
  provider_name: string;
  provider_protocol: ModelProviderProtocol;
  provider_config_version: number;
  provider_status: ModelProviderStatus;
  upstream_model_id: string;
  display_name: string;
  context_window_tokens: number;
  max_output_tokens: number;
  currency: ModelCurrency;
  input_price_per_million: string | null;
  output_price_per_million: string | null;
  cache_read_price_per_million: string | null;
  cache_write_price_per_million: string | null;
  text_ready: boolean;
  streaming_ready: boolean;
  tool_calling_status: ModelProbeStatus;
  usage_status: ModelProbeStatus;
  cancel_status: ModelProbeStatus;
  probed_at: Date | null;
  probed_config_version: number | null;
  status: ModelStatus;
  config_version: number;
  created_at: Date;
  updated_at: Date;
}

function mapProviderRow(row: ProviderRow): ModelProviderSummary {
  return {
    id: row.id,
    name: row.name,
    protocol: row.protocol,
    baseUrl: row.base_url,
    authMode: row.auth_mode,
    allowPrivateHttp: row.allow_private_http,
    hasApiKey: Boolean(row.has_api_key),
    hasExtraHeaders: Boolean(row.has_extra_headers),
    extraHeaderNames: Array.isArray(row.extra_header_names) ? row.extra_header_names : [],
    status: row.status,
    configVersion: row.config_version,
    modelCount: Number(row.model_count ?? 0),
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

function mapModelRow(row: ModelRow): ModelSummary {
  const chatReady = isModelChatReady({
    providerStatus: row.provider_status,
    modelStatus: row.status,
    textReady: Boolean(row.text_ready),
    streamingReady: Boolean(row.streaming_ready),
  });
  return {
    id: row.id,
    providerId: row.provider_id,
    providerName: row.provider_name,
    providerProtocol: row.provider_protocol,
    providerStatus: row.provider_status,
    upstreamModelId: row.upstream_model_id,
    displayName: row.display_name,
    contextWindowTokens: row.context_window_tokens,
    maxOutputTokens: row.max_output_tokens,
    currency: row.currency,
    inputPricePerMillion: row.input_price_per_million,
    outputPricePerMillion: row.output_price_per_million,
    cacheReadPricePerMillion: row.cache_read_price_per_million,
    cacheWritePricePerMillion: row.cache_write_price_per_million,
    capabilityEvidence: {
      textReady: Boolean(row.text_ready),
      streamingReady: Boolean(row.streaming_ready),
      toolCallingStatus: row.tool_calling_status,
      usageStatus: row.usage_status,
      cancelStatus: row.cancel_status,
      probedAt: row.probed_at ? row.probed_at.toISOString() : null,
      probedConfigVersion: row.probed_config_version,
    },
    chatReady,
    status: row.status,
    configVersion: row.config_version,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

const PROVIDER_SELECT_SQL = `
  SELECT
    p.id,
    p.name,
    p.protocol,
    p.base_url,
    p.auth_mode,
    p.allow_private_http,
    p.extra_header_names,
    p.status,
    p.config_version,
    EXISTS (
      SELECT 1 FROM abi_model_provider_secret s
      WHERE s.provider_id = p.id AND s.secret_kind = 'api_key'
    ) AS has_api_key,
    EXISTS (
      SELECT 1 FROM abi_model_provider_secret s
      WHERE s.provider_id = p.id AND s.secret_kind = 'extra_headers'
    ) AS has_extra_headers,
    (
      SELECT COUNT(*)::int FROM abi_model m
      WHERE m.provider_id = p.id AND m.status <> 'archived'
    ) AS model_count,
    p.created_at,
    p.updated_at
  FROM abi_model_provider p
`;

const MODEL_SELECT_SQL = `
  SELECT
    m.id,
    m.provider_id,
    p.name AS provider_name,
    p.protocol AS provider_protocol,
    p.config_version AS provider_config_version,
    p.status AS provider_status,
    m.upstream_model_id,
    m.display_name,
    m.context_window_tokens,
    m.max_output_tokens,
    m.currency,
    m.input_price_per_million,
    m.output_price_per_million,
    m.cache_read_price_per_million,
    m.cache_write_price_per_million,
    m.text_ready,
    m.streaming_ready,
    m.tool_calling_status,
    m.usage_status,
    m.cancel_status,
    m.probed_at,
    m.probed_config_version,
    m.status,
    m.config_version,
    m.created_at,
    m.updated_at
  FROM abi_model m
  INNER JOIN abi_model_provider p ON p.id = m.provider_id
`;

function resolveConnectionTestPath(protocol: ModelProviderProtocol, basePath: string): string {
  if (protocol === 'anthropic_messages') {
    return basePath.endsWith('/v1') ? '/models' : '/v1/models';
  }
  return basePath.endsWith('/v1') ? '/models' : '/v1/models';
}

@Injectable()
export class ModelProvidersService {
  constructor(
    @Inject(PlatformDatabaseService) private readonly db: PlatformDatabaseService,
    @Inject(ModelSecretService) private readonly secretService: ModelSecretService,
    @Inject(ModelOutboundGuardService) private readonly outboundGuard: ModelOutboundGuardService,
    @Inject(AuditWriteService) private readonly auditWrite: AuditWriteService,
    @Optional()
    @Inject(SecurityInvalidationService)
    private readonly invalidation?: SecurityInvalidationService,
  ) {}

  private async getProviderRowOrThrow(
    id: string,
    manager?: EntityManager,
    forUpdate: boolean = false,
  ): Promise<ProviderRow> {
    if (forUpdate && manager) {
      await this.db.query(
        `SELECT id FROM abi_model_provider WHERE id = $1 FOR UPDATE`,
        [id],
        manager,
      );
    }
    const rows = await this.db.query<ProviderRow>(
      `${PROVIDER_SELECT_SQL} WHERE p.id = $1`,
      [id],
      manager,
    );
    const row = rows[0];
    if (!row) {
      throw new NotFoundException({
        errorCode: 'NOT_FOUND',
        messageKey: 'modelProvider.notFound',
      });
    }
    return row;
  }

  private async getModelRowOrThrow(
    id: string,
    manager?: EntityManager,
    forUpdate: boolean = false,
  ): Promise<ModelRow> {
    if (forUpdate && manager) {
      await this.db.query(`SELECT id FROM abi_model WHERE id = $1 FOR UPDATE`, [id], manager);
    }
    const rows = await this.db.query<ModelRow>(`${MODEL_SELECT_SQL} WHERE m.id = $1`, [id], manager);
    const row = rows[0];
    if (!row) {
      throw new NotFoundException({
        errorCode: 'NOT_FOUND',
        messageKey: 'model.notFound',
      });
    }
    return row;
  }

  private async invalidateProviderModelEvidence(
    providerId: string,
    manager: EntityManager,
  ): Promise<void> {
    await this.db.query(
      `UPDATE abi_model
       SET text_ready = false,
           streaming_ready = false,
           tool_calling_status = 'unknown',
           usage_status = 'unknown',
           cancel_status = 'unknown',
           probed_at = NULL,
           probed_config_version = NULL,
           config_version = config_version + 1,
           updated_at = now()
       WHERE provider_id = $1 AND status <> 'archived'`,
      [providerId],
      manager,
    );
  }

  async listProviders(includeArchived: boolean = false): Promise<ModelProviderListResponse> {
    const whereSql = includeArchived ? '' : `WHERE p.status <> 'archived'`;
    const rows = await this.db.query<ProviderRow>(
      `${PROVIDER_SELECT_SQL} ${whereSql} ORDER BY p.created_at DESC, p.name ASC`,
    );
    return { items: rows.map(mapProviderRow) };
  }

  async getProvider(id: string): Promise<ModelProviderSummary> {
    const row = await this.getProviderRowOrThrow(id);
    return mapProviderRow(row);
  }

  async createProvider(
    actorUserId: string,
    input: CreateModelProviderRequest,
    meta?: MutationAuditMeta,
  ): Promise<ModelProviderSummary> {
    const validatedTarget = await this.outboundGuard.validateTarget({
      baseUrl: input.baseUrl,
      allowPrivateHttp: input.allowPrivateHttp,
    });
    const extraHeaders = input.extraHeaders ?? {};
    const extraHeaderNames = Object.keys(extraHeaders).sort();

    return this.db.runInTransaction(async (manager) => {
      const inserted = await this.db.query<{ id: string }>(
        `INSERT INTO abi_model_provider
           (name, protocol, base_url, auth_mode, allow_private_http, extra_header_names, status, config_version, created_by, updated_by)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, 'active', 1, $7, $7)
         RETURNING id`,
        [
          input.name,
          input.protocol,
          validatedTarget.normalizedBaseUrl,
          input.authMode,
          validatedTarget.isPlaintextPrivateHttp && input.allowPrivateHttp,
          JSON.stringify(extraHeaderNames),
          actorUserId,
        ],
        manager,
      );
      const providerId = inserted[0]!.id;

      if (input.authMode === 'api_key' && input.apiKey) {
        await this.secretService.upsertSecret(providerId, 'api_key', input.apiKey, manager);
      }
      if (extraHeaderNames.length > 0) {
        await this.secretService.upsertSecret(
          providerId,
          'extra_headers',
          JSON.stringify(extraHeaders),
          manager,
        );
      }

      await this.auditWrite.recordOperation(
        {
          actorUserId,
          action: 'model_provider.created',
          resourceKind: 'model_provider',
          resourceId: providerId,
          outcome: 'allowed',
          traceId: currentTraceId(),
          ...(meta ? { httpMethod: meta.httpMethod, httpPath: meta.httpPath, ipAddress: meta.ipAddress, userAgent: meta.userAgent } : {}),
          detail: {
            name: input.name,
            protocol: input.protocol,
            baseUrl: validatedTarget.normalizedBaseUrl,
            authMode: input.authMode,
            allowPrivateHttp: validatedTarget.isPlaintextPrivateHttp && input.allowPrivateHttp,
            privateHttpConfirmed: validatedTarget.isPlaintextPrivateHttp && input.allowPrivateHttp,
            hasApiKey: input.authMode === 'api_key',
            extraHeaderNames,
            configVersion: 1,
          },
        },
        manager,
      );

      return mapProviderRow(await this.getProviderRowOrThrow(providerId, manager));
    });
  }

  async updateProvider(
    actorUserId: string,
    id: string,
    input: UpdateModelProviderRequest,
    meta?: MutationAuditMeta,
  ): Promise<ModelProviderSummary> {
    let invocationChanged = false;
    const result = await this.db.runInTransaction(async (manager) => {
      const existing = await this.getProviderRowOrThrow(id, manager, true);
      if (existing.status === 'archived') {
        throw new ConflictException({
          errorCode: 'CONFLICT',
          messageKey: 'modelProvider.archived',
        });
      }

      const nextName = input.name ?? existing.name;
      const nextProtocol = input.protocol ?? existing.protocol;
      const nextBaseUrlRaw = input.baseUrl ?? existing.base_url;
      const nextAuthMode = input.authMode ?? existing.auth_mode;
      const nextAllowPrivateHttp = input.allowPrivateHttp ?? existing.allow_private_http;

      const targetChanged = hasProviderTargetChanged(
        { protocol: existing.protocol, baseUrl: existing.base_url },
        { protocol: nextProtocol, baseUrl: nextBaseUrlRaw },
      );

      if (targetChanged && nextAuthMode === 'api_key' && !input.apiKey) {
        throw new BadRequestException({
          errorCode: 'VALIDATION_ERROR',
          messageKey: 'modelProvider.reenterCredentialsOnTargetChange',
        });
      }

      const validatedTarget = await this.outboundGuard.validateTarget({
        baseUrl: nextBaseUrlRaw,
        allowPrivateHttp: nextAllowPrivateHttp,
      });

      const authModeChanged = nextAuthMode !== existing.auth_mode;
      const apiKeyProvided = input.apiKey !== undefined;
      const extraHeadersChanged = input.extraHeaders !== undefined;

      if (nextAuthMode === 'none' && apiKeyProvided) {
        throw new BadRequestException({
          errorCode: 'VALIDATION_ERROR',
          messageKey: 'modelProvider.invalidBaseUrl',
        });
      }

      if (nextAuthMode === 'api_key' && !existing.has_api_key && !apiKeyProvided) {
        throw new BadRequestException({
          errorCode: 'VALIDATION_ERROR',
          messageKey: 'modelProvider.reenterCredentialsOnTargetChange',
        });
      }

      let nextExtraHeaderNames: string[] = Array.isArray(existing.extra_header_names)
        ? existing.extra_header_names
        : [];
      if (input.extraHeaders !== undefined) {
        if (input.extraHeaders === null || Object.keys(input.extraHeaders).length === 0) {
          nextExtraHeaderNames = [];
          await this.secretService.deleteSecret(id, 'extra_headers', manager);
        } else {
          nextExtraHeaderNames = Object.keys(input.extraHeaders).sort();
          await this.secretService.upsertSecret(
            id,
            'extra_headers',
            JSON.stringify(input.extraHeaders),
            manager,
          );
        }
      }

      if (nextAuthMode === 'none') {
        await this.secretService.deleteSecret(id, 'api_key', manager);
      } else if (apiKeyProvided && input.apiKey) {
        await this.secretService.upsertSecret(id, 'api_key', input.apiKey, manager);
      }

      const affectsInvocation =
        targetChanged || authModeChanged || apiKeyProvided || extraHeadersChanged;
      const nextConfigVersion = affectsInvocation
        ? existing.config_version + 1
        : existing.config_version;
      const storedAllowPrivateHttp = validatedTarget.isPlaintextPrivateHttp && nextAllowPrivateHttp;

      await this.db.query(
        `UPDATE abi_model_provider
         SET name = $2,
             protocol = $3,
             base_url = $4,
             auth_mode = $5,
             allow_private_http = $6,
             extra_header_names = $7::jsonb,
             config_version = $8,
             updated_by = $9,
             updated_at = now()
         WHERE id = $1`,
        [
          id,
          nextName,
          nextProtocol,
          validatedTarget.normalizedBaseUrl,
          nextAuthMode,
          storedAllowPrivateHttp,
          JSON.stringify(nextExtraHeaderNames),
          nextConfigVersion,
          actorUserId,
        ],
        manager,
      );

      if (affectsInvocation) {
        invocationChanged = true;
        await this.invalidateProviderModelEvidence(id, manager);
      }

      await this.auditWrite.recordOperation(
        {
          actorUserId,
          action: 'model_provider.updated',
          resourceKind: 'model_provider',
          resourceId: id,
          outcome: 'allowed',
          traceId: currentTraceId(),
          ...(meta ? { httpMethod: meta.httpMethod, httpPath: meta.httpPath, ipAddress: meta.ipAddress, userAgent: meta.userAgent } : {}),
          detail: {
            name: nextName,
            protocol: nextProtocol,
            baseUrl: validatedTarget.normalizedBaseUrl,
            authMode: nextAuthMode,
            allowPrivateHttp: storedAllowPrivateHttp,
            privateHttpConfirmed: validatedTarget.isPlaintextPrivateHttp && storedAllowPrivateHttp,
            targetChanged,
            credentialsRotated: apiKeyProvided,
            extraHeadersUpdated: extraHeadersChanged,
            extraHeaderNames: nextExtraHeaderNames,
            capabilityEvidenceInvalidated: affectsInvocation,
            configVersion: nextConfigVersion,
          },
        },
        manager,
      );

      return mapProviderRow(await this.getProviderRowOrThrow(id, manager));
    });
    if (invocationChanged) {
      this.invalidation?.emit({
        type: 'provider_changed',
        providerId: id,
        reason: 'config_changed',
      });
    }
    return result;
  }

  async testProviderConnection(
    actorUserId: string,
    id: string,
    input: TestModelProviderConnectionRequest,
    _meta?: MutationAuditMeta,
  ): Promise<TestModelProviderConnectionResponse> {
    const existing = await this.getProviderRowOrThrow(id);
    if (existing.status === 'archived') {
      throw new ConflictException({
        errorCode: 'CONFLICT',
        messageKey: 'modelProvider.archived',
      });
    }

    const candidateProtocol = input.protocol ?? existing.protocol;
    const candidateBaseUrl = input.baseUrl ?? existing.base_url;
    const candidateAuthMode = input.authMode ?? existing.auth_mode;
    const candidateAllowPrivateHttp = input.allowPrivateHttp ?? existing.allow_private_http;

    const targetChanged = hasProviderTargetChanged(
      { protocol: existing.protocol, baseUrl: existing.base_url },
      { protocol: candidateProtocol, baseUrl: candidateBaseUrl },
    );

    if (targetChanged && candidateAuthMode === 'api_key' && !input.apiKey) {
      throw new BadRequestException({
        errorCode: 'VALIDATION_ERROR',
        messageKey: 'modelProvider.reenterCredentialsOnTargetChange',
      });
    }

    const validatedTarget = await this.outboundGuard.validateTarget({
      baseUrl: candidateBaseUrl,
      allowPrivateHttp: candidateAllowPrivateHttp,
    });

    const headers: Record<string, string> = {
      Accept: 'application/json',
    };

    if (input.extraHeaders) {
      Object.assign(headers, input.extraHeaders);
    } else if (input.extraHeaders === undefined && !targetChanged) {
      const storedExtra = await this.secretService.loadDecryptedExtraHeaders(id);
      Object.assign(headers, storedExtra);
    }

    if (candidateAuthMode === 'api_key') {
      const apiKey =
        input.apiKey ?? (await this.secretService.loadDecryptedSecret(id, 'api_key'));
      if (!apiKey) {
        throw new BadRequestException({
          errorCode: 'VALIDATION_ERROR',
          messageKey: 'modelProvider.reenterCredentialsOnTargetChange',
        });
      }
      if (candidateProtocol === 'anthropic_messages') {
        headers['x-api-key'] = apiKey;
        headers['anthropic-version'] = '2023-06-01';
      } else {
        headers['Authorization'] = `Bearer ${apiKey}`;
      }
    }

    const startedAt = Date.now();
    let ok = false;
    let statusCode: number | null = null;
    let errorCode: string | null = null;

    try {
      const res = await this.outboundGuard.request({
        baseUrl: validatedTarget.normalizedBaseUrl,
        path: resolveConnectionTestPath(candidateProtocol, validatedTarget.basePath),
        method: 'GET',
        allowPrivateHttp: candidateAllowPrivateHttp,
        headers,
        timeoutMs: 10_000,
      });
      statusCode = res.statusCode;
      ok = res.statusCode >= 200 && res.statusCode < 300;
      if (!ok) {
        errorCode = `HTTP_${res.statusCode}`;
      }
    } catch (error) {
      const response =
        error instanceof BadRequestException ? (error.getResponse() as { messageKey?: string }) : null;
      errorCode = response?.messageKey ?? 'modelProvider.connectionFailed';
    }

    const durationMs = Math.max(0, Date.now() - startedAt);

    await this.auditWrite.recordOperationBestEffort({
      actorUserId,
      action: 'model_provider.connection_tested',
      resourceKind: 'model_provider',
      resourceId: id,
      outcome: ok ? 'allowed' : 'failed',
      traceId: currentTraceId(),
      detail: {
        protocol: candidateProtocol,
        baseUrl: normalizeProviderBaseUrl(candidateBaseUrl),
        authMode: candidateAuthMode,
        allowPrivateHttp: validatedTarget.isPlaintextPrivateHttp && candidateAllowPrivateHttp,
        privateHttpConfirmed: validatedTarget.isPlaintextPrivateHttp && candidateAllowPrivateHttp,
        targetChanged,
        statusCode,
        durationMs,
        ok,
        errorCode,
      },
    });

    return { ok, durationMs, statusCode, errorCode };
  }

  async setProviderStatus(
    actorUserId: string,
    id: string,
    targetStatus: 'active' | 'disabled',
    meta?: MutationAuditMeta,
  ): Promise<ModelProviderSummary> {
    const result = await this.db.runInTransaction(async (manager) => {
      const existing = await this.getProviderRowOrThrow(id, manager, true);
      if (existing.status === 'archived') {
        throw new ConflictException({
          errorCode: 'CONFLICT',
          messageKey: 'modelProvider.archived',
        });
      }

      await this.db.query(
        `UPDATE abi_model_provider
         SET status = $2, updated_by = $3, updated_at = now()
         WHERE id = $1`,
        [id, targetStatus, actorUserId],
        manager,
      );

      await this.auditWrite.recordOperation(
        {
          actorUserId,
          action: targetStatus === 'disabled' ? 'model_provider.disabled' : 'model_provider.enabled',
          resourceKind: 'model_provider',
          resourceId: id,
          outcome: 'allowed',
          traceId: currentTraceId(),
          ...(meta ? { httpMethod: meta.httpMethod, httpPath: meta.httpPath, ipAddress: meta.ipAddress, userAgent: meta.userAgent } : {}),
          detail: {
            previousStatus: existing.status,
            nextStatus: targetStatus,
            configVersion: existing.config_version,
          },
        },
        manager,
      );

      return mapProviderRow(await this.getProviderRowOrThrow(id, manager));
    });
    if (targetStatus === 'disabled') {
      this.invalidation?.emit({
        type: 'provider_changed',
        providerId: id,
        reason: 'disabled',
      });
    }
    return result;
  }

  async archiveProvider(
    actorUserId: string,
    id: string,
    meta?: MutationAuditMeta,
  ): Promise<ArchiveModelProviderResponse> {
    let didArchive = false;
    const result = await this.db.runInTransaction(async (manager) => {
      const existing = await this.getProviderRowOrThrow(id, manager, true);
      if (existing.status === 'archived') {
        return {
          provider: mapProviderRow(existing),
          archivedModelCount: 0,
          clearedSecretCount: 0,
        };
      }

      const archivedModelsRaw = await this.db.query(
        `UPDATE abi_model
         SET status = 'archived',
             archived_at = now(),
             text_ready = false,
             streaming_ready = false,
             tool_calling_status = 'unknown',
             usage_status = 'unknown',
             cancel_status = 'unknown',
             probed_at = NULL,
             probed_config_version = NULL,
             config_version = config_version + 1,
             updated_by = $2,
             updated_at = now()
         WHERE provider_id = $1 AND status <> 'archived'
         RETURNING id`,
        [id, actorUserId],
        manager,
      );
      const archivedModels = unpackMutationRows<{ id: string }>(archivedModelsRaw);

      const revokedGrantsRaw = await this.db.query(
        `UPDATE abi_resource_grant
         SET revoked_at = now(),
             revoked_by = $2,
             revoke_reason = 'provider_archived'
         WHERE resource_kind = 'model'
           AND revoked_at IS NULL
           AND resource_id IN (SELECT id::text FROM abi_model WHERE provider_id = $1)
         RETURNING id, subject_id, resource_id`,
        [id, actorUserId],
        manager,
      );
      const revokedGrants = unpackMutationRows<{
        id: string;
        subject_id: string;
        resource_id: string;
      }>(revokedGrantsRaw);

      for (const grant of revokedGrants) {
        await this.auditWrite.recordOperation(
          {
            actorUserId,
            action: 'resource_grant.revoke',
            resourceKind: 'model',
            resourceId: grant.resource_id,
            outcome: 'allowed',
            traceId: currentTraceId(),
            detail: {
              grantId: grant.id,
              subjectType: 'role',
              subjectId: grant.subject_id,
              resourceKind: 'model',
              resourceId: grant.resource_id,
              action: 'use',
              revokeReason: 'provider_archived',
              providerId: id,
            },
          },
          manager,
        );
      }

      const clearedSecretCount = await this.secretService.deleteAllSecretsForProvider(id, manager);

      await this.db.query(
        `UPDATE abi_model_provider
         SET status = 'archived',
             archived_at = now(),
             extra_header_names = '[]'::jsonb,
             config_version = config_version + 1,
             updated_by = $2,
             updated_at = now()
         WHERE id = $1`,
        [id, actorUserId],
        manager,
      );

      await this.auditWrite.recordOperation(
        {
          actorUserId,
          action: 'model_provider.archived',
          resourceKind: 'model_provider',
          resourceId: id,
          outcome: 'allowed',
          traceId: currentTraceId(),
          ...(meta ? { httpMethod: meta.httpMethod, httpPath: meta.httpPath, ipAddress: meta.ipAddress, userAgent: meta.userAgent } : {}),
          detail: {
            name: existing.name,
            protocol: existing.protocol,
            archivedModelCount: archivedModels.length,
            revokedGrantCount: revokedGrants.length,
            clearedSecretCount,
          },
        },
        manager,
      );

      didArchive = true;
      const updated = await this.getProviderRowOrThrow(id, manager);
      return {
        provider: mapProviderRow(updated),
        archivedModelCount: archivedModels.length,
        clearedSecretCount,
      };
    });
    if (didArchive) {
      this.invalidation?.emit({
        type: 'provider_changed',
        providerId: id,
        reason: 'archived',
      });
    }
    return result;
  }

  async listModels(
    includeArchived: boolean = false,
    providerId?: string,
  ): Promise<ModelListResponse> {
    const conditions: string[] = [];
    const params: unknown[] = [];

    if (!includeArchived) {
      conditions.push(`m.status <> 'archived'`);
    }
    if (providerId) {
      params.push(providerId);
      conditions.push(`m.provider_id = $${params.length}`);
    }

    const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const rows = await this.db.query<ModelRow>(
      `${MODEL_SELECT_SQL} ${whereSql} ORDER BY m.created_at DESC, m.display_name ASC`,
      params,
    );
    return { items: rows.map(mapModelRow) };
  }

  async getModel(id: string): Promise<ModelSummary> {
    return mapModelRow(await this.getModelRowOrThrow(id));
  }

  async createModel(
    actorUserId: string,
    providerId: string,
    input: CreateModelRequest,
    meta?: MutationAuditMeta,
  ): Promise<ModelSummary> {
    return this.db.runInTransaction(async (manager) => {
      const provider = await this.getProviderRowOrThrow(providerId, manager, true);
      if (provider.status === 'archived') {
        throw new ConflictException({
          errorCode: 'CONFLICT',
          messageKey: 'model.providerArchived',
        });
      }

      const inserted = await this.db.query<{ id: string }>(
        `INSERT INTO abi_model
           (provider_id, upstream_model_id, display_name, context_window_tokens, max_output_tokens, currency,
            input_price_per_million, output_price_per_million, cache_read_price_per_million, cache_write_price_per_million,
            status, config_version, created_by, updated_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'active', 1, $11, $11)
         RETURNING id`,
        [
          providerId,
          input.upstreamModelId,
          input.displayName,
          input.contextWindowTokens,
          input.maxOutputTokens,
          input.currency,
          input.inputPricePerMillion ?? null,
          input.outputPricePerMillion ?? null,
          input.cacheReadPricePerMillion ?? null,
          input.cacheWritePricePerMillion ?? null,
          actorUserId,
        ],
        manager,
      );
      const modelId = inserted[0]!.id;

      await this.auditWrite.recordOperation(
        {
          actorUserId,
          action: 'model.created',
          resourceKind: 'model',
          resourceId: modelId,
          outcome: 'allowed',
          traceId: currentTraceId(),
          ...(meta ? { httpMethod: meta.httpMethod, httpPath: meta.httpPath, ipAddress: meta.ipAddress, userAgent: meta.userAgent } : {}),
          detail: {
            providerId,
            upstreamModelId: input.upstreamModelId,
            displayName: input.displayName,
            contextWindowTokens: input.contextWindowTokens,
            maxOutputTokens: input.maxOutputTokens,
            currency: input.currency,
            configVersion: 1,
          },
        },
        manager,
      );

      return mapModelRow(await this.getModelRowOrThrow(modelId, manager));
    });
  }

  async updateModel(
    actorUserId: string,
    id: string,
    input: UpdateModelRequest,
    meta?: MutationAuditMeta,
  ): Promise<ModelSummary> {
    let invocationChanged = false;
    const result = await this.db.runInTransaction(async (manager) => {
      const existing = await this.getModelRowOrThrow(id, manager, true);
      if (existing.status === 'archived') {
        throw new ConflictException({
          errorCode: 'CONFLICT',
          messageKey: 'model.archived',
        });
      }
      if (existing.provider_status === 'archived') {
        throw new ConflictException({
          errorCode: 'CONFLICT',
          messageKey: 'model.providerArchived',
        });
      }

      const nextUpstreamModelId = input.upstreamModelId ?? existing.upstream_model_id;
      const nextDisplayName = input.displayName ?? existing.display_name;
      const nextContextWindow = input.contextWindowTokens ?? existing.context_window_tokens;
      const nextMaxOutput = input.maxOutputTokens ?? existing.max_output_tokens;
      if (nextMaxOutput > nextContextWindow) {
        throw new BadRequestException({
          errorCode: 'VALIDATION_ERROR',
          messageKey: 'model.invalidOutputLimit',
        });
      }

      const nextCurrency = input.currency ?? existing.currency;
      const nextInputPrice =
        input.inputPricePerMillion === undefined
          ? existing.input_price_per_million
          : input.inputPricePerMillion;
      const nextOutputPrice =
        input.outputPricePerMillion === undefined
          ? existing.output_price_per_million
          : input.outputPricePerMillion;
      const nextCacheReadPrice =
        input.cacheReadPricePerMillion === undefined
          ? existing.cache_read_price_per_million
          : input.cacheReadPricePerMillion;
      const nextCacheWritePrice =
        input.cacheWritePricePerMillion === undefined
          ? existing.cache_write_price_per_million
          : input.cacheWritePricePerMillion;

      const affectsInvocation = nextUpstreamModelId !== existing.upstream_model_id;
      const nextConfigVersion = affectsInvocation
        ? existing.config_version + 1
        : existing.config_version;

      await this.db.query(
        `UPDATE abi_model
         SET upstream_model_id = $2,
             display_name = $3,
             context_window_tokens = $4,
             max_output_tokens = $5,
             currency = $6,
             input_price_per_million = $7,
             output_price_per_million = $8,
             cache_read_price_per_million = $9,
             cache_write_price_per_million = $10,
             text_ready = CASE WHEN $11 THEN false ELSE text_ready END,
             streaming_ready = CASE WHEN $11 THEN false ELSE streaming_ready END,
             tool_calling_status = CASE WHEN $11 THEN 'unknown' ELSE tool_calling_status END,
             usage_status = CASE WHEN $11 THEN 'unknown' ELSE usage_status END,
             cancel_status = CASE WHEN $11 THEN 'unknown' ELSE cancel_status END,
             probed_at = CASE WHEN $11 THEN NULL ELSE probed_at END,
             probed_config_version = CASE WHEN $11 THEN NULL ELSE probed_config_version END,
             config_version = $12,
             updated_by = $13,
             updated_at = now()
         WHERE id = $1`,
        [
          id,
          nextUpstreamModelId,
          nextDisplayName,
          nextContextWindow,
          nextMaxOutput,
          nextCurrency,
          nextInputPrice,
          nextOutputPrice,
          nextCacheReadPrice,
          nextCacheWritePrice,
          affectsInvocation,
          nextConfigVersion,
          actorUserId,
        ],
        manager,
      );

      await this.auditWrite.recordOperation(
        {
          actorUserId,
          action: 'model.updated',
          resourceKind: 'model',
          resourceId: id,
          outcome: 'allowed',
          traceId: currentTraceId(),
          ...(meta ? { httpMethod: meta.httpMethod, httpPath: meta.httpPath, ipAddress: meta.ipAddress, userAgent: meta.userAgent } : {}),
          detail: {
            providerId: existing.provider_id,
            upstreamModelId: nextUpstreamModelId,
            displayName: nextDisplayName,
            currency: nextCurrency,
            capabilityEvidenceInvalidated: affectsInvocation,
            configVersion: nextConfigVersion,
          },
        },
        manager,
      );

      invocationChanged = affectsInvocation;
      return mapModelRow(await this.getModelRowOrThrow(id, manager));
    });
    if (invocationChanged) {
      this.invalidation?.emit({
        type: 'model_changed',
        modelId: result.id,
        providerId: result.providerId,
        reason: 'config_changed',
      });
    }
    return result;
  }

  async setModelStatus(
    actorUserId: string,
    id: string,
    targetStatus: 'active' | 'disabled',
    meta?: MutationAuditMeta,
  ): Promise<ModelSummary> {
    const result = await this.db.runInTransaction(async (manager) => {
      const existing = await this.getModelRowOrThrow(id, manager, true);
      if (existing.status === 'archived') {
        throw new ConflictException({
          errorCode: 'CONFLICT',
          messageKey: 'model.archived',
        });
      }
      if (existing.provider_status === 'archived') {
        throw new ConflictException({
          errorCode: 'CONFLICT',
          messageKey: 'model.providerArchived',
        });
      }

      await this.db.query(
        `UPDATE abi_model
         SET status = $2, updated_by = $3, updated_at = now()
         WHERE id = $1`,
        [id, targetStatus, actorUserId],
        manager,
      );

      await this.auditWrite.recordOperation(
        {
          actorUserId,
          action: targetStatus === 'disabled' ? 'model.disabled' : 'model.enabled',
          resourceKind: 'model',
          resourceId: id,
          outcome: 'allowed',
          traceId: currentTraceId(),
          ...(meta ? { httpMethod: meta.httpMethod, httpPath: meta.httpPath, ipAddress: meta.ipAddress, userAgent: meta.userAgent } : {}),
          detail: {
            providerId: existing.provider_id,
            previousStatus: existing.status,
            nextStatus: targetStatus,
            configVersion: existing.config_version,
          },
        },
        manager,
      );

      return mapModelRow(await this.getModelRowOrThrow(id, manager));
    });
    if (targetStatus === 'disabled') {
      this.invalidation?.emit({
        type: 'model_changed',
        modelId: result.id,
        providerId: result.providerId,
        reason: 'disabled',
      });
    }
    return result;
  }

  async archiveModel(
    actorUserId: string,
    id: string,
    meta?: MutationAuditMeta,
  ): Promise<ModelSummary> {
    let didArchive = false;
    const result = await this.db.runInTransaction(async (manager) => {
      const existing = await this.getModelRowOrThrow(id, manager, true);
      if (existing.status === 'archived') {
        return mapModelRow(existing);
      }

      await this.db.query(
        `UPDATE abi_model
         SET status = 'archived',
             archived_at = now(),
             text_ready = false,
             streaming_ready = false,
             tool_calling_status = 'unknown',
             usage_status = 'unknown',
             cancel_status = 'unknown',
             probed_at = NULL,
             probed_config_version = NULL,
             config_version = config_version + 1,
             updated_by = $2,
             updated_at = now()
         WHERE id = $1`,
        [id, actorUserId],
        manager,
      );

      const revokedGrantsRaw = await this.db.query(
        `UPDATE abi_resource_grant
         SET revoked_at = now(),
             revoked_by = $2,
             revoke_reason = 'model_archived'
         WHERE resource_kind = 'model'
           AND resource_id = $1
           AND revoked_at IS NULL
         RETURNING id, subject_id`,
        [id, actorUserId],
        manager,
      );
      const revokedGrants = unpackMutationRows<{
        id: string;
        subject_id: string;
      }>(revokedGrantsRaw);

      for (const grant of revokedGrants) {
        await this.auditWrite.recordOperation(
          {
            actorUserId,
            action: 'resource_grant.revoke',
            resourceKind: 'model',
            resourceId: id,
            outcome: 'allowed',
            traceId: currentTraceId(),
            detail: {
              grantId: grant.id,
              subjectType: 'role',
              subjectId: grant.subject_id,
              resourceKind: 'model',
              resourceId: id,
              action: 'use',
              revokeReason: 'model_archived',
            },
          },
          manager,
        );
      }

      await this.auditWrite.recordOperation(
        {
          actorUserId,
          action: 'model.archived',
          resourceKind: 'model',
          resourceId: id,
          outcome: 'allowed',
          traceId: currentTraceId(),
          ...(meta ? { httpMethod: meta.httpMethod, httpPath: meta.httpPath, ipAddress: meta.ipAddress, userAgent: meta.userAgent } : {}),
          detail: {
            providerId: existing.provider_id,
            upstreamModelId: existing.upstream_model_id,
            displayName: existing.display_name,
            revokedGrantCount: revokedGrants.length,
          },
        },
        manager,
      );

      didArchive = true;
      return mapModelRow(await this.getModelRowOrThrow(id, manager));
    });
    if (didArchive) {
      this.invalidation?.emit({
        type: 'model_changed',
        modelId: result.id,
        providerId: result.providerId,
        reason: 'archived',
      });
    }
    return result;
  }

  /**
   * List models currently usable by the caller in chat:
   * - Requires provider.status = 'active', model.status = 'active', text_ready = true, streaming_ready = true
   * - Requires an active role-based abi_resource_grant (resource_kind = 'model', action = 'use', concrete resource_id = model.id)
   * - Strictly NO admin bypass and NO outbound credentials/baseUrl exposed.
   */
  async listAvailableModelsForUser(userId: string): Promise<AvailableModelCatalogResponse> {
    const settingRows = await this.db.query<{ value: unknown }>(
      `SELECT value FROM abi_system_setting WHERE key = 'model.defaultModelId'`,
    );
    const configuredDefaultId =
      typeof settingRows[0]?.value === 'string' ? settingRows[0].value : null;

    const rows = await this.db.query<ModelRow>(
      `${MODEL_SELECT_SQL}
       WHERE p.status = 'active'
         AND m.status = 'active'
         AND m.text_ready = true
         AND m.streaming_ready = true
         AND EXISTS (
           SELECT 1
           FROM abi_resource_grant rg
           INNER JOIN abi_role_member rm ON rm.role_id = rg.subject_id
           WHERE rg.revoked_at IS NULL
             AND rg.subject_type = 'role'
             AND rg.resource_kind = 'model'
             AND rg.action = 'use'
             AND rg.resource_id = m.id::text
             AND rm.user_id = $1
         )
       ORDER BY m.display_name ASC, m.created_at DESC`,
      [userId],
    );

    const items: AvailableModelItem[] = rows.map((row) => ({
      id: row.id,
      providerId: row.provider_id,
      providerName: row.provider_name,
      providerProtocol: row.provider_protocol,
      providerConfigVersion: Number(row.provider_config_version),
      upstreamModelId: row.upstream_model_id,
      displayName: row.display_name,
      contextWindowTokens: row.context_window_tokens,
      maxOutputTokens: row.max_output_tokens,
      currency: row.currency,
      inputPricePerMillion: row.input_price_per_million,
      outputPricePerMillion: row.output_price_per_million,
      cacheReadPricePerMillion: row.cache_read_price_per_million,
      cacheWritePricePerMillion: row.cache_write_price_per_million,
      toolCallingStatus: row.tool_calling_status,
      usageStatus: row.usage_status,
      cancelStatus: row.cancel_status,
      isDefault: configuredDefaultId !== null && row.id === configuredDefaultId,
    }));

    // Only reveal defaultModelId if it is actually present in the user's authorized available list.
    const visibleDefaultId =
      configuredDefaultId && items.some((item) => item.id === configuredDefaultId)
        ? configuredDefaultId
        : null;

    return {
      items,
      defaultModelId: visibleDefaultId,
    };
  }
}
