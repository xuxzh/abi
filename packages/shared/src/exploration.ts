import { z } from 'zod';
import {
  ControlledQueryCellValueSchema,
  ControlledQueryColumnSchema,
  type ControlledQueryCellValue,
  type ControlledQueryColumn,
} from './controlled-query.js';
import { ApprovedScopeColumnRefSchema } from './data-source-schema.js';
import { DataSourceDialectSchema, DataSourceEgressPolicySchema } from './data-sources.js';
import {
  EgressDecisionSchema,
  type EgressDecision,
} from './egress-gate.js';

export const DATA_SOURCE_SCOPE_MODES = ['none', 'single', 'authorized_all'] as const;
export const DataSourceScopeModeSchema = z.enum(DATA_SOURCE_SCOPE_MODES);
export type DataSourceScopeMode = z.infer<typeof DataSourceScopeModeSchema>;

export const DataSourceScopeSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('none') }).strict(),
  z.object({ mode: z.literal('single'), dataSourceId: z.string().uuid() }).strict(),
  z.object({ mode: z.literal('authorized_all') }).strict(),
]);
export type DataSourceScope = z.infer<typeof DataSourceScopeSchema>;

export const EXPLORATION_RESULT_DEFAULT_MAX_ROWS = 500;
export const EXPLORATION_RESULT_MAX_ROWS = 2_000;
export const EXPLORATION_RESULT_MAX_BYTES = 2 * 1024 * 1024; // 2 MiB UTF-8 serialized JSON

export const EXPLORATION_RESULT_MIN_RETENTION_DAYS = 1;
export const EXPLORATION_RESULT_MAX_RETENTION_DAYS = 90;

export const ExplorationResultRetentionDaysSchema = z
  .number()
  .int()
  .min(EXPLORATION_RESULT_MIN_RETENTION_DAYS)
  .max(EXPLORATION_RESULT_MAX_RETENTION_DAYS);

export type ExplorationEgressDecision = EgressDecision;
export const ExplorationEgressDecisionSchema = EgressDecisionSchema;

export const EXPLORATION_TRUNCATION_REASONS = ['source_limit', 'row_limit', 'byte_limit'] as const;
export const ExplorationTruncationReasonSchema = z.enum(EXPLORATION_TRUNCATION_REASONS);
export type ExplorationTruncationReason = z.infer<typeof ExplorationTruncationReasonSchema>;

export const EXPLORATION_CLARIFICATION_STATUSES = [
  'open',
  'answered',
  'superseded',
  'dismissed',
] as const;
export const ExplorationClarificationStatusSchema = z.enum(EXPLORATION_CLARIFICATION_STATUSES);
export type ExplorationClarificationStatus = z.infer<typeof ExplorationClarificationStatusSchema>;

export const EXPLORATION_UNAVAILABLE_REASONS = [
  'expired',
  'permission_denied',
  'data_source_inactive',
  'data_source_deleted',
  'scope_drifted',
  'unapproved_column',
] as const;
export const ExplorationUnavailableReasonSchema = z.enum(EXPLORATION_UNAVAILABLE_REASONS);
export type ExplorationUnavailableReason = z.infer<typeof ExplorationUnavailableReasonSchema>;

/**
 * Whitelisted declarative chart types for S11 AnalysisPresentation (ADR 0005 Q8).
 * Raw ECharts options, custom JS formatters, and raw HTML are strictly forbidden.
 */
export const EXPLORATION_CHART_TYPES = ['line', 'bar', 'area', 'pie', 'scatter'] as const;
export const ExplorationChartTypeSchema = z.enum(EXPLORATION_CHART_TYPES);
export type ExplorationChartType = z.infer<typeof ExplorationChartTypeSchema>;

export const ANALYSIS_VALUE_FORMATS = [
  'auto',
  'number',
  'integer',
  'decimal',
  'currency',
  'percent',
  'date',
  'datetime',
  'text',
] as const;
export const AnalysisValueFormatSchema = z.enum(ANALYSIS_VALUE_FORMATS);
export type AnalysisValueFormat = z.infer<typeof AnalysisValueFormatSchema>;

