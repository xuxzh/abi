import {
  AnalysisPresentationSchema,
  CreateAnalysisPresentationInputSchema,
  ExplorationClarificationSchema,
  ExplorationConfirmedContextSchema,
  boundExplorationRows,
  collectPresentationResultIds,
  validateAnalysisBlocks,
  type AnalysisPresentation,
  type ApprovedScopeColumnRef,
  type ClearConfirmedContextResponse,
  type ConfirmedContextResponse,
  type ControlledQueryCellValue,
  type ControlledQueryColumn,
  type ConversationExplorationSummary,
  type CreateAnalysisPresentationInput,
  type DataSourceDialect,
  type DataSourceEgressPolicy,
  type DataSourceScope,
  type DataSourceScopeMode,
  type EgressModesAppliedMap,
  type ExplorationClarification,
  type ExplorationClarificationOption,
  type ExplorationClarificationResponsePayload,
  type ExplorationClarificationStatus,
  type ExplorationConfirmedContext,
  type ExplorationEgressDecision,
  type ExplorationQueryResultMeta,
  type ExplorationQueryResultReadResponse,
  type ExplorationTruncationReason,
  type ExplorationUnavailableReason,
  type RedactedExplorationQueryResultMeta,
} from '@abi/shared';
import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { CLOCK, type Clock } from '../core/clock/clock.js';
import { toIsoString, unpackMutationRows } from '../core/database/pg-helpers.js';
import { PlatformDatabaseService } from '../core/database/platform-database.service.js';
import type { MutationAuditMeta } from '../core/http/mutation-meta.js';
import { computeSqlFingerprint } from '../data/controlled-query.service.js';
import { DataSourceSchemaService, scopeRefKey } from '../data/data-source-schema.service.js';
import { AuthorizationService, type AuthContext } from '../identity/index.js';
import { AuditWriteService } from '../system/audit/audit-write.service.js';
import { DataRetentionService } from './data-retention.service.js';

const DAY_MS = 86_400_000;

export interface SaveExplorationQueryResultInput {
  readonly id?: string;
  readonly conversationId: string;
  readonly taskId: string;
  readonly ownerUserId: string;
  readonly dataSourceId: string;
  readonly dataSourceName: string;
  readonly dialect: DataSourceDialect;
  readonly sqlText: string;
  readonly sqlFingerprint?: string;
  readonly paramNames: readonly string[];
  readonly referencedColumns: readonly ApprovedScopeColumnRef[];
  readonly columns: readonly ControlledQueryColumn[];
  readonly rows: readonly (readonly ControlledQueryCellValue[])[];
  readonly sourceTruncated: boolean;
  readonly durationMs: number;
  readonly egressPolicyApplied: DataSourceEgressPolicy;
  readonly egressDecision: ExplorationEgressDecision;
  readonly egressModesApplied?: EgressModesAppliedMap | null;
}

export interface SavedExplorationQueryResult {
  readonly id: string;
  readonly rowCount: number;
  readonly rowsByteSize: number;
  readonly truncated: boolean;
  readonly truncationReason: ExplorationTruncationReason | null;
  readonly expiresAt: string;
  readonly createdAt: string;
}

export interface SaveExplorationPresentationInput {
  readonly conversationId: string;
  readonly taskId: string;
  readonly ownerUserId: string;
  readonly scope?: DataSourceScope;
  readonly input: CreateAnalysisPresentationInput;
}

export interface CreateExplorationClarificationInput {
  readonly conversationId: string;
  readonly taskId: string;
  readonly ownerUserId: string;
  readonly question: string;
  readonly ambiguityTags: readonly string[];
  readonly options?: readonly ExplorationClarificationOption[];
  readonly allowFreeText?: boolean;
  readonly contextSummary?: string | null;
}

