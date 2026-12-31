import { z } from 'zod';
import { ControlledQueryCellValueSchema, ControlledQueryColumnSchema } from './controlled-query.js';
import {
  ColumnEgressModeSchema,
  ColumnMaskingRuleSchema,
  DataSourceEgressPolicySchema,
} from './data-sources.js';

export const EGRESS_DECISIONS = [
  'metadata_only',
  'aggregate_allowed',
  'detail_allowed',
  'downgraded_to_user_only',
  'blocked',
] as const;
export const EgressDecisionSchema = z.enum(EGRESS_DECISIONS);
export type EgressDecision = z.infer<typeof EgressDecisionSchema>;

export const EGRESS_DEFAULT_MAX_MODEL_ROWS = 50;
export const EGRESS_DEFAULT_MAX_MODEL_BYTES = 16_384;
export const EGRESS_DEFAULT_MAX_MODEL_CELL_CHARS = 256;

export const EXPLORATION_RESULT_DEFAULT_RETENTION_DAYS = 7;
export const EXPLORATION_EXPORT_DEFAULT_MAX_ROWS = 5_000;
export const EXPLORATION_EXPORT_DEFAULT_MAX_BYTES = 10 * 1024 * 1024;
export const EXPLORATION_EXPORT_DEFAULT_RATE_LIMIT_PER_MINUTE = 5;

export const BLOCKED_BY_EGRESS_PLACEHOLDER = '[BLOCKED_BY_EGRESS_POLICY]';
export const REDACTED_VALUE_PLACEHOLDER = '[REDACTED]';

export const EgressLimitsSchema = z
  .object({
    maxModelRows: z.number().int().min(1).max(500),
    maxModelBytes: z.number().int().min(1024).max(65_536),
    maxModelCellChars: z.number().int().min(16).max(4_096),
  })
  .strict();
export type EgressLimits = z.infer<typeof EgressLimitsSchema>;

export const DEFAULT_EGRESS_LIMITS: Readonly<EgressLimits> = {
  maxModelRows: EGRESS_DEFAULT_MAX_MODEL_ROWS,
  maxModelBytes: EGRESS_DEFAULT_MAX_MODEL_BYTES,
  maxModelCellChars: EGRESS_DEFAULT_MAX_MODEL_CELL_CHARS,
};

export const AppliedColumnEgressSnapshotSchema = z
  .object({
    effectiveMode: ColumnEgressModeSchema,
    maskingRule: ColumnMaskingRuleSchema.nullable(),
  })
  .strict();
export type AppliedColumnEgressSnapshot = z.infer<typeof AppliedColumnEgressSnapshotSchema>;

export const EgressModesAppliedMapSchema = z.record(z.string(), AppliedColumnEgressSnapshotSchema);
export type EgressModesAppliedMap = z.infer<typeof EgressModesAppliedMapSchema>;

export const EgressModelPayloadSchema = z
  .object({
    resultId: z.string().uuid(),
    dataSourceId: z.string().uuid(),
    columns: z.array(ControlledQueryColumnSchema),
    rows: z.array(z.array(ControlledQueryCellValueSchema)).optional(),
    rowCount: z.number().int().min(0),
    truncated: z.boolean(),
    durationMs: z.number().int().min(0),
    egressPolicy: DataSourceEgressPolicySchema,
    egressDecision: EgressDecisionSchema,
    modelViewTruncated: z.boolean(),
    maskedColumns: z.array(z.string().min(1)),
    blockedColumns: z.array(z.string().min(1)),
    hint: z.string().min(1).optional(),
  })
  .strict();
export type EgressModelPayload = z.infer<typeof EgressModelPayloadSchema>;