export const AnalysisKpiCardItemSchema = z
  .object({
    id: z.string().trim().min(1).max(64),
    label: z.string().trim().min(1).max(128),
    resultId: z.string().uuid(),
    column: z.string().trim().min(1).max(128),
    format: AnalysisValueFormatSchema.optional(),
    unit: z.string().trim().min(1).max(32).optional(),
    comparisonNote: z.string().trim().max(256).optional(),
  })
  .strict();
export type AnalysisKpiCardItem = z.infer<typeof AnalysisKpiCardItemSchema>;

export const AnalysisKpiCardsBlockSchema = z
  .object({
    type: z.literal('kpi_cards'),
    id: z.string().trim().min(1).max(64),
    title: z.string().trim().min(1).max(128).optional(),
    items: z.array(AnalysisKpiCardItemSchema).min(1).max(12),
  })
  .strict();
export type AnalysisKpiCardsBlock = z.infer<typeof AnalysisKpiCardsBlockSchema>;

export const AnalysisTableColumnSchema = z
  .object({
    column: z.string().trim().min(1).max(128),
    label: z.string().trim().min(1).max(128).optional(),
    format: AnalysisValueFormatSchema.optional(),
    align: z.enum(['left', 'center', 'right']).optional(),
  })
  .strict();
export type AnalysisTableColumn = z.infer<typeof AnalysisTableColumnSchema>;

export const AnalysisTableBlockSchema = z
  .object({
    type: z.literal('table'),
    id: z.string().trim().min(1).max(64),
    title: z.string().trim().min(1).max(128).optional(),
    resultId: z.string().uuid(),
    columns: z.array(AnalysisTableColumnSchema).min(1).max(100),
    defaultSort: z
      .object({
        column: z.string().trim().min(1).max(128),
        direction: z.enum(['asc', 'desc']),
      })
      .strict()
      .optional(),
    pageSize: z.number().int().min(5).max(100).optional(),
  })
  .strict();
export type AnalysisTableBlock = z.infer<typeof AnalysisTableBlockSchema>;

export const AnalysisChartSeriesSchema = z
  .object({
    column: z.string().trim().min(1).max(128),
    label: z.string().trim().min(1).max(128).optional(),
    unit: z.string().trim().min(1).max(32).optional(),
  })
  .strict();
export type AnalysisChartSeries = z.infer<typeof AnalysisChartSeriesSchema>;

export const AnalysisChartBlockSchema = z
  .object({
    type: z.literal('chart'),
    id: z.string().trim().min(1).max(64),
    title: z.string().trim().min(1).max(128).optional(),
    resultId: z.string().uuid(),
    chartType: ExplorationChartTypeSchema,
    xColumn: z.string().trim().min(1).max(128),
    series: z.array(AnalysisChartSeriesSchema).min(1).max(12),
    groupByColumn: z.string().trim().min(1).max(128).optional(),
    valueLabel: z.string().trim().min(1).max(64).optional(),
    unit: z.string().trim().min(1).max(32).optional(),
  })
  .strict();
export type AnalysisChartBlock = z.infer<typeof AnalysisChartBlockSchema>;

export const AnalysisBlockSchema = z.discriminatedUnion('type', [
  AnalysisKpiCardsBlockSchema,
  AnalysisTableBlockSchema,
  AnalysisChartBlockSchema,
]);
export type AnalysisBlock = z.infer<typeof AnalysisBlockSchema>;

export const AnalysisDisclosuresSchema = z
  .object({
    dataSourceIds: z.array(z.string().uuid()).min(1).max(20),
    appliedMetricCodes: z.array(z.string().trim().min(1).max(64)).max(50).optional(),
    notes: z.string().trim().max(2000).optional(),
  })
  .strict();
export type AnalysisDisclosures = z.infer<typeof AnalysisDisclosuresSchema>;

export const CreateAnalysisPresentationInputSchema = z
  .object({
    title: z.string().trim().min(1).max(200),
    periodLabel: z.string().trim().min(1).max(128).nullable().optional(),
    caveats: z.array(z.string().trim().min(1).max(500)).max(20).default([]),
    disclosures: AnalysisDisclosuresSchema,
    blocks: z.array(AnalysisBlockSchema).min(1).max(20),
  })
  .strict();