interface QueryResultRow {
  id: string;
  conversation_id: string;
  task_id: string;
  owner_user_id: string;
  data_source_id: string | null;
  data_source_name: string;
  dialect: DataSourceDialect;
  sql_text: string;
  sql_fingerprint: string;
  param_names: string[];
  referenced_columns: ApprovedScopeColumnRef[];
  columns: ControlledQueryColumn[];
  rows: ControlledQueryCellValue[][] | null;
  row_count: number;
  rows_byte_size: number;
  truncated: boolean;
  truncation_reason: ExplorationTruncationReason | null;
  duration_ms: number;
  egress_policy_applied: DataSourceEgressPolicy;
  egress_decision: ExplorationEgressDecision;
  rows_purged_at: Date | string | null;
  expires_at: Date | string;
  created_at: Date | string;
}

interface PresentationRow {
  id: string;
  conversation_id: string;
  task_id: string;
  title: string;
  period_label: string | null;
  caveats: string[];
  disclosures: {
    dataSourceIds: string[];
    appliedMetricCodes?: string[];
    notes?: string;
  };
  blocks: AnalysisPresentation['blocks'];
  validated_result_ids: string[];
  created_at: Date | string;
}

interface ClarificationRow {
  id: string;
  conversation_id: string;
  task_id: string;
  owner_user_id?: string;
  question: string;
  ambiguity_tags: string[];
  options: ExplorationClarificationOption[];
  allow_free_text: boolean;
  context_summary: string | null;
  status: ExplorationClarificationStatus;
  answered_by_task_id: string | null;
  response_payload: ExplorationClarificationResponsePayload | null;
  answered_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

function toNullableIso(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return toIsoString(value);
}

function toRedactedMeta(row: QueryResultRow): RedactedExplorationQueryResultMeta {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    taskId: row.task_id,
    dataSourceId: row.data_source_id,
    dataSourceName: row.data_source_name,
    dialect: row.dialect,
    sqlText: null,
    sqlFingerprint: row.sql_fingerprint.trim(),
    rowCount: Number(row.row_count),
    truncated: Boolean(row.truncated),
    truncationReason: row.truncation_reason ?? null,
    durationMs: Number(row.duration_ms),
    egressPolicyApplied: row.egress_policy_applied,
    egressDecision: row.egress_decision,
    rowsPurgedAt: toNullableIso(row.rows_purged_at),
    expiresAt: toIsoString(row.expires_at),
    createdAt: toIsoString(row.created_at),
  };
}

function toFullMeta(row: QueryResultRow): ExplorationQueryResultMeta {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    taskId: row.task_id,
    dataSourceId: row.data_source_id,
    dataSourceName: row.data_source_name,
    dialect: row.dialect,
    sqlText: row.sql_text,
    sqlFingerprint: row.sql_fingerprint.trim(),
    paramNames: Array.isArray(row.param_names) ? row.param_names : [],
    referencedColumns: Array.isArray(row.referenced_columns) ? row.referenced_columns : [],
    columns: Array.isArray(row.columns) ? row.columns : [],
    rowCount: Number(row.row_count),
    rowsByteSize: Number(row.rows_byte_size),
    truncated: Boolean(row.truncated),
    truncationReason: row.truncation_reason ?? null,
    durationMs: Number(row.duration_ms),
    egressPolicyApplied: row.egress_policy_applied,
    egressDecision: row.egress_decision,
    rowsPurgedAt: toNullableIso(row.rows_purged_at),
    expiresAt: toIsoString(row.expires_at),
    createdAt: toIsoString(row.created_at),
  };
}

function toPresentation(row: PresentationRow): AnalysisPresentation {
  return AnalysisPresentationSchema.parse({
    id: row.id,
    conversationId: row.conversation_id,
    taskId: row.task_id,
    title: row.title,
    periodLabel: row.period_label ?? null,
    caveats: Array.isArray(row.caveats) ? row.caveats : [],
    disclosures: row.disclosures,
    blocks: Array.isArray(row.blocks) ? row.blocks : [],
    validatedResultIds: Array.isArray(row.validated_result_ids) ? row.validated_result_ids : [],
    createdAt: toIsoString(row.created_at),
  });
}

