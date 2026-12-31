import {
  DEFAULT_SYSTEM_SETTINGS,
  EXPLORATION_EXPORT_MAX_BYTES_CEILING,
  EXPLORATION_EXPORT_MAX_ROWS_CEILING,
  EXPLORATION_EXPORT_RATE_LIMIT_SCOPE,
  SystemSettingValueSchemas,
  buildContentDispositionAttachment,
  buildExplorationMarkdownReport,
  serializeExplorationCsv,
  type AnalysisPresentation,
  type ApprovedScopeColumnRef,
  type ControlledQueryCellValue,
  type ControlledQueryColumn,
  type DataSourceEgressPolicy,
  type ExplorationEgressDecision,
  type ExplorationExportFormat,
  type ExplorationExportRequest,
  type MarkdownQueryDisclosure,
  type MarkdownReportSection,
} from '@abi/shared';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { CLOCK, type Clock } from '../core/clock/clock.js';
import { toIsoString } from '../core/database/pg-helpers.js';
import { PlatformDatabaseService } from '../core/database/platform-database.service.js';
import type { MutationAuditMeta } from '../core/http/mutation-meta.js';
import { redactSensitiveText } from '../core/security/redact.js';
import { DataSourceSchemaService, scopeRefKey } from '../data/data-source-schema.service.js';
import { AuthorizationService, type AuthContext } from '../identity/index.js';
import { getNaturalMinuteWindow } from '../models/model-probe-rate-limiter.service.js';
import { AuditWriteService } from '../system/audit/audit-write.service.js';

const EXPORT_SETTING_KEYS = [
  'exploration.exportMaxRows',
  'exploration.exportMaxBytes',
  'exploration.exportRateLimitPerUserPerMinute',
] as const;

interface ExportLimits {
  readonly maxRows: number;
  readonly maxBytes: number;
  readonly rateLimitPerMinute: number;
}

interface QueryResultExportRow {
  id: string;
  conversation_id: string;
  task_id: string;
  owner_user_id: string;
  data_source_id: string | null;
  data_source_name: string;
  dialect: string;
  sql_text: string;
  sql_fingerprint: string;
  referenced_columns: ApprovedScopeColumnRef[];
  columns: ControlledQueryColumn[];
  rows: ControlledQueryCellValue[][] | null;
  row_count: number;
  rows_byte_size: number;
  truncated: boolean;
  truncation_reason: string | null;
  duration_ms: number;
  egress_policy_applied: DataSourceEgressPolicy;
  egress_decision: ExplorationEgressDecision;
  rows_purged_at: Date | string | null;
  expires_at: Date | string;
  created_at: Date | string;
}

