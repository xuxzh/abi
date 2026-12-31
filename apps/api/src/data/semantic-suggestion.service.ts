import {
  SEMANTIC_SUGGESTION_MAX_GLOBAL_CONCURRENCY,
  SEMANTIC_SUGGESTION_MAX_OUTPUT_TOKENS,
  SEMANTIC_SUGGESTION_RATE_LIMIT_PER_MINUTE,
  SEMANTIC_SUGGESTION_TIMEOUT_MS,
  type ApprovedScopeColumnRef,
  type AvailableModelCatalogResponse,
  type ConfirmSemanticEntryTarget,
  type DataSourceDialect,
  type DataSourceStatus,
  type GenerateSemanticSuggestionsRequest,
  type GenerateSemanticSuggestionsResponse,
  type ModelCurrency,
  type ModelProviderAuthMode,
  type ModelProviderProtocol,
  type ModelProviderStatus,
  type ModelStatus,
  type SemanticEntryStatus,
  type SemanticSourceOrigin,
  type SnapshotTable,
} from '@abi/shared';
import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { CLOCK, type Clock } from '../core/clock/clock.js';
import { unpackMutationRows } from '../core/database/pg-helpers.js';
import { PlatformDatabaseService } from '../core/database/platform-database.service.js';
import type { MutationAuditMeta } from '../core/http/mutation-meta.js';
import { getNaturalMinuteWindow } from '../core/clock/rate-limit-window.js';
import { AuthorizationService, type AuthContext } from '../identity/index.js';
import {
  ModelProvidersService,
  ModelSecretService,
  ModelUsageService,
  PiAiClientService,
  calculateEstimatedModelCost,
  hasReportedUsage,
  sanitizePiAiErrorCode,
  type PiAiInvocationTarget,
} from '../models/index.js';
import { AuditWriteService } from '../system/audit/audit-write.service.js';
import { SemanticCatalogService } from './semantic-catalog.service.js';
import {
  buildSemanticSuggestionPrompts,
  parseAndValidateSemanticSuggestionOutput,
  projectApprovedTableMetadata,
} from './semantic-suggestion.helpers.js';

export const SEMANTIC_SUGGESTION_RATE_LIMIT_SCOPE = 'semantic_suggestion';

interface DataSourceMetaRow {
  id: string;
  dialect: DataSourceDialect;
  status: DataSourceStatus;
}

interface SnapshotTablesRow {
  tables: SnapshotTable[];
}

interface ApprovedColumnRefRow {
  database_name: string;
  schema_name: string;
  table_name: string;
  column_name: string;
}

interface AuthorizedModelRow {
  id: string;
  provider_id: string;
  provider_protocol: ModelProviderProtocol;
  provider_base_url: string;
  provider_auth_mode: ModelProviderAuthMode;
  provider_allow_private_http: boolean;
  provider_status: ModelProviderStatus;
  provider_config_version: number;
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
  model_status: ModelStatus;
  model_config_version: number;
  has_grant: boolean;
}

interface ExistingStatusRow {
  id: string;
  status: SemanticEntryStatus;
  source_origin: SemanticSourceOrigin;
}

@Injectable()
export class SemanticSuggestionService {
  private activeCount = 0;