function toClarification(row: ClarificationRow): ExplorationClarification {
  return ExplorationClarificationSchema.parse({
    id: row.id,
    conversationId: row.conversation_id,
    taskId: row.task_id,
    question: row.question,
    ambiguityTags: Array.isArray(row.ambiguity_tags) ? row.ambiguity_tags : [],
    options: Array.isArray(row.options) ? row.options : [],
    allowFreeText: Boolean(row.allow_free_text),
    contextSummary: row.context_summary ?? null,
    status: row.status,
    answeredByTaskId: row.answered_by_task_id ?? null,
    responsePayload: row.response_payload ?? null,
    answeredAt: toNullableIso(row.answered_at),
    createdAt: toIsoString(row.created_at),
    updatedAt: toIsoString(row.updated_at),
  });
}

const UNAVAILABLE_MESSAGE_KEYS: Record<ExplorationUnavailableReason, string> = {
  expired: 'exploration.resultUnavailable.expired',
  permission_denied: 'exploration.resultUnavailable.permissionDenied',
  data_source_inactive: 'exploration.resultUnavailable.dataSourceInactive',
  data_source_deleted: 'exploration.resultUnavailable.dataSourceDeleted',
  scope_drifted: 'exploration.resultUnavailable.scopeDrifted',
  unapproved_column: 'exploration.resultUnavailable.unapprovedColumn',
};

