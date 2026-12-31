import {
  DEFAULT_SYSTEM_SETTINGS,
  SystemSettingValueSchemas,
  resolveEffectiveColumnEgress,
  type ApprovedScopeColumnRef,
  type ApprovedScopeEntry,
  type ControlledQueryCellValue,
  type ControlledQueryColumn,
  type DataSourceDialect,
  type DataSourceEgressPolicy,
  type EgressLimits,
  type EgressModesAppliedMap,
} from '@abi/shared';
import { Inject, Injectable } from '@nestjs/common';
import { PlatformDatabaseService } from '../core/database/platform-database.service.js';
import type { MutationAuditMeta } from '../core/http/mutation-meta.js';
import { AuditWriteService } from '../system/audit/audit-write.service.js';
import { DataSourceSchemaService, scopeRefKey } from './data-source-schema.service.js';
import {
  buildEgressAuditDetail,
  evaluateEgressGate,
  sanitizeDbErrorForModel,
  type EgressGateEvaluation,
  type SanitizedModelError,
} from './egress-gate.js';

const EGRESS_LIMIT_SETTING_KEYS = [
  'exploration.maxModelRows',
  'exploration.maxModelBytes',
  'exploration.maxModelCellChars',
] as const;

export interface GateAndAuditInput {
  readonly resultId: string;
  readonly dataSourceId: string;
  readonly dialect?: DataSourceDialect;
  readonly database?: string;
  readonly dataSourcePolicy?: DataSourceEgressPolicy;
  readonly activeEntries?: readonly ApprovedScopeEntry[];
  readonly sql: string;
  readonly sqlFingerprint: string;
  readonly referencedColumns?: readonly ApprovedScopeColumnRef[];
  readonly columns: readonly ControlledQueryColumn[];
  readonly rows: readonly (readonly ControlledQueryCellValue[])[];
  readonly truncated: boolean;
  readonly durationMs: number;
  readonly taskSalt: string;
  readonly actorUserId: string;
  readonly actorUsername: string;
  readonly taskId?: string | null;
  readonly modelId?: string | null;
  readonly providerId?: string | null;
  readonly auditMeta?: Partial<MutationAuditMeta>;
}

export interface AuditBlockedErrorInput {
  readonly dataSourceId: string;
  readonly dataSourcePolicy: DataSourceEgressPolicy;
  readonly errorCode: string;
  readonly rawMessage: string;
  readonly sqlFingerprint: string;
  readonly actorUserId: string;
  readonly actorUsername: string;
  readonly taskId?: string | null;
  readonly modelId?: string | null;
  readonly providerId?: string | null;
  readonly auditMeta?: Partial<MutationAuditMeta>;
}

export interface GateAndAuditResult extends EgressGateEvaluation {
  readonly egressModesApplied: EgressModesAppliedMap;
}

@Injectable()
export class EgressGateService {
  constructor(
    @Inject(PlatformDatabaseService) private readonly db: PlatformDatabaseService,
    @Inject(DataSourceSchemaService) private readonly schemaService: DataSourceSchemaService,
    @Inject(AuditWriteService) private readonly audit: AuditWriteService,
  ) {}

  /**
   * Loads live model payload egress limits from `abi_system_setting`,
   * validating each against server-side bounds and falling back to defaults.
   */
  async loadLimits(): Promise<EgressLimits> {
    const rows = await this.db.query<{ key: string; value: unknown }>(
      `SELECT key, value
       FROM abi_system_setting
       WHERE key = ANY($1::text[])`,
      [EGRESS_LIMIT_SETTING_KEYS],
    );
    const map = new Map<string, unknown>();
    for (const row of rows) {
      map.set(row.key, row.value);
    }

    const pick = <K extends (typeof EGRESS_LIMIT_SETTING_KEYS)[number]>(key: K): number => {
      const parsed = SystemSettingValueSchemas[key].safeParse(map.get(key));
      return parsed.success ? parsed.data : DEFAULT_SYSTEM_SETTINGS[key];
    };

    return {
      maxModelRows: pick('exploration.maxModelRows'),
      maxModelBytes: pick('exploration.maxModelBytes'),
      maxModelCellChars: pick('exploration.maxModelCellChars'),
    };
  }