  constructor(
    @Inject(PlatformDatabaseService) private readonly db: PlatformDatabaseService,
    @Inject(AuthorizationService) private readonly authz: AuthorizationService,
    @Inject(SemanticCatalogService) private readonly semantics: SemanticCatalogService,
    @Inject(ModelProvidersService) private readonly modelProviders: ModelProvidersService,
    @Inject(ModelSecretService) private readonly modelSecrets: ModelSecretService,
    @Inject(PiAiClientService) private readonly piAi: PiAiClientService,
    @Inject(ModelUsageService) private readonly usageService: ModelUsageService,
    @Inject(AuditWriteService) private readonly audit: AuditWriteService,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async listAuthorizedModels(
    dataSourceId: string,
    actor: AuthContext,
  ): Promise<AvailableModelCatalogResponse> {
    await this.assertManageAccessAndExists(
      dataSourceId,
      actor.userId,
      'semantic_catalog.list_suggestion_models',
    );
    return this.modelProviders.listAvailableModelsForUser(actor.userId);
  }

  async generateSuggestions(
    dataSourceId: string,
    input: GenerateSemanticSuggestionsRequest,
    actor: AuthContext,
    meta: MutationAuditMeta,
  ): Promise<GenerateSemanticSuggestionsResponse> {
    // 1. Verify data_source.manage ∩ ResourceGrant(manage) BEFORE existence lookup.
    // Intentionally does NOT require data_source.use or chat.use.
    const dataSource = await this.assertManageAccessAndExists(
      dataSourceId,
      actor.userId,
      'semantic_catalog.ai_suggest',
    );

    // 2. Verify role-based model ResourceGrant(model, modelId, 'use') strictly (no admin bypass).
    const model = await this.assertModelAccessAndReady(
      dataSourceId,
      input.modelId,
      actor.userId,
    );

    // 3. Load strictly Approved Scope metadata from platform DB (ZERO business DB queries).
    const [snapshotTables, approvedRefs, existingCatalog] = await Promise.all([
      this.loadSnapshotTables(dataSourceId),
      this.loadApprovedRefs(dataSourceId),
      this.semantics.loadSemanticCatalogForManage(dataSourceId),
    ]);

    if (!snapshotTables || snapshotTables.length === 0 || approvedRefs.length === 0) {
      throw new ConflictException({
        errorCode: 'CONFLICT',
        messageKey: 'semanticSuggestion.noApprovedScope',
      });
    }

    const approvedTables = projectApprovedTableMetadata(
      snapshotTables,
      approvedRefs,
      input.tables,
    );
    if (approvedTables.length === 0) {
      throw new ConflictException({
        errorCode: 'CONFLICT',
        messageKey: 'semanticSuggestion.noApprovedScope',
      });
    }

    // 4. Acquire per-admin persistent rate limit & bounded concurrency slot.
    const slot = await this.acquireRateSlot(actor.userId);

    const abortController = new AbortController();
    const timer = setTimeout(() => abortController.abort(), SEMANTIC_SUGGESTION_TIMEOUT_MS);
    const startedAtMs = Date.now();
    let usageId: string | null = null;
    let usageAvailable = false;
    let inputTokens: number | null = null;
    let outputTokens: number | null = null;
    let cacheReadTokens: number | null = null;
    let cacheWriteTokens: number | null = null;
    let rawModelText = '';
    let errorCode: string | null = null;
    let callStatus: 'succeeded' | 'failed' | 'cancelled' | 'unknown' = 'unknown';

    try {
      const { systemPrompt, userPrompt } = buildSemanticSuggestionPrompts({
        dialect: dataSource.dialect,
        approvedTables,
        existingCatalog,
      });

      const apiKey =
        model.provider_auth_mode === 'api_key'
          ? await this.modelSecrets.loadDecryptedSecret(model.provider_id, 'api_key')
          : null;
      const extraHeaders = await this.modelSecrets.loadDecryptedExtraHeaders(model.provider_id);

      const invocationTarget: PiAiInvocationTarget = {
        providerId: model.provider_id,
        modelId: model.id,
        protocol: model.provider_protocol,
        baseUrl: model.provider_base_url,
        authMode: model.provider_auth_mode,
        ...(apiKey ? { apiKey } : {}),
        ...(Object.keys(extraHeaders).length > 0 ? { extraHeaders } : {}),
        allowPrivateHttp: Boolean(model.provider_allow_private_http),
        upstreamModelId: model.upstream_model_id,
        displayName: model.display_name,
        contextWindowTokens: model.context_window_tokens,
        maxOutputTokens: model.max_output_tokens,
      };

      usageId = await this.usageService.recordCallStart({
        purpose: 'semantic_suggestion',
        modelId: model.id,
        providerId: model.provider_id,
        actorUserId: actor.userId,
        providerConfigVersion: Number(model.provider_config_version),
        modelConfigVersion: Number(model.model_config_version),
        modelDisplayName: model.display_name,
        upstreamModelId: model.upstream_model_id,
        protocol: model.provider_protocol,
        attemptNumber: 1,
        currency: model.currency,
        inputPricePerMillion: model.input_price_per_million,
        outputPricePerMillion: model.output_price_per_million,
        cacheReadPricePerMillion: model.cache_read_price_per_million,
        cacheWritePricePerMillion: model.cache_write_price_per_million,
      });

      const handle = this.piAi.stream(
        invocationTarget,
        {
          systemPrompt,
          messages: [{ role: 'user', content: userPrompt, timestamp: Date.now() }],
        },
        {
          maxTokens: Math.min(SEMANTIC_SUGGESTION_MAX_OUTPUT_TOKENS, model.max_output_tokens),
          timeoutMs: SEMANTIC_SUGGESTION_TIMEOUT_MS,
          temperature: 0,
          signal: abortController.signal,
        },
      );

      for await (const event of handle.stream) {
        if (event.type === 'text_delta' && event.delta.length > 0) {
          rawModelText += event.delta;
        }
      }

      const finalMsg = await handle.stream.result();
      if (hasReportedUsage(finalMsg.usage)) {
        usageAvailable = true;
        inputTokens = finalMsg.usage.input ?? null;
        outputTokens = finalMsg.usage.output ?? null;
        cacheReadTokens = finalMsg.usage.cacheRead ?? null;
        cacheWriteTokens = finalMsg.usage.cacheWrite ?? null;
      }

      if (finalMsg.stopReason === 'error') {
        errorCode = sanitizePiAiErrorCode(finalMsg.errorMessage, handle.getLastHttpStatus());
        callStatus = 'failed';
      } else if (finalMsg.stopReason === 'aborted') {
        errorCode = abortController.signal.aborted ? 'semanticSuggestion.timeout' : 'ABORTED';
        callStatus = 'cancelled';
      } else {
        const textFromBlocks = finalMsg.content
          .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
          .map((block) => block.text)
          .join('');
        rawModelText = rawModelText || textFromBlocks;
        callStatus = rawModelText.trim().length > 0 ? 'succeeded' : 'failed';
        if (callStatus === 'failed') {
          errorCode = 'EMPTY_RESPONSE';
        }
      }
    } catch (error) {
      errorCode = abortController.signal.aborted
        ? 'semanticSuggestion.timeout'
        : sanitizePiAiErrorCode(error);
      callStatus = abortController.signal.aborted ? 'cancelled' : 'failed';
    } finally {
      clearTimeout(timer);
      if (usageId) {
        await this.usageService.recordCallFinish(usageId, {
          status: callStatus,
          usageAvailable,
          inputTokens,
          outputTokens,
          cacheReadTokens,
          cacheWriteTokens,
          inputPricePerMillion: model.input_price_per_million,
          outputPricePerMillion: model.output_price_per_million,
          cacheReadPricePerMillion: model.cache_read_price_per_million,
          cacheWritePricePerMillion: model.cache_write_price_per_million,
          durationMs: Math.max(0, Date.now() - startedAtMs),
          errorCode,
        });
      }
      slot.release();
    }

    if (callStatus !== 'succeeded' || !usageId) {
      await this.audit.recordOperationBestEffort({
        actorUserId: actor.userId,
        actorUsername: actor.username,
        action: 'semantic_catalog.ai_suggest',
        resourceKind: 'data_source',
        resourceId: dataSourceId,
        outcome: 'failed',
        httpMethod: meta.httpMethod,
        httpPath: meta.httpPath,
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
        detail: {
          modelId: model.id,
          providerId: model.provider_id,
          usageId,
          errorCode: errorCode ?? 'UPSTREAM_ERROR',
        },
      });
      throw new BadGatewayException({
        errorCode: 'SERVICE_UNAVAILABLE',
        messageKey:
          errorCode === 'semanticSuggestion.timeout'
            ? 'semanticSuggestion.timeout'
            : 'semanticSuggestion.upstreamFailed',
      });
    }

    let validated;
    try {
      validated = parseAndValidateSemanticSuggestionOutput(rawModelText, approvedTables);
    } catch {
      await this.audit.recordOperationBestEffort({
        actorUserId: actor.userId,
        actorUsername: actor.username,
        action: 'semantic_catalog.ai_suggest',
        resourceKind: 'data_source',
        resourceId: dataSourceId,
        outcome: 'failed',
        httpMethod: meta.httpMethod,
        httpPath: meta.httpPath,
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
        detail: {
          modelId: model.id,
          providerId: model.provider_id,
          usageId,
          errorCode: 'INVALID_MODEL_OUTPUT',
        },
      });
      throw new BadRequestException({
        errorCode: 'VALIDATION_ERROR',
        messageKey: 'semanticSuggestion.invalidModelOutput',
      });
    }

    const estimatedCost = calculateEstimatedModelCost({
      usageAvailable,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      inputPricePerMillion: model.input_price_per_million,
      outputPricePerMillion: model.output_price_per_million,
      cacheReadPricePerMillion: model.cache_read_price_per_million,
      cacheWritePricePerMillion: model.cache_write_price_per_million,
    });

    // 5. Persist strictly as status = 'draft', source_origin = 'ai_suggested'.
    // NEVER overwrite existing confirmed entries or manual/demo_seed drafts.
    const now = this.clock.now();
    const persisted = await this.db.runInTransaction(async (manager) => {
      const created = { tables: 0, columns: 0, relations: 0, terms: 0 };
      const updatedDrafts = { tables: 0, columns: 0, relations: 0, terms: 0 };
      let skippedConfirmedCount = 0;
      let skippedManualDraftCount = 0;
      const entries: ConfirmSemanticEntryTarget[] = [];

      for (const t of validated.tables) {
        const existingRows = await this.db.query<ExistingStatusRow>(
          `SELECT id, status, source_origin
           FROM abi_semantic_table
           WHERE data_source_id = $1 AND database_name = $2 AND schema_name = $3 AND table_name = $4
           FOR UPDATE`,
          [dataSourceId, t.database, t.schema, t.table],
          manager,
        );
        const existing = existingRows[0];
        if (existing) {
          if (existing.status === 'confirmed') {
            skippedConfirmedCount += 1;
            continue;
          }
          if (existing.source_origin !== 'ai_suggested') {
            skippedManualDraftCount += 1;
            continue;
          }
          await this.db.query(
            `UPDATE abi_semantic_table
             SET display_name = $1,
                 description = $2,
                 aliases = $3::jsonb,
                 status = 'draft',
                 source_origin = 'ai_suggested',
                 confirmed_by = NULL,
                 confirmed_at = NULL,
                 updated_by = $4,
                 updated_at = $5
             WHERE id = $6`,
            [t.displayName, t.description, JSON.stringify(t.aliases), actor.userId, now, existing.id],
            manager,
          );
          updatedDrafts.tables += 1;
          entries.push({ entryType: 'table', id: existing.id });
        } else {
          const inserted = unpackMutationRows<{ id: string }>(
            await this.db.query<{ id: string }>(
              `INSERT INTO abi_semantic_table (
                 data_source_id, database_name, schema_name, table_name,
                 display_name, description, aliases,
                 status, source_origin, confirmed_by, confirmed_at,
                 created_by, updated_by, created_at, updated_at
               )
               VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, 'draft', 'ai_suggested', NULL, NULL, $8, $8, $9, $9)
               RETURNING id`,
              [
                dataSourceId,
                t.database,
                t.schema,
                t.table,
                t.displayName,
                t.description,
                JSON.stringify(t.aliases),
                actor.userId,
                now,
              ],
              manager,
            ),
          );
          created.tables += 1;
          entries.push({ entryType: 'table', id: inserted[0]!.id });
        }
      }

      for (const c of validated.columns) {
        const existingRows = await this.db.query<ExistingStatusRow>(
          `SELECT id, status, source_origin
           FROM abi_semantic_column
           WHERE data_source_id = $1 AND database_name = $2 AND schema_name = $3
             AND table_name = $4 AND column_name = $5
           FOR UPDATE`,
          [dataSourceId, c.database, c.schema, c.table, c.column],
          manager,
        );
        const existing = existingRows[0];
        if (existing) {
          if (existing.status === 'confirmed') {
            skippedConfirmedCount += 1;
            continue;
          }
          if (existing.source_origin !== 'ai_suggested') {
            skippedManualDraftCount += 1;
            continue;
          }
          await this.db.query(
            `UPDATE abi_semantic_column
             SET display_name = $1,
                 description = $2,
                 aliases = $3::jsonb,
                 semantic_role = $4,
                 unit = $5,
                 enum_values = $6::jsonb,
                 status = 'draft',
                 source_origin = 'ai_suggested',
                 confirmed_by = NULL,
                 confirmed_at = NULL,
                 updated_by = $7,
                 updated_at = $8
             WHERE id = $9`,
            [
              c.displayName,
              c.description,
              JSON.stringify(c.aliases),
              c.semanticRole ?? null,
              c.unit ?? null,
              JSON.stringify(c.enumValues),
              actor.userId,
              now,
              existing.id,
            ],
            manager,
          );
          updatedDrafts.columns += 1;
          entries.push({ entryType: 'column', id: existing.id });
        } else {
          const inserted = unpackMutationRows<{ id: string }>(
            await this.db.query<{ id: string }>(
              `INSERT INTO abi_semantic_column (
                 data_source_id, database_name, schema_name, table_name, column_name,
                 display_name, description, aliases, semantic_role, unit, enum_values,
                 status, source_origin, confirmed_by, confirmed_at,
                 created_by, updated_by, created_at, updated_at
               )
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11::jsonb, 'draft', 'ai_suggested', NULL, NULL, $12, $12, $13, $13)
               RETURNING id`,
              [
                dataSourceId,
                c.database,
                c.schema,
                c.table,
                c.column,
                c.displayName,
                c.description,
                JSON.stringify(c.aliases),
                c.semanticRole ?? null,
                c.unit ?? null,
                JSON.stringify(c.enumValues),
                actor.userId,
                now,
              ],
              manager,
            ),
          );
          created.columns += 1;
          entries.push({ entryType: 'column', id: inserted[0]!.id });
        }
      }

      for (const r of validated.relations) {
        const existingRows = await this.db.query<ExistingStatusRow>(
          `SELECT id, status, source_origin
           FROM abi_semantic_relation
           WHERE data_source_id = $1
             AND source_database = $2 AND source_schema = $3 AND source_table = $4 AND source_column = $5
             AND target_database = $6 AND target_schema = $7 AND target_table = $8 AND target_column = $9
           FOR UPDATE`,
          [
            dataSourceId,
            r.source.database,
            r.source.schema,
            r.source.table,
            r.source.column,
            r.target.database,
            r.target.schema,
            r.target.table,
            r.target.column,
          ],
          manager,
        );
        const existing = existingRows[0];
        if (existing) {
          if (existing.status === 'confirmed') {
            skippedConfirmedCount += 1;
            continue;
          }
          if (existing.source_origin !== 'ai_suggested') {
            skippedManualDraftCount += 1;
            continue;
          }
          await this.db.query(
            `UPDATE abi_semantic_relation
             SET join_type = $1,
                 cardinality = $2,
                 description = $3,
                 status = 'draft',
                 source_origin = 'ai_suggested',
                 confirmed_by = NULL,
                 confirmed_at = NULL,
                 updated_by = $4,
                 updated_at = $5
             WHERE id = $6`,
            [r.joinType, r.cardinality, r.description, actor.userId, now, existing.id],
            manager,
          );
          updatedDrafts.relations += 1;
          entries.push({ entryType: 'relation', id: existing.id });
        } else {
          const inserted = unpackMutationRows<{ id: string }>(
            await this.db.query<{ id: string }>(
              `INSERT INTO abi_semantic_relation (
                 data_source_id,
                 source_database, source_schema, source_table, source_column,
                 target_database, target_schema, target_table, target_column,
                 join_type, cardinality, description,
                 status, source_origin, confirmed_by, confirmed_at,
                 created_by, updated_by, created_at, updated_at
               )
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'draft', 'ai_suggested', NULL, NULL, $13, $13, $14, $14)
               RETURNING id`,
              [
                dataSourceId,
                r.source.database,
                r.source.schema,
                r.source.table,
                r.source.column,
                r.target.database,
                r.target.schema,
                r.target.table,
                r.target.column,
                r.joinType,
                r.cardinality,
                r.description,
                actor.userId,
                now,
              ],
              manager,
            ),
          );
          created.relations += 1;
          entries.push({ entryType: 'relation', id: inserted[0]!.id });
        }
      }

      for (const term of validated.terms) {
        const existingRows = await this.db.query<ExistingStatusRow>(
          `SELECT id, status, source_origin
           FROM abi_semantic_term
           WHERE data_source_id = $1 AND code = $2
           FOR UPDATE`,
          [dataSourceId, term.code],
          manager,
        );
        const existing = existingRows[0];
        if (existing) {
          if (existing.status === 'confirmed') {
            skippedConfirmedCount += 1;
            continue;
          }
          if (existing.source_origin !== 'ai_suggested') {
            skippedManualDraftCount += 1;
            continue;
          }
          await this.db.query(
            `UPDATE abi_semantic_term
             SET kind = $1,
                 name = $2,
                 aliases = $3::jsonb,
                 definition = $4,
                 filter_sql = $5,
                 aggregation_sql = $6,
                 referenced_columns = $7::jsonb,
                 unit = $8,
                 currency_note = $9,
                 status = 'draft',
                 source_origin = 'ai_suggested',
                 confirmed_by = NULL,
                 confirmed_at = NULL,
                 updated_by = $10,
                 updated_at = $11
             WHERE id = $12`,
            [
              term.kind,
              term.name,
              JSON.stringify(term.aliases),
              term.definition,
              term.filterSql ?? null,
              term.aggregationSql ?? null,
              JSON.stringify(term.referencedColumns),
              term.unit ?? null,
              term.currencyNote ?? null,
              actor.userId,
              now,
              existing.id,
            ],
            manager,
          );
          updatedDrafts.terms += 1;
          entries.push({ entryType: 'term', id: existing.id });
        } else {
          const inserted = unpackMutationRows<{ id: string }>(
            await this.db.query<{ id: string }>(
              `INSERT INTO abi_semantic_term (
                 data_source_id, kind, code, name, aliases, definition,
                 filter_sql, aggregation_sql, referenced_columns, unit, currency_note,
                 status, source_origin, confirmed_by, confirmed_at,
                 created_by, updated_by, created_at, updated_at
               )
               VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9::jsonb, $10, $11, 'draft', 'ai_suggested', NULL, NULL, $12, $12, $13, $13)
               RETURNING id`,
              [
                dataSourceId,
                term.kind,
                term.code,
                term.name,
                JSON.stringify(term.aliases),
                term.definition,
                term.filterSql ?? null,
                term.aggregationSql ?? null,
                JSON.stringify(term.referencedColumns),
                term.unit ?? null,
                term.currencyNote ?? null,
                actor.userId,
                now,
              ],
              manager,
            ),
          );
          created.terms += 1;
          entries.push({ entryType: 'term', id: inserted[0]!.id });
        }
      }

      const createdCount = created.tables + created.columns + created.relations + created.terms;
      const updatedDraftCount =
        updatedDrafts.tables + updatedDrafts.columns + updatedDrafts.relations + updatedDrafts.terms;

      await this.audit.recordOperation(
        {
          actorUserId: actor.userId,
          actorUsername: actor.username,
          action: 'semantic_catalog.ai_suggest',
          resourceKind: 'data_source',
          resourceId: dataSourceId,
          outcome: 'allowed',
          httpMethod: meta.httpMethod,
          httpPath: meta.httpPath,
          ipAddress: meta.ipAddress,
          userAgent: meta.userAgent,
          detail: {
            modelId: model.id,
            providerId: model.provider_id,
            usageId,
            currency: model.currency,
            estimatedCost,
            approvedTableCount: approvedTables.length,
            createdCount,
            updatedDraftCount,
            skippedConfirmedCount,
            skippedManualDraftCount,
            rejectedOutOfScopeCount: validated.rejectedOutOfScopeCount,
          },
        },
        manager,
      );

      return {
        created,
        updatedDrafts,
        createdCount,
        updatedDraftCount,
        skippedConfirmedCount,
        skippedManualDraftCount,
        entries,
      };
    });

    return {
      dataSourceId,
      modelId: model.id,
      usageId,
      usage: {
        usageAvailable,
        inputTokens,
        outputTokens,
        estimatedCost,
        currency: model.currency,
      },
      createdCount: persisted.createdCount,
      updatedDraftCount: persisted.updatedDraftCount,
      skippedConfirmedCount: persisted.skippedConfirmedCount,
      skippedManualDraftCount: persisted.skippedManualDraftCount,
      rejectedOutOfScopeCount: validated.rejectedOutOfScopeCount,
      created: persisted.created,
      updatedDrafts: persisted.updatedDrafts,
      entries: persisted.entries,
    };
  }

  private async acquireRateSlot(userId: string): Promise<{ release: () => void }> {
    if (this.activeCount >= SEMANTIC_SUGGESTION_MAX_GLOBAL_CONCURRENCY) {
      throw new HttpException(
        {
          errorCode: 'RATE_LIMITED',
          messageKey: 'semanticSuggestion.concurrencyLimited',
          retryAfterSeconds: 5,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    this.activeCount += 1;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.activeCount = Math.max(0, this.activeCount - 1);
    };

    try {
      const now = this.clock.now();
      const { windowStart, retryAfterSeconds, expiresAt } = getNaturalMinuteWindow(now);
      const rows = await this.db.query<{ count: number }>(
        `INSERT INTO abi_agent_rate_bucket (scope, subject_key, window_start, count, expires_at)
         VALUES ($1, $2, $3, 1, $4)
         ON CONFLICT (scope, subject_key, window_start) DO UPDATE
         SET count = abi_agent_rate_bucket.count + 1
         WHERE abi_agent_rate_bucket.count < $5
         RETURNING count`,
        [
          SEMANTIC_SUGGESTION_RATE_LIMIT_SCOPE,
          userId,
          windowStart.toISOString(),
          expiresAt.toISOString(),
          SEMANTIC_SUGGESTION_RATE_LIMIT_PER_MINUTE,
        ],
      );

      if (rows.length === 0) {
        release();
        throw new HttpException(
          {
            errorCode: 'RATE_LIMITED',
            messageKey: 'semanticSuggestion.rateLimited',
            retryAfterSeconds,
          },
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }

      return { release };
    } catch (error) {
      release();
      throw error;
    }
  }

  private async assertManageAccessAndExists(
    dataSourceId: string,
    userId: string,
    auditAction: string,
  ): Promise<DataSourceMetaRow> {
    const canManage = await this.authz.hasResourceAccess({
      userId,
      requiredPermission: 'data_source.manage',
      resourceKind: 'data_source',
      resourceId: dataSourceId,
      action: 'manage',
    });
    if (!canManage) {
      throw new ForbiddenException({
        errorCode: 'FORBIDDEN',
        messageKey: 'dataSource.permissionDenied',
        auditContext: {
          action: auditAction,
          resourceKind: 'data_source',
          resourceId: dataSourceId,
        },
      });
    }

    const rows = await this.db.query<DataSourceMetaRow>(
      'SELECT id, dialect, status FROM abi_data_source WHERE id = $1',
      [dataSourceId],
    );
    const row = rows[0];
    if (!row) {
      throw new NotFoundException({
        errorCode: 'NOT_FOUND',
        messageKey: 'dataSource.notFound',
      });
    }
    return row;
  }

  private async assertModelAccessAndReady(
    dataSourceId: string,
    modelId: string,
    userId: string,
  ): Promise<AuthorizedModelRow> {
    const rows = await this.db.query<AuthorizedModelRow>(
      `SELECT
         m.id,
         m.provider_id,
         p.protocol AS provider_protocol,
         p.base_url AS provider_base_url,
         p.auth_mode AS provider_auth_mode,
         p.allow_private_http AS provider_allow_private_http,
         p.status AS provider_status,
         p.config_version AS provider_config_version,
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
         m.status AS model_status,
         m.config_version AS model_config_version,
         EXISTS (
           SELECT 1
           FROM abi_resource_grant rg
           INNER JOIN abi_role_member rm ON rm.role_id = rg.subject_id
           WHERE rg.revoked_at IS NULL
             AND rg.subject_type = 'role'
             AND rg.resource_kind = 'model'
             AND rg.action = 'use'
             AND rg.resource_id = m.id::text
             AND rm.user_id = $2
         ) AS has_grant
       FROM abi_model m
       INNER JOIN abi_model_provider p ON p.id = m.provider_id
       WHERE m.id = $1
       LIMIT 1`,
      [modelId, userId],
    );

    const row = rows[0];
    if (!row || !row.has_grant) {
      throw new ForbiddenException({
        errorCode: 'FORBIDDEN',
        messageKey: 'semanticSuggestion.modelAccessDenied',
        auditContext: {
          action: 'semantic_catalog.ai_suggest',
          resourceKind: 'data_source',
          resourceId: dataSourceId,
          modelId,
          reason: 'model_access_denied',
        },
      });
    }

    if (
      row.provider_status !== 'active' ||
      row.model_status !== 'active' ||
      !row.text_ready ||
      !row.streaming_ready
    ) {
      throw new ConflictException({
        errorCode: 'CONFLICT',
        messageKey: 'semanticSuggestion.modelUnavailable',
      });
    }

    return row;
  }

  private async loadSnapshotTables(
    dataSourceId: string,
    manager?: EntityManager,
  ): Promise<SnapshotTable[] | null> {
    const rows = await this.db.query<SnapshotTablesRow>(
      'SELECT tables FROM abi_data_source_schema_snapshot WHERE data_source_id = $1',
      [dataSourceId],
      manager,
    );
    const row = rows[0];
    if (!row) return null;
    return Array.isArray(row.tables) ? row.tables : [];
  }

  private async loadApprovedRefs(
    dataSourceId: string,
    manager?: EntityManager,
  ): Promise<ApprovedScopeColumnRef[]> {
    const rows = await this.db.query<ApprovedColumnRefRow>(
      `SELECT database_name, schema_name, table_name, column_name
       FROM abi_data_source_approved_column
       WHERE data_source_id = $1`,
      [dataSourceId],
      manager,
    );
    return rows.map((r) => ({
      database: r.database_name,
      schema: r.schema_name,
      table: r.table_name,
      column: r.column_name,
    }));
  }
}