export type CreateAnalysisPresentationInput = z.infer<
  typeof CreateAnalysisPresentationInputSchema
>;

/**
 * S11 declarative AnalysisPresentation contract (ADR 0005 Q8).
 * Every block must reference an executed server-side Exploration Result and explicit columns.
 */
export const AnalysisPresentationSchema = z
  .object({
    id: z.string().uuid(),
    conversationId: z.string().uuid(),
    taskId: z.string().uuid(),
    title: z.string().min(1).max(200),
    periodLabel: z.string().max(128).nullable(),
    caveats: z.array(z.string().max(500)),
    disclosures: AnalysisDisclosuresSchema,
    blocks: z.array(AnalysisBlockSchema),
    validatedResultIds: z.array(z.string().uuid()),
    createdAt: z.string(),
  })
  .strict();
export type AnalysisPresentation = z.infer<typeof AnalysisPresentationSchema>;

export const ExplorationClarificationOptionSchema = z
  .object({
    id: z.string().trim().min(1).max(64),
    label: z.string().trim().min(1).max(128),
    description: z.string().trim().max(500).optional(),
  })
  .strict();
export type ExplorationClarificationOption = z.infer<typeof ExplorationClarificationOptionSchema>;

export const ExplorationClarificationResponsePayloadSchema = z
  .object({
    selectedOptionIds: z.array(z.string().trim().min(1).max(64)).max(8).optional(),
    freeText: z.string().trim().max(1000).optional(),
  })
  .strict();
export type ExplorationClarificationResponsePayload = z.infer<
  typeof ExplorationClarificationResponsePayloadSchema
>;