  /**
   * Evaluates the Egress Gate against the live data source policy and approved column
   * egress rules, and records a zero-business-value `agent.data_egress` Operation Audit row.
   */
  async gateAndAudit(input: GateAndAuditInput): Promise<GateAndAuditResult> {
    let dialect = input.dialect;
    let database = input.database;
    let dataSourcePolicy = input.dataSourcePolicy;
    let activeEntries = input.activeEntries;

    if (!dialect || !database || !dataSourcePolicy || !activeEntries) {
      const catalog = await this.schemaService.loadApprovedActiveCatalog(input.dataSourceId);
      dialect = catalog.dialect;
      database = catalog.database;
      dataSourcePolicy = catalog.egressPolicy;
      activeEntries = catalog.activeEntries;
    }

    const limits = await this.loadLimits();
    const evaluation = evaluateEgressGate({
      resultId: input.resultId,
      dataSourceId: input.dataSourceId,
      dialect,
      database,
      dataSourcePolicy,
      sql: input.sql,
      activeEntries,
      columns: input.columns,
      rows: input.rows,
      truncated: input.truncated,
      durationMs: input.durationMs,
      taskSalt: input.taskSalt,
      limits,
    });

    const refKeyFilter =
      input.referencedColumns && input.referencedColumns.length > 0
        ? new Set(input.referencedColumns.map((ref) => scopeRefKey(ref)))
        : null;
    const egressModesApplied: EgressModesAppliedMap = {};
    for (const entry of activeEntries) {
      if (entry.driftStatus !== 'active') continue;
      const key = scopeRefKey(entry);
      if (refKeyFilter && !refKeyFilter.has(key)) continue;
      egressModesApplied[key] = resolveEffectiveColumnEgress(
        dataSourcePolicy,
        entry.egressMode,
        entry.maskingRule,
      );
    }

    const outcome = evaluation.egressDecision === 'blocked' ? 'denied' : 'allowed';
    const detail = buildEgressAuditDetail(evaluation, {
      dataSourceId: input.dataSourceId,
      taskId: input.taskId ?? null,
      modelId: input.modelId ?? null,
      providerId: input.providerId ?? null,
      sqlFingerprint: input.sqlFingerprint,
    });

    await this.audit.recordOperation({
      actorUserId: input.actorUserId,
      actorUsername: input.actorUsername,
      action: 'agent.data_egress',
      resourceKind: 'data_source',
      resourceId: input.dataSourceId,
      outcome,
      httpMethod: input.auditMeta?.httpMethod ?? null,
      httpPath: input.auditMeta?.httpPath ?? null,
      ipAddress: input.auditMeta?.ipAddress ?? null,
      userAgent: input.auditMeta?.userAgent ?? null,
      detail,
    });

    return {
      ...evaluation,
      egressModesApplied,
    };
  }

  /**
   * Sanitizes a database execution error before returning it to the model and writes
   * a zero-cell-value `agent.data_egress` audit record.
   */
  async sanitizeErrorAndAudit(input: AuditBlockedErrorInput): Promise<SanitizedModelError> {
    const sanitized = sanitizeDbErrorForModel(input.errorCode, input.rawMessage, {
      metadataOnly: input.dataSourcePolicy === 'metadata_only',
    });

    await this.audit.recordOperation({
      actorUserId: input.actorUserId,
      actorUsername: input.actorUsername,
      action: 'agent.data_egress',
      resourceKind: 'data_source',
      resourceId: input.dataSourceId,
      outcome: 'failed',
      httpMethod: input.auditMeta?.httpMethod ?? null,
      httpPath: input.auditMeta?.httpPath ?? null,
      ipAddress: input.auditMeta?.ipAddress ?? null,
      userAgent: input.auditMeta?.userAgent ?? null,
      detail: {
        dataSourceId: input.dataSourceId,
        taskId: input.taskId ?? null,
        modelId: input.modelId ?? null,
        providerId: input.providerId ?? null,
        resultId: null,
        egressPolicy: input.dataSourcePolicy,
        egressDecision: 'blocked',
        rowsTotal: 0,
        rowsSentToModel: 0,
        bytesSentToModel: Buffer.byteLength(JSON.stringify(sanitized), 'utf8'),
        modelViewTruncated: false,
        maskedColumns: [],
        blockedColumns: [],
        errorCode: sanitized.errorCode,
        sqlFingerprint: input.sqlFingerprint,
      },
    });

    return sanitized;
  }
}