interface PresentationExportRow {
  id: string;
  conversation_id: string;
  task_id: string;
  owner_user_id: string;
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

interface TaskOwnerRow {
  id: string;
  conversation_id: string;
  owner_user_id: string;
}

export interface ExportArtifactResponse {
  readonly format: ExplorationExportFormat;
  readonly contentType: string;
  readonly contentDisposition: string;
  readonly body: Buffer;
  readonly rowCount: number;
  readonly byteSize: number;
  readonly truncated: boolean;
  readonly formulaGuardAppliedCount: number;
}

interface ExportAuditContext {
  readonly format: ExplorationExportFormat;
  readonly resourceKind: string | null;
  readonly resourceId: string | null;
  readonly dataSourceId: string | null;
  readonly dataSourceIds?: readonly string[];
  readonly taskId: string | null;
  readonly resultId: string | null;
  readonly presentationId: string | null;
  readonly rowCount: number;
  readonly byteSize: number;
  readonly truncated: boolean;
  readonly formulaGuardAppliedCount: number;
  readonly reason?: string;
}

function collectPresentationResultIds(presentation: PresentationExportRow): string[] {
  const ids = new Set<string>(
    Array.isArray(presentation.validated_result_ids) ? presentation.validated_result_ids : [],
  );
  const blocks = Array.isArray(presentation.blocks) ? presentation.blocks : [];
  for (const block of blocks) {
    if (block.type === 'kpi_cards') {
      for (const item of block.items) {
        ids.add(item.resultId);
      }
    } else {
      ids.add(block.resultId);
    }
  }
  return Array.from(ids);
}

@Injectable()
export class ExplorationExportService {
  constructor(
    @Inject(PlatformDatabaseService) private readonly db: PlatformDatabaseService,
    @Inject(AuthorizationService) private readonly authz: AuthorizationService,
    @Inject(DataSourceSchemaService) private readonly dataSourceSchema: DataSourceSchemaService,
    @Inject(AuditWriteService) private readonly audit: AuditWriteService,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async exportExploration(
    auth: AuthContext,
    input: ExplorationExportRequest,
    meta: MutationAuditMeta,
  ): Promise<ExportArtifactResponse> {
    // 1. Live export.use check BEFORE any existence lookup to prevent 403/404 enumeration.
    const hasExportPermission = await this.authz.hasPermissions(auth.userId, ['export.use']);
    if (!hasExportPermission) {
      this.throwForbidden('exploration.export.permissionDenied', {
        format: input.format,
        resourceKind: input.format === 'csv' ? 'exploration_result' : 'exploration_presentation',
        resourceId:
          input.format === 'csv'
            ? input.resultId
            : (input.presentationId ?? input.taskId ?? null),
        dataSourceId: null,
        taskId: input.format === 'markdown' ? (input.taskId ?? null) : null,
        resultId: input.format === 'csv' ? input.resultId : null,
        presentationId: input.format === 'markdown' ? (input.presentationId ?? null) : null,
        rowCount: 0,
        byteSize: 0,
        truncated: false,
        formulaGuardAppliedCount: 0,
        reason: 'missing_export_permission',
      });
    }

    if (input.format === 'csv') {
      return this.exportCsv(auth, input.resultId, meta);
    }

    return this.exportMarkdown(auth, input, meta);
  }

  private async exportCsv(
    auth: AuthContext,
    resultId: string,
    meta: MutationAuditMeta,
  ): Promise<ExportArtifactResponse> {
    const rows = await this.db.query<QueryResultExportRow>(
      `SELECT
         id, conversation_id, task_id, owner_user_id, data_source_id, data_source_name,
         dialect, sql_text, sql_fingerprint, referenced_columns, columns, rows,
         row_count, rows_byte_size, truncated, truncation_reason, duration_ms,
         egress_policy_applied, egress_decision, rows_purged_at, expires_at, created_at
       FROM abi_exploration_query_result
       WHERE id = $1
       LIMIT 1`,
      [resultId],
    );

    const row = rows[0];
    if (!row) {
      await this.recordDeniedAudit(auth, meta, {
        format: 'csv',
        resourceKind: 'exploration_result',
        resourceId: resultId,
        dataSourceId: null,
        taskId: null,
        resultId,
        presentationId: null,
        rowCount: 0,
        byteSize: 0,
        truncated: false,
        formulaGuardAppliedCount: 0,
        reason: 'result_not_found',
      });
      throw new NotFoundException({
        errorCode: 'NOT_FOUND',
        messageKey: 'exploration.export.notFound',
      });
    }

    const now = this.clock.now();
    await this.verifyResultForExport(auth, meta, row, now.getTime(), 'csv', null);

    const limits = await this.loadExportLimits();
    await this.consumeRateBucketOrThrow(auth, meta, limits.rateLimitPerMinute, {
      format: 'csv',
      resourceKind: 'data_source',
      resourceId: row.data_source_id,
      dataSourceId: row.data_source_id,
      taskId: row.task_id,
      resultId: row.id,
      presentationId: null,
      rowCount: Number(row.row_count),
      byteSize: 0,
      truncated: Boolean(row.truncated),
      formulaGuardAppliedCount: 0,
    });

    const dataRows = Array.isArray(row.rows) ? row.rows : [];
    const columns = Array.isArray(row.columns) ? row.columns : [];

    if (dataRows.length > limits.maxRows) {
      await this.recordDeniedAudit(auth, meta, {
        format: 'csv',
        resourceKind: 'data_source',
        resourceId: row.data_source_id,
        dataSourceId: row.data_source_id,
        taskId: row.task_id,
        resultId: row.id,
        presentationId: null,
        rowCount: dataRows.length,
        byteSize: 0,
        truncated: Boolean(row.truncated),
        formulaGuardAppliedCount: 0,
        reason: 'row_limit_exceeded',
      });
      throw new BadRequestException({
        errorCode: 'EXPORT_LIMIT_EXCEEDED',
        messageKey: 'exploration.export.rowLimitExceeded',
      });
    }

    const csv = serializeExplorationCsv({ columns, rows: dataRows });
    if (csv.byteSize > limits.maxBytes) {
      await this.recordDeniedAudit(auth, meta, {
        format: 'csv',
        resourceKind: 'data_source',
        resourceId: row.data_source_id,
        dataSourceId: row.data_source_id,
        taskId: row.task_id,
        resultId: row.id,
        presentationId: null,
        rowCount: csv.rowCount,
        byteSize: csv.byteSize,
        truncated: Boolean(row.truncated),
        formulaGuardAppliedCount: csv.formulaGuardAppliedCount,
        reason: 'byte_limit_exceeded',
      });
      throw new BadRequestException({
        errorCode: 'EXPORT_LIMIT_EXCEEDED',
        messageKey: 'exploration.export.byteLimitExceeded',
      });
    }

    await this.recordAllowedAudit(auth, meta, {
      format: 'csv',
      resourceKind: 'data_source',
      resourceId: row.data_source_id,
      dataSourceId: row.data_source_id,
      taskId: row.task_id,
      resultId: row.id,
      presentationId: null,
      rowCount: csv.rowCount,
      byteSize: csv.byteSize,
      truncated: Boolean(row.truncated),
      formulaGuardAppliedCount: csv.formulaGuardAppliedCount,
    });

    return {
      format: 'csv',
      contentType: 'text/csv; charset=utf-8',
      contentDisposition: buildContentDispositionAttachment(
        `${row.data_source_name}-${row.id.slice(0, 8)}`,
        'csv',
      ),
      body: Buffer.from(csv.content, 'utf8'),
      rowCount: csv.rowCount,
      byteSize: csv.byteSize,
      truncated: Boolean(row.truncated),
      formulaGuardAppliedCount: csv.formulaGuardAppliedCount,
    };
  }

  private async exportMarkdown(
    auth: AuthContext,
    input: Extract<ExplorationExportRequest, { format: 'markdown' }>,
    meta: MutationAuditMeta,
  ): Promise<ExportArtifactResponse> {
    let presentation: PresentationExportRow | null = null;
    let targetTaskId: string | null = input.taskId ?? null;
    let conversationId: string | null = null;

    if (input.presentationId) {
      const presRows = await this.db.query<PresentationExportRow>(
        `SELECT
           id, conversation_id, task_id, owner_user_id, title, period_label,
           caveats, disclosures, blocks, validated_result_ids, created_at
         FROM abi_exploration_presentation
         WHERE id = $1
         LIMIT 1`,
        [input.presentationId],
      );
      const found = presRows[0];
      if (!found) {
        await this.recordDeniedAudit(auth, meta, {
          format: 'markdown',
          resourceKind: 'exploration_presentation',
          resourceId: input.presentationId,
          dataSourceId: null,
          taskId: null,
          resultId: null,
          presentationId: input.presentationId,
          rowCount: 0,
          byteSize: 0,
          truncated: false,
          formulaGuardAppliedCount: 0,
          reason: 'presentation_not_found',
        });
        throw new NotFoundException({
          errorCode: 'NOT_FOUND',
          messageKey: 'exploration.export.notFound',
        });
      }
      if (found.owner_user_id !== auth.userId) {
        await this.recordDeniedAudit(auth, meta, {
          format: 'markdown',
          resourceKind: 'exploration_presentation',
          resourceId: input.presentationId,
          dataSourceId: null,
          taskId: found.task_id,
          resultId: null,
          presentationId: input.presentationId,
          rowCount: 0,
          byteSize: 0,
          truncated: false,
          formulaGuardAppliedCount: 0,
          reason: 'cross_user_denied',
        });
        throw new NotFoundException({
          errorCode: 'NOT_FOUND',
          messageKey: 'exploration.export.notFound',
        });
      }
      presentation = found;
      targetTaskId = found.task_id;
      conversationId = found.conversation_id;
    } else if (input.taskId) {
      const taskRows = await this.db.query<TaskOwnerRow>(
        `SELECT id, conversation_id, owner_user_id
         FROM abi_agent_task
         WHERE id = $1
         LIMIT 1`,
        [input.taskId],
      );
      const task = taskRows[0];
      if (!task) {
        await this.recordDeniedAudit(auth, meta, {
          format: 'markdown',
          resourceKind: 'agent_task',
          resourceId: input.taskId,
          dataSourceId: null,
          taskId: input.taskId,
          resultId: null,
          presentationId: null,
          rowCount: 0,
          byteSize: 0,
          truncated: false,
          formulaGuardAppliedCount: 0,
          reason: 'task_not_found',
        });
        throw new NotFoundException({
          errorCode: 'NOT_FOUND',
          messageKey: 'exploration.export.notFound',
        });
      }
      if (task.owner_user_id !== auth.userId) {
        await this.recordDeniedAudit(auth, meta, {
          format: 'markdown',
          resourceKind: 'agent_task',
          resourceId: input.taskId,
          dataSourceId: null,
          taskId: input.taskId,
          resultId: null,
          presentationId: null,
          rowCount: 0,
          byteSize: 0,
          truncated: false,
          formulaGuardAppliedCount: 0,
          reason: 'cross_user_denied',
        });
        throw new NotFoundException({
          errorCode: 'NOT_FOUND',
          messageKey: 'exploration.export.notFound',
        });
      }
      conversationId = task.conversation_id;

      const presRows = await this.db.query<PresentationExportRow>(
        `SELECT
           id, conversation_id, task_id, owner_user_id, title, period_label,
           caveats, disclosures, blocks, validated_result_ids, created_at
         FROM abi_exploration_presentation
         WHERE task_id = $1 AND owner_user_id = $2
         ORDER BY created_at DESC, id DESC
         LIMIT 1`,
        [input.taskId, auth.userId],
      );
      presentation = presRows[0] ?? null;
    }

    const resultRows = presentation
      ? await this.loadResultsByIds(collectPresentationResultIds(presentation))
      : await this.loadResultsByTaskId(targetTaskId!, auth.userId);

    if (presentation) {
      const expectedIds = collectPresentationResultIds(presentation);
      const foundIds = new Set(resultRows.map((r) => r.id));
      for (const expectedId of expectedIds) {
        if (!foundIds.has(expectedId)) {
          await this.recordDeniedAudit(auth, meta, {
            format: 'markdown',
            resourceKind: 'exploration_presentation',
            resourceId: presentation.id,
            dataSourceId: null,
            taskId: presentation.task_id,
            resultId: expectedId,
            presentationId: presentation.id,
            rowCount: 0,
            byteSize: 0,
            truncated: false,
            formulaGuardAppliedCount: 0,
            reason: 'result_not_found',
          });
          throw new NotFoundException({
            errorCode: 'NOT_FOUND',
            messageKey: 'exploration.export.notFound',
          });
        }
      }
    }

    if (resultRows.length === 0) {
      await this.recordDeniedAudit(auth, meta, {
        format: 'markdown',
        resourceKind: presentation ? 'exploration_presentation' : 'agent_task',
        resourceId: presentation?.id ?? targetTaskId,
        dataSourceId: null,
        taskId: targetTaskId,
        resultId: null,
        presentationId: presentation?.id ?? null,
        rowCount: 0,
        byteSize: 0,
        truncated: false,
        formulaGuardAppliedCount: 0,
        reason: 'no_exportable_results',
      });
      throw new NotFoundException({
        errorCode: 'NOT_FOUND',
        messageKey: 'exploration.export.noExportableResults',
      });
    }

    const now = this.clock.now();
    const resultsById = new Map<string, QueryResultExportRow>();
    const dataSourceIds = new Set<string>();
    const dataSourceNames = new Set<string>();
    let anyTruncated = false;

    for (const row of resultRows) {
      await this.verifyResultForExport(
        auth,
        meta,
        row,
        now.getTime(),
        'markdown',
        presentation?.id ?? null,
      );
      resultsById.set(row.id, row);
      if (row.data_source_id) {
        dataSourceIds.add(row.data_source_id);
      }
      dataSourceNames.add(row.data_source_name);
      if (row.truncated) {
        anyTruncated = true;
      }
    }

    const primaryDataSourceId =
      dataSourceIds.size === 1 ? Array.from(dataSourceIds)[0]! : null;
    const limits = await this.loadExportLimits();

    await this.consumeRateBucketOrThrow(auth, meta, limits.rateLimitPerMinute, {
      format: 'markdown',
      resourceKind: primaryDataSourceId ? 'data_source' : 'conversation',
      resourceId: primaryDataSourceId ?? conversationId,
      dataSourceId: primaryDataSourceId,
      dataSourceIds: Array.from(dataSourceIds),
      taskId: targetTaskId,
      resultId: resultRows.length === 1 ? resultRows[0]!.id : null,
      presentationId: presentation?.id ?? null,
      rowCount: 0,
      byteSize: 0,
      truncated: anyTruncated,
      formulaGuardAppliedCount: 0,
    });

    const assistantMsgRows = targetTaskId
      ? await this.db.query<{ content: string }>(
          `SELECT content
           FROM abi_agent_message
           WHERE task_id = $1 AND role = 'assistant'
           LIMIT 1`,
          [targetTaskId],
        )
      : [];
    const summaryText = assistantMsgRows[0]?.content
      ? redactSensitiveText(assistantMsgRows[0].content)
      : null;

    const { sections, estimatedRowCount } = buildMarkdownSections(presentation, resultRows, resultsById);

    if (estimatedRowCount > limits.maxRows) {
      await this.recordDeniedAudit(auth, meta, {
        format: 'markdown',
        resourceKind: primaryDataSourceId ? 'data_source' : 'conversation',
        resourceId: primaryDataSourceId ?? conversationId,
        dataSourceId: primaryDataSourceId,
        dataSourceIds: Array.from(dataSourceIds),
        taskId: targetTaskId,
        resultId: resultRows.length === 1 ? resultRows[0]!.id : null,
        presentationId: presentation?.id ?? null,
        rowCount: estimatedRowCount,
        byteSize: 0,
        truncated: anyTruncated,
        formulaGuardAppliedCount: 0,
        reason: 'row_limit_exceeded',
      });
      throw new BadRequestException({
        errorCode: 'EXPORT_LIMIT_EXCEEDED',
        messageKey: 'exploration.export.rowLimitExceeded',
      });
    }

    const queries: MarkdownQueryDisclosure[] = resultRows.map((row) => ({
      dataSourceName: row.data_source_name,
      sqlText: redactSensitiveText(row.sql_text),
      sqlFingerprint: row.sql_fingerprint.trim(),
      rowCount: Number(row.row_count),
      durationMs: Number(row.duration_ms),
      truncated: Boolean(row.truncated),
      egressPolicy: row.egress_policy_applied,
      egressDecision: row.egress_decision,
    }));

    const title = presentation?.title ?? `Exploration Report (${targetTaskId!.slice(0, 8)})`;
    const report = buildExplorationMarkdownReport({
      title,
      periodLabel: presentation?.period_label ?? null,
      generatedAt: now.toISOString(),
      summaryText,
      dataSourceNames: Array.from(dataSourceNames),
      appliedMetricCodes: presentation?.disclosures.appliedMetricCodes,
      disclosureNotes: presentation?.disclosures.notes
        ? redactSensitiveText(presentation.disclosures.notes)
        : null,
      caveats: presentation?.caveats,
      sections,
      queries,
    });

    if (report.byteSize > limits.maxBytes) {
      await this.recordDeniedAudit(auth, meta, {
        format: 'markdown',
        resourceKind: primaryDataSourceId ? 'data_source' : 'conversation',
        resourceId: primaryDataSourceId ?? conversationId,
        dataSourceId: primaryDataSourceId,
        dataSourceIds: Array.from(dataSourceIds),
        taskId: targetTaskId,
        resultId: resultRows.length === 1 ? resultRows[0]!.id : null,
        presentationId: presentation?.id ?? null,
        rowCount: report.rowCount,
        byteSize: report.byteSize,
        truncated: anyTruncated,
        formulaGuardAppliedCount: 0,
        reason: 'byte_limit_exceeded',
      });
      throw new BadRequestException({
        errorCode: 'EXPORT_LIMIT_EXCEEDED',
        messageKey: 'exploration.export.byteLimitExceeded',
      });
    }

    await this.recordAllowedAudit(auth, meta, {
      format: 'markdown',
      resourceKind: primaryDataSourceId ? 'data_source' : 'conversation',
      resourceId: primaryDataSourceId ?? conversationId,
      dataSourceId: primaryDataSourceId,
      dataSourceIds: Array.from(dataSourceIds),
      taskId: targetTaskId,
      resultId: resultRows.length === 1 ? resultRows[0]!.id : null,
      presentationId: presentation?.id ?? null,
      rowCount: report.rowCount,
      byteSize: report.byteSize,
      truncated: anyTruncated,
      formulaGuardAppliedCount: 0,
    });

    return {
      format: 'markdown',
      contentType: 'text/markdown; charset=utf-8',
      contentDisposition: buildContentDispositionAttachment(title, 'md'),
      body: Buffer.from(report.content, 'utf8'),
      rowCount: report.rowCount,
      byteSize: report.byteSize,
      truncated: anyTruncated,
      formulaGuardAppliedCount: 0,
    };
  }

  private async verifyResultForExport(
    auth: AuthContext,
    meta: MutationAuditMeta,
    row: QueryResultExportRow,
    nowMs: number,
    format: ExplorationExportFormat,
    presentationId: string | null,
  ): Promise<void> {
    const baseCtx: ExportAuditContext = {
      format,
      resourceKind: row.data_source_id ? 'data_source' : 'exploration_result',
      resourceId: row.data_source_id ?? row.id,
      dataSourceId: row.data_source_id,
      taskId: row.task_id,
      resultId: row.id,
      presentationId,
      rowCount: 0,
      byteSize: 0,
      truncated: Boolean(row.truncated),
      formulaGuardAppliedCount: 0,
    };

    if (row.owner_user_id !== auth.userId) {
      await this.recordDeniedAudit(auth, meta, {
        ...baseCtx,
        resourceKind: 'exploration_result',
        resourceId: row.id,
        reason: 'cross_user_denied',
      });
      throw new NotFoundException({
        errorCode: 'NOT_FOUND',
        messageKey: 'exploration.export.notFound',
      });
    }

    const expiresAtMs = new Date(toIsoString(row.expires_at)).getTime();
    if (row.rows_purged_at !== null || row.rows === null || expiresAtMs <= nowMs) {
      await this.recordDeniedAudit(auth, meta, {
        ...baseCtx,
        reason: 'expired',
      });
      throw new ConflictException({
        errorCode: 'CONFLICT',
        messageKey: 'exploration.export.expired',
      });
    }

    if (!row.data_source_id) {
      await this.recordDeniedAudit(auth, meta, {
        ...baseCtx,
        resourceKind: 'exploration_result',
        resourceId: row.id,
        reason: 'data_source_deleted',
      });
      throw new NotFoundException({
        errorCode: 'NOT_FOUND',
        messageKey: 'exploration.export.notFound',
      });
    }

    const hasUseAccess = await this.authz.hasResourceAccess({
      userId: auth.userId,
      requiredPermission: ['data_source.use'],
      resourceKind: 'data_source',
      resourceId: row.data_source_id,
      action: 'use',
    });
    if (!hasUseAccess) {
      this.throwForbidden('exploration.export.permissionDenied', {
        ...baseCtx,
        reason: 'data_source_permission_denied',
      });
    }

    let catalog;
    try {
      catalog = await this.dataSourceSchema.loadApprovedActiveCatalog(row.data_source_id);
    } catch (error) {
      if (error instanceof NotFoundException) {
        await this.recordDeniedAudit(auth, meta, {
          ...baseCtx,
          reason: 'data_source_deleted',
        });
        throw new NotFoundException({
          errorCode: 'NOT_FOUND',
          messageKey: 'exploration.export.notFound',
        });
      }
      throw error;
    }

    if (catalog.status !== 'active') {
      this.throwForbidden('exploration.export.dataSourceInactive', {
        ...baseCtx,
        reason: 'data_source_inactive',
      });
    }

    if (!catalog.allowExport) {
      this.throwForbidden('exploration.export.dataSourceExportDisabled', {
        ...baseCtx,
        reason: 'data_source_export_disabled',
      });
    }

    const activeKeys = new Set(catalog.activeEntries.map((entry) => scopeRefKey(entry)));
    const driftedKeys = new Set(catalog.driftedEntries.map((entry) => scopeRefKey(entry)));
    const referencedColumns = Array.isArray(row.referenced_columns) ? row.referenced_columns : [];

    for (const ref of referencedColumns) {
      const key = scopeRefKey(ref);
      if (driftedKeys.has(key)) {
        this.throwForbidden('exploration.export.scopeDrifted', {
          ...baseCtx,
          reason: 'scope_drifted',
        });
      }
      if (!activeKeys.has(key)) {
        this.throwForbidden('exploration.export.unapprovedColumn', {
          ...baseCtx,
          reason: 'unapproved_column',
        });
      }
    }
  }

  private async loadResultsByIds(ids: readonly string[]): Promise<QueryResultExportRow[]> {
    if (ids.length === 0) return [];
    return this.db.query<QueryResultExportRow>(
      `SELECT
         id, conversation_id, task_id, owner_user_id, data_source_id, data_source_name,
         dialect, sql_text, sql_fingerprint, referenced_columns, columns, rows,
         row_count, rows_byte_size, truncated, truncation_reason, duration_ms,
         egress_policy_applied, egress_decision, rows_purged_at, expires_at, created_at
       FROM abi_exploration_query_result
       WHERE id = ANY($1::uuid[])
       ORDER BY created_at ASC, id ASC`,
      [ids],
    );
  }

  private async loadResultsByTaskId(
    taskId: string,
    ownerUserId: string,
  ): Promise<QueryResultExportRow[]> {
    return this.db.query<QueryResultExportRow>(
      `SELECT
         id, conversation_id, task_id, owner_user_id, data_source_id, data_source_name,
         dialect, sql_text, sql_fingerprint, referenced_columns, columns, rows,
         row_count, rows_byte_size, truncated, truncation_reason, duration_ms,
         egress_policy_applied, egress_decision, rows_purged_at, expires_at, created_at
       FROM abi_exploration_query_result
       WHERE task_id = $1 AND owner_user_id = $2
       ORDER BY created_at ASC, id ASC`,
      [taskId, ownerUserId],
    );
  }

  private async loadExportLimits(): Promise<ExportLimits> {
    const rows = await this.db.query<{ key: string; value: unknown }>(
      `SELECT key, value
       FROM abi_system_setting
       WHERE key = ANY($1::text[])`,
      [EXPORT_SETTING_KEYS],
    );
    const map = new Map<string, unknown>(rows.map((r) => [r.key, r.value]));

    const parsedMaxRows = SystemSettingValueSchemas['exploration.exportMaxRows'].safeParse(
      map.get('exploration.exportMaxRows'),
    );
    const parsedMaxBytes = SystemSettingValueSchemas['exploration.exportMaxBytes'].safeParse(
      map.get('exploration.exportMaxBytes'),
    );
    const parsedRateLimit = SystemSettingValueSchemas[
      'exploration.exportRateLimitPerUserPerMinute'
    ].safeParse(map.get('exploration.exportRateLimitPerUserPerMinute'));

    return {
      maxRows: Math.min(
        parsedMaxRows.success
          ? parsedMaxRows.data
          : DEFAULT_SYSTEM_SETTINGS['exploration.exportMaxRows'],
        EXPLORATION_EXPORT_MAX_ROWS_CEILING,
      ),
      maxBytes: Math.min(
        parsedMaxBytes.success
          ? parsedMaxBytes.data
          : DEFAULT_SYSTEM_SETTINGS['exploration.exportMaxBytes'],
        EXPLORATION_EXPORT_MAX_BYTES_CEILING,
      ),
      rateLimitPerMinute: parsedRateLimit.success
        ? parsedRateLimit.data
        : DEFAULT_SYSTEM_SETTINGS['exploration.exportRateLimitPerUserPerMinute'],
    };
  }

  private async consumeRateBucketOrThrow(
    auth: AuthContext,
    meta: MutationAuditMeta,
    limitPerMinute: number,
    ctx: ExportAuditContext,
  ): Promise<void> {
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
        EXPLORATION_EXPORT_RATE_LIMIT_SCOPE,
        auth.userId,
        windowStart.toISOString(),
        expiresAt.toISOString(),
        limitPerMinute,
      ],
    );