export const ExplorationClarificationSchema = z
  .object({
    id: z.string().uuid(),
    conversationId: z.string().uuid(),
    taskId: z.string().uuid(),
    question: z.string().min(1).max(500),
    ambiguityTags: z.array(z.string().min(1).max(64)).max(8),
    options: z.array(ExplorationClarificationOptionSchema).max(8),
    allowFreeText: z.boolean(),
    contextSummary: z.string().max(500).nullable(),
    status: ExplorationClarificationStatusSchema,
    answeredByTaskId: z.string().uuid().nullable(),
    responsePayload: ExplorationClarificationResponsePayloadSchema.nullable(),
    answeredAt: z.string().nullable(),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .strict();
export type ExplorationClarification = z.infer<typeof ExplorationClarificationSchema>;

/**
 * Persisted conversation confirmed context — strictly definitions, metric codes, and user
 * preferences only. Raw business rows are forbidden via `.strict()`.
 */
export const ExplorationConfirmedContextSchema = z
  .object({
    appliedMetricCodes: z.array(z.string().trim().min(1).max(64)).max(50).optional(),
    preferredCurrency: z.string().trim().min(1).max(16).optional(),
    timeRangeNote: z.string().trim().max(256).optional(),
    notes: z.array(z.string().trim().min(1).max(500)).max(20).optional(),
    confirmedClarifications: z
      .array(
        z
          .object({
            clarificationId: z.string().uuid(),
            summary: z.string().trim().min(1).max(500),
            confirmedAt: z.string(),
          })
          .strict(),
      )
      .max(20)
      .optional(),
  })
  .strict();
export type ExplorationConfirmedContext = z.infer<typeof ExplorationConfirmedContextSchema>;

export const ExplorationQueryResultMetaSchema = z
  .object({
    id: z.string().uuid(),
    conversationId: z.string().uuid(),
    taskId: z.string().uuid(),
    dataSourceId: z.string().uuid().nullable(),
    dataSourceName: z.string(),
    dialect: DataSourceDialectSchema,
    sqlText: z.string(),
    sqlFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    paramNames: z.array(z.string()),
    referencedColumns: z.array(ApprovedScopeColumnRefSchema),
    columns: z.array(ControlledQueryColumnSchema),
    rowCount: z.number().int().min(0),
    rowsByteSize: z.number().int().min(0),
    truncated: z.boolean(),
    truncationReason: ExplorationTruncationReasonSchema.nullable(),
    durationMs: z.number().int().min(0),
    egressPolicyApplied: DataSourceEgressPolicySchema,
    egressDecision: ExplorationEgressDecisionSchema,
    rowsPurgedAt: z.string().nullable(),
    expiresAt: z.string(),
    createdAt: z.string(),
  })
  .strict();
export type ExplorationQueryResultMeta = z.infer<typeof ExplorationQueryResultMetaSchema>;

export const RedactedExplorationQueryResultMetaSchema = z
  .object({
    id: z.string().uuid(),
    conversationId: z.string().uuid(),
    taskId: z.string().uuid(),
    dataSourceId: z.string().uuid().nullable(),
    dataSourceName: z.string(),
    dialect: DataSourceDialectSchema,
    sqlText: z.null(),
    sqlFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    rowCount: z.number().int().min(0),
    truncated: z.boolean(),
    truncationReason: ExplorationTruncationReasonSchema.nullable(),
    durationMs: z.number().int().min(0),
    egressPolicyApplied: DataSourceEgressPolicySchema,
    egressDecision: ExplorationEgressDecisionSchema,
    rowsPurgedAt: z.string().nullable(),
    expiresAt: z.string(),
    createdAt: z.string(),
  })
  .strict();
export type RedactedExplorationQueryResultMeta = z.infer<
  typeof RedactedExplorationQueryResultMetaSchema
>;

export const ExplorationQueryResultReadResponseSchema = z.discriminatedUnion('availability', [
  z
    .object({
      availability: z.literal('available'),
      result: ExplorationQueryResultMetaSchema,
      rows: z.array(z.array(ControlledQueryCellValueSchema)),
    })
    .strict(),
  z
    .object({
      availability: z.literal('redacted'),
      reason: ExplorationUnavailableReasonSchema,
      messageKey: z.string().min(1),
      result: RedactedExplorationQueryResultMetaSchema,
    })
    .strict(),
]);
export type ExplorationQueryResultReadResponse = z.infer<
  typeof ExplorationQueryResultReadResponseSchema
>;

export const ConversationExplorationSummarySchema = z
  .object({
    conversationId: z.string().uuid(),
    activeDataSourceMode: DataSourceScopeModeSchema,
    activeDataSourceId: z.string().uuid().nullable(),
    confirmedContext: ExplorationConfirmedContextSchema,
    results: z.array(RedactedExplorationQueryResultMetaSchema),
    presentations: z.array(AnalysisPresentationSchema),
    clarifications: z.array(ExplorationClarificationSchema),
  })
  .strict();
export type ConversationExplorationSummary = z.infer<typeof ConversationExplorationSummarySchema>;

export const ConfirmedContextResponseSchema = z
  .object({
    conversationId: z.string().uuid(),
    confirmedContext: ExplorationConfirmedContextSchema,
  })
  .strict();
export type ConfirmedContextResponse = z.infer<typeof ConfirmedContextResponseSchema>;

export const ClearConfirmedContextResponseSchema = z
  .object({
    conversationId: z.string().uuid(),
    confirmedContext: ExplorationConfirmedContextSchema,
    cleared: z.literal(true),
  })
  .strict();
export type ClearConfirmedContextResponse = z.infer<typeof ClearConfirmedContextResponseSchema>;

export interface BoundedExplorationRows {
  readonly rows: ControlledQueryCellValue[][];
  readonly rowCount: number;
  readonly rowsByteSize: number;
  readonly truncated: boolean;
  readonly truncationReason: ExplorationTruncationReason | null;
}

const utf8Encoder = new TextEncoder();

function utf8ByteLength(text: string): number {
  return utf8Encoder.encode(text).byteLength;
}

/**
 * Enforces the hard storage caps for a single Exploration Result (ADR 0005 Q15):
 * at most 2,000 rows and at most 2 MiB UTF-8 serialized JSON bytes.
 * Never truncates mid-row.
 */
export function boundExplorationRows(
  inputRows: readonly (readonly ControlledQueryCellValue[])[],
  sourceTruncated: boolean,
  limits: {
    readonly maxRows?: number;
    readonly maxBytes?: number;
  } = {},
): BoundedExplorationRows {
  const maxRows = Math.max(
    0,
    Math.min(limits.maxRows ?? EXPLORATION_RESULT_MAX_ROWS, EXPLORATION_RESULT_MAX_ROWS),
  );
  const maxBytes = Math.max(
    2,
    Math.min(limits.maxBytes ?? EXPLORATION_RESULT_MAX_BYTES, EXPLORATION_RESULT_MAX_BYTES),
  );

  const kept: ControlledQueryCellValue[][] = [];
  // Outer brackets "[]" take 2 UTF-8 bytes.
  let currentBytes = 2;
  let truncationReason: ExplorationTruncationReason | null = sourceTruncated
    ? 'source_limit'
    : null;

  for (let i = 0; i < inputRows.length; i++) {
    if (kept.length >= maxRows) {
      truncationReason = 'row_limit';
      break;
    }

    const row = inputRows[i]!;
    const rowJson = JSON.stringify(row);
    const sepBytes = kept.length > 0 ? 1 : 0; // comma ","
    const nextBytes = currentBytes + sepBytes + utf8ByteLength(rowJson);

    if (nextBytes > maxBytes) {
      truncationReason = 'byte_limit';
      break;
    }

    kept.push([...row]);
    currentBytes = nextBytes;
  }

  return {
    rows: kept,
    rowCount: kept.length,
    rowsByteSize: currentBytes,
    truncated: truncationReason !== null,
    truncationReason,
  };
}

/**
 * Collects unique Exploration Result IDs referenced by S11 presentation blocks
 * (optionally merged with already-persisted `validatedResultIds`).
 */
export function collectPresentationResultIds(
  blocks: readonly AnalysisBlock[],
  extraResultIds?: readonly string[],
): string[] {
  const ids = new Set<string>(extraResultIds ?? []);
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

export type ValidateAnalysisBlocksResult =
  | { readonly ok: true; readonly validatedResultIds: string[] }
  | {
      readonly ok: false;
      readonly errorCode: 'UNKNOWN_RESULT_ID' | 'UNKNOWN_COLUMN';
      readonly message: string;
    };

/**
 * Verifies every block in an S11 AnalysisPresentation references an executed resultId
 * present in `resultsById` and explicit column names belonging to that result.
 */
export function validateAnalysisBlocks(
  blocks: readonly AnalysisBlock[],
  resultsById: ReadonlyMap<string, readonly ControlledQueryColumn[]>,
): ValidateAnalysisBlocksResult {
  const columnSets = new Map<string, Set<string>>();
  const referencedIds = new Set<string>();

  const requireColumn = (resultId: string, column: string): ValidateAnalysisBlocksResult | null => {
    const columns = resultsById.get(resultId);
    if (!columns) {
      return {
        ok: false,
        errorCode: 'UNKNOWN_RESULT_ID',
        message: `Referenced exploration result not found or not allowed: ${resultId}`,
      };
    }
    referencedIds.add(resultId);
    let colSet = columnSets.get(resultId);
    if (!colSet) {
      colSet = new Set(columns.map((c) => c.name));
      columnSets.set(resultId, colSet);
    }
    if (!colSet.has(column)) {
      return {
        ok: false,
        errorCode: 'UNKNOWN_COLUMN',
        message: `Column "${column}" does not exist in exploration result ${resultId}`,
      };
    }
    return null;
  };

  for (const block of blocks) {
    if (block.type === 'kpi_cards') {
      for (const item of block.items) {
        const err = requireColumn(item.resultId, item.column);
        if (err) return err;
      }
    } else if (block.type === 'table') {
      for (const col of block.columns) {
        const err = requireColumn(block.resultId, col.column);
        if (err) return err;
      }
      if (block.defaultSort) {
        const err = requireColumn(block.resultId, block.defaultSort.column);
        if (err) return err;
      }
    } else if (block.type === 'chart') {
      const xErr = requireColumn(block.resultId, block.xColumn);
      if (xErr) return xErr;
      for (const series of block.series) {
        const sErr = requireColumn(block.resultId, series.column);
        if (sErr) return sErr;
      }
      if (block.groupByColumn) {
        const gErr = requireColumn(block.resultId, block.groupByColumn);
        if (gErr) return gErr;
      }
    }
  }

  return {
    ok: true,
    validatedResultIds: Array.from(referencedIds),
  };
}