@Injectable()
export class ExplorationPersistenceService {
  constructor(
    @Inject(PlatformDatabaseService) private readonly db: PlatformDatabaseService,
    @Inject(AuthorizationService) private readonly authz: AuthorizationService,
    @Inject(DataSourceSchemaService) private readonly dataSourceSchema: DataSourceSchemaService,
    @Inject(DataRetentionService) private readonly retention: DataRetentionService,
    @Inject(AuditWriteService) private readonly audit: AuditWriteService,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  /**
   * Persists a bounded Exploration Result (max 2,000 rows, max 2 MiB UTF-8 JSON bytes)
   * with an expiry computed from the configured retention policy (default 7 days, clamped 1–90).
   */
  async saveQueryResult(
    input: SaveExplorationQueryResultInput,
    manager?: EntityManager,
  ): Promise<SavedExplorationQueryResult> {
    const bounded = boundExplorationRows(input.rows, input.sourceTruncated);
    const policy = await this.retention.getRetentionPolicy(manager);
    const now = this.clock.now();
    const expiresAt = new Date(now.getTime() + policy.explorationResultRetentionDays * DAY_MS);
    const sqlFingerprint = input.sqlFingerprint ?? computeSqlFingerprint(input.sqlText);

    const inserted = await this.db.query<{ id: string; created_at: Date | string }>(
      `INSERT INTO abi_exploration_query_result (
         id,
         conversation_id,
         task_id,
         owner_user_id,
         data_source_id,
         data_source_name,
         dialect,
         sql_text,
         sql_fingerprint,
         param_names,
         referenced_columns,
         columns,
         rows,
         row_count,
         rows_byte_size,
         truncated,
         truncation_reason,
         duration_ms,
         egress_policy_applied,
         egress_decision,
         egress_modes_applied,
         expires_at,
         created_at
       )
       VALUES (
         COALESCE($1::uuid, gen_random_uuid()),
         $2, $3, $4, $5, $6, $7, $8, $9,
         $10::jsonb, $11::jsonb, $12::jsonb, $13::jsonb,
         $14, $15, $16, $17, $18, $19, $20, $21::jsonb, $22, $23
       )
       RETURNING id, created_at`,
      [
        input.id ?? null,
        input.conversationId,
        input.taskId,
        input.ownerUserId,
        input.dataSourceId,
        input.dataSourceName.slice(0, 128),
        input.dialect,
        input.sqlText,
        sqlFingerprint,
        JSON.stringify(input.paramNames),
        JSON.stringify(input.referencedColumns),
        JSON.stringify(input.columns),
        JSON.stringify(bounded.rows),
        bounded.rowCount,
        bounded.rowsByteSize,
        bounded.truncated,
        bounded.truncationReason,
        Math.max(0, Math.trunc(input.durationMs)),
        input.egressPolicyApplied,
        input.egressDecision,
        input.egressModesApplied ? JSON.stringify(input.egressModesApplied) : null,
        expiresAt.toISOString(),
        now.toISOString(),
      ],
      manager,
    );

    const created = inserted[0]!;
    return {
      id: created.id,
      rowCount: bounded.rowCount,
      rowsByteSize: bounded.rowsByteSize,
      truncated: bounded.truncated,
      truncationReason: bounded.truncationReason,
      expiresAt: expiresAt.toISOString(),
      createdAt: toIsoString(created.created_at),
    };
  }

  /**
   * Validates every S11 block against task-owned, non-purged query results before persisting.
   */
  async savePresentation(
    input: SaveExplorationPresentationInput,
    manager?: EntityManager,
  ): Promise<AnalysisPresentation> {
    const parsed = CreateAnalysisPresentationInputSchema.parse(input.input);
    const referencedIds = collectPresentationResultIds(parsed.blocks);

    const resultRows = await this.db.query<{
      id: string;
      data_source_id: string | null;
      columns: ControlledQueryColumn[];
    }>(
      `SELECT id, data_source_id, columns
       FROM abi_exploration_query_result
       WHERE id = ANY($1::uuid[])
         AND conversation_id = $2
         AND task_id = $3
         AND owner_user_id = $4
         AND rows_purged_at IS NULL`,
      [referencedIds, input.conversationId, input.taskId, input.ownerUserId],
      manager,
    );

    const resultsById = new Map<string, readonly ControlledQueryColumn[]>(
      resultRows.map((row) => [row.id, Array.isArray(row.columns) ? row.columns : []]),
    );

    const validation = validateAnalysisBlocks(parsed.blocks, resultsById);
    if (!validation.ok) {
      throw new BadRequestException({
        errorCode: 'VALIDATION_ERROR',
        messageKey:
          validation.errorCode === 'UNKNOWN_RESULT_ID'
            ? 'exploration.presentationUnknownResult'
            : 'exploration.presentationUnknownColumn',
        details: { reason: validation.message },
      });
    }

    const disclosedIds = new Set(parsed.disclosures.dataSourceIds);
    for (const row of resultRows) {
      if (!row.data_source_id || !disclosedIds.has(row.data_source_id)) {
        throw new BadRequestException({
          errorCode: 'VALIDATION_ERROR',
          messageKey: 'exploration.presentationDisclosureMismatch',
          details: {
            reason: `Result ${row.id} belongs to data source ${row.data_source_id ?? 'deleted'}, which is missing from disclosures.dataSourceIds`,
          },
        });
      }
      if (input.scope?.mode === 'single' && row.data_source_id !== input.scope.dataSourceId) {
        throw new BadRequestException({
          errorCode: 'VALIDATION_ERROR',
          messageKey: 'exploration.presentationScopeMismatch',
          details: {
            reason: `Result ${row.id} belongs to a data source outside the active single-source scope`,
          },
        });
      }
    }

    const now = this.clock.now();
    const inserted = await this.db.query<{ id: string; created_at: Date | string }>(
      `INSERT INTO abi_exploration_presentation (
         conversation_id,
         task_id,
         owner_user_id,
         title,
         period_label,
         caveats,
         disclosures,
         blocks,
         validated_result_ids,
         created_at
       )
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8::jsonb, $9::jsonb, $10)
       RETURNING id, created_at`,
      [
        input.conversationId,
        input.taskId,
        input.ownerUserId,
        parsed.title,
        parsed.periodLabel ?? null,
        JSON.stringify(parsed.caveats),
        JSON.stringify(parsed.disclosures),
        JSON.stringify(parsed.blocks),
        JSON.stringify(validation.validatedResultIds),
        now.toISOString(),
      ],
      manager,
    );

    const created = inserted[0]!;
    return AnalysisPresentationSchema.parse({
      id: created.id,
      conversationId: input.conversationId,
      taskId: input.taskId,
      title: parsed.title,
      periodLabel: parsed.periodLabel ?? null,
      caveats: parsed.caveats,
      disclosures: parsed.disclosures,
      blocks: parsed.blocks,
      validatedResultIds: validation.validatedResultIds,
      createdAt: toIsoString(created.created_at),
    });
  }

  async createClarification(
    input: CreateExplorationClarificationInput,
    manager?: EntityManager,
  ): Promise<ExplorationClarification> {
    const now = this.clock.now();
    const rows = await this.db.query<ClarificationRow>(
      `INSERT INTO abi_exploration_clarification (
         conversation_id,
         task_id,
         owner_user_id,
         question,
         ambiguity_tags,
         options,
         allow_free_text,
         context_summary,
         status,
         created_at,
         updated_at
       )
       VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $8, 'open', $9, $9)
       RETURNING
         id, conversation_id, task_id, question, ambiguity_tags, options,
         allow_free_text, context_summary, status, answered_by_task_id,
         response_payload, answered_at, created_at, updated_at`,
      [
        input.conversationId,
        input.taskId,
        input.ownerUserId,
        input.question.slice(0, 500),
        JSON.stringify(input.ambiguityTags.slice(0, 8)),
        JSON.stringify((input.options ?? []).slice(0, 8)),
        input.allowFreeText ?? true,
        input.contextSummary ? input.contextSummary.slice(0, 500) : null,
        now.toISOString(),
      ],
      manager,
    );
    return toClarification(rows[0]!);
  }

  async markClarificationAnswered(
    input: {
      readonly clarificationId: string;
      readonly conversationId: string;
      readonly ownerUserId: string;
      readonly answeredByTaskId: string;
      readonly responsePayload: ExplorationClarificationResponsePayload;
    },
    manager?: EntityManager,
  ): Promise<ExplorationClarification | null> {
    const now = this.clock.now();
    const rows = unpackMutationRows<ClarificationRow>(
      await this.db.query(
        `UPDATE abi_exploration_clarification
         SET status = 'answered',
             answered_by_task_id = $1,
             response_payload = $2::jsonb,
             answered_at = $3,
             updated_at = $3
         WHERE id = $4
           AND conversation_id = $5
           AND owner_user_id = $6
           AND status = 'open'
         RETURNING
           id, conversation_id, task_id, question, ambiguity_tags, options,
           allow_free_text, context_summary, status, answered_by_task_id,
           response_payload, answered_at, created_at, updated_at`,
        [
          input.answeredByTaskId,
          JSON.stringify(input.responsePayload),
          now.toISOString(),
          input.clarificationId,
          input.conversationId,
          input.ownerUserId,
        ],
        manager,
      ),
    );
    return rows[0] ? toClarification(rows[0]) : null;
  }

  /**
   * Dismisses an open clarification owned by the caller (`open` -> `dismissed`).
   * Cross-user and missing IDs both return 404 (with denied audit on cross-user access).
   */
  async dismissClarification(
    auth: AuthContext,
    conversationId: string,
    clarificationId: string,
    meta: MutationAuditMeta,
  ): Promise<ExplorationClarification> {
    const rows = await this.db.query<ClarificationRow>(
      `SELECT
         id, conversation_id, task_id, owner_user_id, question, ambiguity_tags, options,
         allow_free_text, context_summary, status, answered_by_task_id,
         response_payload, answered_at, created_at, updated_at
       FROM abi_exploration_clarification
       WHERE id = $1 AND conversation_id = $2
       LIMIT 1`,
      [clarificationId, conversationId],
    );

    const found = rows[0];
    if (!found) {
      throw new NotFoundException({
        errorCode: 'NOT_FOUND',
        messageKey: 'exploration.clarificationNotFound',
      });
    }
    if (found.owner_user_id !== auth.userId) {
      await this.audit.recordOperationBestEffort({
        actorUserId: auth.userId,
        actorUsername: auth.username,
        action: 'exploration.clarification_dismiss',
        resourceKind: 'conversation',
        resourceId: conversationId,
        outcome: 'denied',
        httpMethod: meta.httpMethod,
        httpPath: meta.httpPath,
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
        detail: { clarificationId, reason: 'cross_user_denied' },
      });
      throw new NotFoundException({
        errorCode: 'NOT_FOUND',
        messageKey: 'exploration.clarificationNotFound',
      });
    }
    if (found.status !== 'open') {
      throw new ConflictException({
        errorCode: 'CONFLICT',
        messageKey: 'exploration.clarificationNotOpen',
      });
    }

    const now = this.clock.now();
    const updated = unpackMutationRows<ClarificationRow>(
      await this.db.query(
        `UPDATE abi_exploration_clarification
         SET status = 'dismissed',
             updated_at = $1
         WHERE id = $2
           AND conversation_id = $3
           AND owner_user_id = $4
           AND status = 'open'
         RETURNING
           id, conversation_id, task_id, question, ambiguity_tags, options,
           allow_free_text, context_summary, status, answered_by_task_id,
           response_payload, answered_at, created_at, updated_at`,
        [now.toISOString(), clarificationId, conversationId, auth.userId],
      ),
    );

    if (!updated[0]) {
      throw new ConflictException({
        errorCode: 'CONFLICT',
        messageKey: 'exploration.clarificationNotOpen',
      });
    }

    await this.audit.recordOperationBestEffort({
      actorUserId: auth.userId,
      actorUsername: auth.username,
      action: 'exploration.clarification_dismiss',
      resourceKind: 'conversation',
      resourceId: conversationId,
      outcome: 'allowed',
      httpMethod: meta.httpMethod,
      httpPath: meta.httpPath,
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
      detail: { clarificationId, status: 'dismissed' },
    });

    return toClarification(updated[0]);
  }

  /**
   * Re-reads a persisted Exploration Result with real-time verification of ownership,
   * expiry, `chat.use` ∩ `data_source.use` ∩ `Resource Grant(use)`, data source status,
   * and Approved Scope drift. Never returns business rows or raw SQL when any check fails.
   */
  async readQueryResult(
    auth: AuthContext,
    resultId: string,
    meta: MutationAuditMeta,
  ): Promise<ExplorationQueryResultReadResponse> {
    const rows = await this.db.query<QueryResultRow>(
      `SELECT
         id, conversation_id, task_id, owner_user_id, data_source_id, data_source_name,
         dialect, sql_text, sql_fingerprint, param_names, referenced_columns, columns,
         rows, row_count, rows_byte_size, truncated, truncation_reason, duration_ms,
         egress_policy_applied, egress_decision, rows_purged_at, expires_at, created_at
       FROM abi_exploration_query_result
       WHERE id = $1
       LIMIT 1`,
      [resultId],
    );

    const row = rows[0];
    if (!row) {
      throw new NotFoundException({
        errorCode: 'NOT_FOUND',
        messageKey: 'exploration.resultNotFound',
      });
    }

    if (row.owner_user_id !== auth.userId) {
      await this.audit.recordOperationBestEffort({
        actorUserId: auth.userId,
        actorUsername: auth.username,
        action: 'exploration.result_read',
        resourceKind: 'conversation',
        resourceId: row.conversation_id,
        outcome: 'denied',
        httpMethod: meta.httpMethod,
        httpPath: meta.httpPath,
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
        detail: { resultId, reason: 'cross_user_denied' },
      });
      throw new NotFoundException({
        errorCode: 'NOT_FOUND',
        messageKey: 'exploration.resultNotFound',
      });
    }

    const redact = (reason: ExplorationUnavailableReason): ExplorationQueryResultReadResponse => ({
      availability: 'redacted',
      reason,
      messageKey: UNAVAILABLE_MESSAGE_KEYS[reason],
      result: toRedactedMeta(row),
    });

    const nowMs = this.clock.now().getTime();
    const expiresAtMs = new Date(toIsoString(row.expires_at)).getTime();
    if (row.rows_purged_at !== null || row.rows === null || expiresAtMs <= nowMs) {
      return redact('expired');
    }

    if (!row.data_source_id) {
      return redact('data_source_deleted');
    }

    const canAccess = await this.authz.hasResourceAccess({
      userId: auth.userId,
      requiredPermission: ['chat.use', 'data_source.use'],
      resourceKind: 'data_source',
      resourceId: row.data_source_id,
      action: 'use',
    });
    if (!canAccess) {
      await this.audit.recordOperationBestEffort({
        actorUserId: auth.userId,
        actorUsername: auth.username,
        action: 'exploration.result_read',
        resourceKind: 'data_source',
        resourceId: row.data_source_id,
        outcome: 'denied',
        httpMethod: meta.httpMethod,
        httpPath: meta.httpPath,
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
        detail: { resultId, reason: 'permission_denied' },
      });
      return redact('permission_denied');
    }

    let catalog;
    try {
      catalog = await this.dataSourceSchema.loadApprovedActiveCatalog(row.data_source_id);
    } catch (error) {
      if (error instanceof NotFoundException) {
        return redact('data_source_deleted');
      }
      throw error;
    }

    if (catalog.status !== 'active') {
      return redact('data_source_inactive');
    }

    const activeKeys = new Set(catalog.activeEntries.map((entry) => scopeRefKey(entry)));
    const driftedKeys = new Set(catalog.driftedEntries.map((entry) => scopeRefKey(entry)));
    const referencedColumns = Array.isArray(row.referenced_columns) ? row.referenced_columns : [];

    for (const ref of referencedColumns) {
      const key = scopeRefKey(ref);
      if (driftedKeys.has(key)) {
        return redact('scope_drifted');
      }
      if (!activeKeys.has(key)) {
        return redact('unapproved_column');
      }
    }

    return {
      availability: 'available',
      result: toFullMeta(row),
      rows: row.rows,
    };
  }

  /**
   * Returns exploration metadata for a conversation without exposing business rows or raw SQL.
   * Callers read individual query results through `readQueryResult` for live authorization checks.
   */
  async getConversationExplorationSummary(
    auth: AuthContext,
    conversationId: string,
    meta: MutationAuditMeta,
  ): Promise<ConversationExplorationSummary> {
    const convRows = await this.db.query<{
      id: string;
      owner_user_id: string;
      active_data_source_mode: DataSourceScopeMode;
      active_data_source_id: string | null;
      confirmed_context: unknown;
    }>(
      `SELECT id, owner_user_id, active_data_source_mode, active_data_source_id, confirmed_context
       FROM abi_agent_conversation
       WHERE id = $1
       LIMIT 1`,
      [conversationId],
    );

    const conv = convRows[0];
    if (!conv) {
      throw new NotFoundException({
        errorCode: 'NOT_FOUND',
        messageKey: 'conversation.notFound',
      });
    }
    if (conv.owner_user_id !== auth.userId) {
      await this.audit.recordOperationBestEffort({
        actorUserId: auth.userId,
        actorUsername: auth.username,
        action: 'conversation.read',
        resourceKind: 'conversation',
        resourceId: conversationId,
        outcome: 'denied',
        httpMethod: meta.httpMethod,
        httpPath: meta.httpPath,
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
        detail: { reason: 'cross_user_denied' },
      });
      throw new NotFoundException({
        errorCode: 'NOT_FOUND',
        messageKey: 'conversation.notFound',
      });
    }

    const [resultRows, presentationRows, clarificationRows] = await Promise.all([
      this.db.query<QueryResultRow>(
        `SELECT
           id, conversation_id, task_id, owner_user_id, data_source_id, data_source_name,
           dialect, sql_text, sql_fingerprint, param_names, referenced_columns, columns,
           NULL::jsonb AS rows, row_count, rows_byte_size, truncated, truncation_reason,
           duration_ms, egress_policy_applied, egress_decision, rows_purged_at, expires_at, created_at
         FROM abi_exploration_query_result
         WHERE conversation_id = $1 AND owner_user_id = $2
         ORDER BY created_at DESC, id DESC`,
        [conversationId, auth.userId],
      ),
      this.db.query<PresentationRow>(
        `SELECT
           id, conversation_id, task_id, title, period_label, caveats, disclosures,
           blocks, validated_result_ids, created_at
         FROM abi_exploration_presentation
         WHERE conversation_id = $1 AND owner_user_id = $2
         ORDER BY created_at DESC, id DESC`,
        [conversationId, auth.userId],
      ),
      this.db.query<ClarificationRow>(
        `SELECT
           id, conversation_id, task_id, question, ambiguity_tags, options,
           allow_free_text, context_summary, status, answered_by_task_id,
           response_payload, answered_at, created_at, updated_at
         FROM abi_exploration_clarification
         WHERE conversation_id = $1 AND owner_user_id = $2
         ORDER BY created_at DESC, id DESC`,
        [conversationId, auth.userId],
      ),
    ]);

    const parsedContext = ExplorationConfirmedContextSchema.safeParse(conv.confirmed_context);
    const confirmedContext: ExplorationConfirmedContext = parsedContext.success
      ? parsedContext.data
      : {};

    return {
      conversationId: conv.id,
      activeDataSourceMode: conv.active_data_source_mode,
      activeDataSourceId: conv.active_data_source_id,
      confirmedContext,
      results: resultRows.map(toRedactedMeta),
      presentations: presentationRows.map(toPresentation),
      clarifications: clarificationRows.map(toClarification),
    };
  }

  async getConfirmedContext(
    auth: AuthContext,
    conversationId: string,
    meta: MutationAuditMeta,
  ): Promise<ConfirmedContextResponse> {
    const convRows = await this.db.query<{
      id: string;
      owner_user_id: string;
      confirmed_context: unknown;
    }>(
      `SELECT id, owner_user_id, confirmed_context
       FROM abi_agent_conversation
       WHERE id = $1
       LIMIT 1`,
      [conversationId],
    );

    const conv = convRows[0];
    if (!conv) {
      throw new NotFoundException({
        errorCode: 'NOT_FOUND',
        messageKey: 'conversation.notFound',
      });
    }
    if (conv.owner_user_id !== auth.userId) {
      await this.audit.recordOperationBestEffort({
        actorUserId: auth.userId,
        actorUsername: auth.username,
        action: 'conversation.read',
        resourceKind: 'conversation',
        resourceId: conversationId,
        outcome: 'denied',
        httpMethod: meta.httpMethod,
        httpPath: meta.httpPath,
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
        detail: { reason: 'cross_user_denied', resource: 'confirmed_context' },
      });
      throw new NotFoundException({
        errorCode: 'NOT_FOUND',
        messageKey: 'conversation.notFound',
      });
    }

    const parsed = ExplorationConfirmedContextSchema.safeParse(conv.confirmed_context);
    return {
      conversationId: conv.id,
      confirmedContext: parsed.success ? parsed.data : {},
    };
  }

  async clearConfirmedContext(
    auth: AuthContext,
    conversationId: string,
    meta: MutationAuditMeta,
  ): Promise<ClearConfirmedContextResponse> {
    const cleared = await this.db.runInTransaction(async (manager) => {
      const convRows = await this.db.query<{
        id: string;
        owner_user_id: string;
      }>(
        `SELECT id, owner_user_id
         FROM abi_agent_conversation
         WHERE id = $1
         FOR UPDATE`,
        [conversationId],
        manager,
      );

      const conv = convRows[0];
      if (!conv) {
        throw new NotFoundException({
          errorCode: 'NOT_FOUND',
          messageKey: 'conversation.notFound',
        });
      }
      if (conv.owner_user_id !== auth.userId) {
        await this.audit.recordOperation(
          {
            actorUserId: auth.userId,
            actorUsername: auth.username,
            action: 'exploration.confirmed_context_clear',
            resourceKind: 'conversation',
            resourceId: conversationId,
            outcome: 'denied',
            httpMethod: meta.httpMethod,
            httpPath: meta.httpPath,
            ipAddress: meta.ipAddress,
            userAgent: meta.userAgent,
            detail: { reason: 'cross_user_denied' },
          },
          manager,
        );
        return false;
      }

      await this.db.query(
        `UPDATE abi_agent_conversation
         SET confirmed_context = '{}'::jsonb,
             updated_at = $2
         WHERE id = $1`,
        [conversationId, this.clock.now().toISOString()],
        manager,
      );

      await this.audit.recordOperation(
        {
          actorUserId: auth.userId,
          actorUsername: auth.username,
          action: 'exploration.confirmed_context_clear',
          resourceKind: 'conversation',
          resourceId: conversationId,
          outcome: 'allowed',
          httpMethod: meta.httpMethod,
          httpPath: meta.httpPath,
          ipAddress: meta.ipAddress,
          userAgent: meta.userAgent,
          detail: { cleared: true },
        },
        manager,
      );

      return true;
    });

    if (!cleared) {
      throw new NotFoundException({
        errorCode: 'NOT_FOUND',
        messageKey: 'conversation.notFound',
      });
    }

    return {
      conversationId,
      confirmedContext: {},
      cleared: true,
    };
  }
}