    if (rows.length === 0) {
      await this.recordDeniedAudit(auth, meta, {
        ...ctx,
        reason: 'rate_limited',
      });
      throw new HttpException(
        {
          errorCode: 'RATE_LIMITED',
          messageKey: 'exploration.export.rateLimited',
          retryAfterSeconds,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }

  private throwForbidden(messageKey: string, ctx: ExportAuditContext): never {
    throw new ForbiddenException({
      errorCode: 'FORBIDDEN',
      messageKey,
      auditContext: {
        action: 'exploration.export',
        resourceKind: ctx.resourceKind,
        resourceId: ctx.resourceId,
        format: ctx.format,
        dataSourceId: ctx.dataSourceId,
        ...(ctx.dataSourceIds ? { dataSourceIds: ctx.dataSourceIds } : {}),
        taskId: ctx.taskId,
        resultId: ctx.resultId,
        presentationId: ctx.presentationId,
        rowCount: ctx.rowCount,
        byteSize: ctx.byteSize,
        truncated: ctx.truncated,
        formulaGuardAppliedCount: ctx.formulaGuardAppliedCount,
        outcome: 'denied',
        reason: ctx.reason ?? 'forbidden',
      },
    });
  }

  private async recordDeniedAudit(
    auth: AuthContext,
    meta: MutationAuditMeta,
    ctx: ExportAuditContext,
  ): Promise<void> {
    await this.audit.recordOperationBestEffort({
      actorUserId: auth.userId,
      actorUsername: auth.username,
      action: 'exploration.export',
      resourceKind: ctx.resourceKind,
      resourceId: ctx.resourceId,
      outcome: 'denied',
      httpMethod: meta.httpMethod,
      httpPath: meta.httpPath,
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
      detail: {
        format: ctx.format,
        dataSourceId: ctx.dataSourceId,
        ...(ctx.dataSourceIds ? { dataSourceIds: ctx.dataSourceIds } : {}),
        taskId: ctx.taskId,
        resultId: ctx.resultId,
        presentationId: ctx.presentationId,
        rowCount: ctx.rowCount,
        byteSize: ctx.byteSize,
        truncated: ctx.truncated,
        formulaGuardAppliedCount: ctx.formulaGuardAppliedCount,
        outcome: 'denied',
        reason: ctx.reason ?? 'denied',
      },
    });
  }

  private async recordAllowedAudit(
    auth: AuthContext,
    meta: MutationAuditMeta,
    ctx: ExportAuditContext,
  ): Promise<void> {
    await this.audit.recordOperationBestEffort({
      actorUserId: auth.userId,
      actorUsername: auth.username,
      action: 'exploration.export',
      resourceKind: ctx.resourceKind,
      resourceId: ctx.resourceId,
      outcome: 'allowed',
      httpMethod: meta.httpMethod,
      httpPath: meta.httpPath,
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
      detail: {
        format: ctx.format,
        dataSourceId: ctx.dataSourceId,
        ...(ctx.dataSourceIds ? { dataSourceIds: ctx.dataSourceIds } : {}),
        taskId: ctx.taskId,
        resultId: ctx.resultId,
        presentationId: ctx.presentationId,
        rowCount: ctx.rowCount,
        byteSize: ctx.byteSize,
        truncated: ctx.truncated,
        formulaGuardAppliedCount: ctx.formulaGuardAppliedCount,
        outcome: 'allowed',
      },
    });
  }
}

function buildMarkdownSections(
  presentation: PresentationExportRow | null,
  resultRows: readonly QueryResultExportRow[],
  resultsById: ReadonlyMap<string, QueryResultExportRow>,
): { sections: MarkdownReportSection[]; estimatedRowCount: number } {
  const sections: MarkdownReportSection[] = [];
  let estimatedRowCount = 0;

  if (presentation && Array.isArray(presentation.blocks) && presentation.blocks.length > 0) {
    for (const block of presentation.blocks) {
      if (block.type === 'kpi_cards') {
        const items = block.items.map((item) => {
          const res = resultsById.get(item.resultId);
          const colIdx = res?.columns.findIndex((c) => c.name === item.column) ?? -1;
          const rawVal = colIdx >= 0 ? res?.rows?.[0]?.[colIdx] : null;
          return {
            label: item.label,
            value: rawVal === null || rawVal === undefined ? '—' : String(rawVal),
            unit: item.unit,
            comparisonNote: item.comparisonNote,
          };
        });
        sections.push({ kind: 'kpi_cards', title: block.title, items });
      } else if (block.type === 'table') {
        const res = resultsById.get(block.resultId);
        if (!res) continue;
        const idxByName = new Map<string, number>();
        res.columns.forEach((col, i) => idxByName.set(col.name, i));
        const columns = block.columns.map((colDef) => {
          const idx = idxByName.get(colDef.column) ?? -1;
          return {
            name: colDef.column,
            label: colDef.label,
            logicalType: (idx >= 0 ? res.columns[idx]?.logicalType : undefined) ?? 'string',
          };
        });
        const srcRows = Array.isArray(res.rows) ? res.rows : [];
        const projectedRows = srcRows.map((r) =>
          block.columns.map((colDef) => {
            const idx = idxByName.get(colDef.column) ?? -1;
            return idx >= 0 ? (r[idx] ?? null) : null;
          }),
        );
        estimatedRowCount += projectedRows.length;
        sections.push({
          kind: 'table',
          title: block.title,
          columns,
          rows: projectedRows,
          truncated: Boolean(res.truncated),
        });
      } else if (block.type === 'chart') {
        sections.push({
          kind: 'chart',
          title: block.title,
          chartType: block.chartType,
          xColumn: block.xColumn,
          seriesLabels: block.series.map((s) => s.label ?? s.column),
          groupByColumn: block.groupByColumn,
          unit: block.unit,
        });
      }
    }
    return { sections, estimatedRowCount };
  }

  for (const res of resultRows) {
    const srcRows = Array.isArray(res.rows) ? res.rows : [];
    estimatedRowCount += srcRows.length;
    sections.push({
      kind: 'table',
      title: `${res.data_source_name} (${res.id.slice(0, 8)})`,
      columns: res.columns.map((col) => ({
        name: col.name,
        logicalType: col.logicalType,
      })),
      rows: srcRows,
      truncated: Boolean(res.truncated),
    });
  }

  return { sections, estimatedRowCount };
}
