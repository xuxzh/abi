import { createHash, randomBytes } from 'node:crypto';
import {
  BLOCKED_BY_EGRESS_PLACEHOLDER,
  DEFAULT_EGRESS_LIMITS,
  REDACTED_VALUE_PLACEHOLDER,
  resolveEffectiveColumnEgress,
  type ApprovedScopeEntry,
  type ColumnEgressMode,
  type ColumnMaskingRule,
  type ControlledQueryCellValue,
  type ControlledQueryColumn,
  type DataSourceDialect,
  type DataSourceEgressPolicy,
  type EgressDecision,
  type EgressLimits,
  type EgressModelPayload,
} from '@abi/shared';
import { redactSensitiveText } from '../core/security/redact.js';
import {
  analyzeSqlForEgress,
  type AggregateBlockReason,
  type OutputColumnBinding,
} from './sql-aggregate-egress.js';

export const NON_AGGREGATE_DOWNGRADE_HINT =
  'Query returns detail rows, which cannot be sent to the model under controlled_aggregate policy. ' +
  'Results are saved for the user. Rewrite using GROUP BY or aggregate functions (COUNT/SUM/AVG) ' +
  'without block_egress columns if numeric analysis is needed.';

export const BLOCKED_AGGREGATE_HINT_PREFIX =
  'Query references block_egress column(s) in SELECT, GROUP BY, or MIN/MAX, which is forbidden under controlled_aggregate policy.';

export const UNANALYZABLE_SQL_HINT =
  'Query could not be statically verified for egress compliance; rows were withheld from the model.';

export interface EvaluateEgressGateInput {
  readonly resultId: string;
  readonly dataSourceId: string;
  readonly dialect: DataSourceDialect;
  readonly database: string;
  readonly dataSourcePolicy: DataSourceEgressPolicy;
  readonly sql: string;
  readonly activeEntries: readonly ApprovedScopeEntry[];
  readonly columns: readonly ControlledQueryColumn[];
  readonly rows: readonly (readonly ControlledQueryCellValue[])[];
  readonly truncated: boolean;
  readonly durationMs: number;
  readonly taskSalt: string;
  readonly limits?: EgressLimits;
}

export interface EgressGateEvaluation {
  readonly payload: EgressModelPayload;
  readonly egressPolicy: DataSourceEgressPolicy;
  readonly egressDecision: EgressDecision;
  readonly rowsTotal: number;
  readonly rowsSentToModel: number;
  readonly bytesSentToModel: number;
  readonly modelViewTruncated: boolean;
  readonly maskedColumns: readonly string[];
  readonly blockedColumns: readonly string[];
  readonly blockedAggregateReasons: readonly AggregateBlockReason[];
}

export interface EgressAuditContext {
  readonly dataSourceId: string;
  readonly taskId?: string | null;
  readonly modelId?: string | null;
  readonly providerId?: string | null;
  readonly sqlFingerprint: string;
}

export interface SanitizedModelError {
  readonly errorCode: string;
  readonly message: string;
}

const EMAIL_PATTERN = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

const SAFE_PG_ERROR_PATTERN =
  /^(?:column|relation|table|function|operator|type)\s+"[^"]{1,128}"\s+(?:does not exist|must appear in the GROUP BY clause|is ambiguous)/i;

export function generateTaskEgressSalt(): string {
  return randomBytes(16).toString('hex');
}

export function sanitizeTextForModel(input: string): string {
  return redactSensitiveText(input).replace(EMAIL_PATTERN, '[REDACTED_EMAIL]');
}

/**
 * Removes business cell values from native database error messages before
 * returning them to the model. When `metadataOnly` is true, returns only
 * a generic error description with zero raw database text.
 */
export function sanitizeDbErrorForModel(
  errorCode: string,
  rawMessage: string,
  options?: { readonly metadataOnly?: boolean },
): SanitizedModelError {
  if (options?.metadataOnly) {
    return {
      errorCode,
      message: `Query failed (${errorCode}). Detailed database error text is suppressed under metadata_only egress policy.`,
    };
  }

  let text = rawMessage
    // Drop PostgreSQL DETAIL / HINT lines completely (frequently contain Key (col)=(val))
    .replace(/\r?\n?\s*(?:DETAIL|HINT|CONTEXT)\s*:[\s\S]*$/i, '')
    // PG unique/FK detail residual
    .replace(/Key\s*\([^)]*\)\s*=\s*\([^)]*\)/gi, 'Key ([REDACTED])=([REDACTED])')
    // PG invalid input syntax / cast errors
    .replace(
      /(invalid input syntax for (?:type\s+)?[a-zA-Z0-9_ ]+\s*:)\s*"[^"]*"/gi,
      '$1 "[REDACTED_VALUE]"',
    )
    .replace(
      /(invalid input syntax for (?:type\s+)?[a-zA-Z0-9_ ]+\s*:)\s*'[^']*'/gi,
      "$1 '[REDACTED_VALUE]'",
    )
    // MySQL duplicate entry
    .replace(/Duplicate entry\s+'[^']*'/gi, "Duplicate entry '[REDACTED_VALUE]'")
    // MSSQL duplicate key value
    .replace(
      /The duplicate key value is\s*\([^)]*\)/gi,
      'The duplicate key value is ([REDACTED_VALUE])',
    )
    // Generic quoted value fragments after value/input/literal markers
    .replace(/\b(value|parameter|literal|input)\s+(=|:)?\s*'[^']*'/gi, "$1 $2 '[REDACTED_VALUE]'")
    .replace(/\b(value|parameter|literal|input)\s+(=|:)?\s*"[^"]*"/gi, '$1 $2 "[REDACTED_VALUE]"');

  text = sanitizeTextForModel(text).trim();

  if (text.length > 300) {
    text = `${text.slice(0, 297)}...`;
  }

  if (!text) {
    text = `Query failed (${errorCode}).`;
  } else if (!SAFE_PG_ERROR_PATTERN.test(text)) {
    // Also scrub standalone numeric literals that look like long phone/ID numbers (>= 7 digits)
    text = text.replace(/\b\d{7,}\b/g, '[REDACTED_NUM]');
  }

  return { errorCode, message: text };
}

export function maskCellValue(
  value: ControlledQueryCellValue,
  rule: ColumnMaskingRule,
  taskSalt: string,
): ControlledQueryCellValue {
  if (value === null) {
    return null;
  }
  if (rule === 'redact') {
    return REDACTED_VALUE_PLACEHOLDER;
  }
  const str = String(value);
  if (rule === 'hash') {
    const digest = createHash('sha256')
      .update(taskSalt, 'utf8')
      .update('\0', 'utf8')
      .update(str, 'utf8')
      .digest('hex')
      .slice(0, 8);
    return `anon_${digest}`;
  }
  // partial_mask (default): short strings -> '***'; otherwise keep minimal prefix/suffix
  if (str.length <= 4) {
    return '***';
  }
  if (str.length <= 8) {
    return `${str.slice(0, 1)}***${str.slice(-1)}`;
  }
  return `${str.slice(0, 2)}***${str.slice(-2)}`;
}

function truncateCellForModel(
  value: ControlledQueryCellValue,
  maxChars: number,
): { value: ControlledQueryCellValue; truncated: boolean } {
  if (typeof value !== 'string') {
    return { value, truncated: false };
  }
  const sanitized = sanitizeTextForModel(value);
  if (sanitized.length <= maxChars) {
    return { value: sanitized, truncated: false };
  }
  if (maxChars <= 1) {
    return { value: sanitized.slice(0, maxChars), truncated: true };
  }
  return {
    value: `${sanitized.slice(0, maxChars - 1)}…`,
    truncated: true,
  };
}

function buildFallbackColumnEgressMap(
  dataSourcePolicy: DataSourceEgressPolicy,
  activeEntries: readonly ApprovedScopeEntry[],
): Map<string, { effectiveMode: ColumnEgressMode; maskingRule: ColumnMaskingRule | null }> {
  const map = new Map<
    string,
    { effectiveMode: ColumnEgressMode; maskingRule: ColumnMaskingRule | null }
  >();
  for (const entry of activeEntries) {
    if (entry.driftStatus !== 'active') continue;
    const key = entry.column.toLowerCase();
    const resolved = resolveEffectiveColumnEgress(
      dataSourcePolicy,
      entry.egressMode,
      entry.maskingRule,
    );
    const prev = map.get(key);
    if (!prev) {
      map.set(key, resolved);
      continue;
    }
    if (resolved.effectiveMode === 'block_egress' || prev.effectiveMode === 'block_egress') {
      map.set(key, { effectiveMode: 'block_egress', maskingRule: null });
    } else if (resolved.effectiveMode === 'masked') {
      map.set(key, resolved);
    }
  }
  return map;
}

function resolveColumnBehavior(
  columnName: string,
  columnIndex: number,
  outputBindings: readonly OutputColumnBinding[],
  resultColumnCount: number,
  fallbackMap: ReadonlyMap<
    string,
    { effectiveMode: ColumnEgressMode; maskingRule: ColumnMaskingRule | null }
  >,
): { effectiveMode: ColumnEgressMode; maskingRule: ColumnMaskingRule | null } {
  if (outputBindings.length === resultColumnCount) {
    const binding = outputBindings[columnIndex]!;
    return {
      effectiveMode: binding.effectiveMode,
      maskingRule: binding.maskingRule,
    };
  }
  const lower = columnName.toLowerCase();
  const matched = outputBindings.find(
    (b) =>
      (b.outputName && b.outputName.toLowerCase() === lower) ||
      b.sourceColumns.some((sc) => sc.columnName.toLowerCase() === lower),
  );
  if (matched) {
    return {
      effectiveMode: matched.effectiveMode,
      maskingRule: matched.maskingRule,
    };
  }
  return fallbackMap.get(lower) ?? { effectiveMode: 'inherit', maskingRule: null };
}

function measureBytes(payload: EgressModelPayload): number {
  return Buffer.byteLength(JSON.stringify(payload), 'utf8');
}

function buildMetadataOnlyEvaluation(
  input: EvaluateEgressGateInput,
  decision: EgressDecision,
  blockedColumns: readonly string[],
  blockedAggregateReasons: readonly AggregateBlockReason[],
  hint?: string,
): EgressGateEvaluation {
  const payload: EgressModelPayload = {
    resultId: input.resultId,
    dataSourceId: input.dataSourceId,
    columns: input.columns.map((c) => ({ ...c })),
    rowCount: input.rows.length,
    truncated: input.truncated,
    durationMs: input.durationMs,
    egressPolicy: input.dataSourcePolicy,
    egressDecision: decision,
    modelViewTruncated: false,
    maskedColumns: [],
    blockedColumns: [...blockedColumns],
    ...(hint ? { hint } : {}),
  };
  return {
    payload,
    egressPolicy: input.dataSourcePolicy,
    egressDecision: decision,
    rowsTotal: input.rows.length,
    rowsSentToModel: 0,
    bytesSentToModel: measureBytes(payload),
    modelViewTruncated: false,
    maskedColumns: [],
    blockedColumns: [...blockedColumns],
    blockedAggregateReasons,
  };
}

/**
 * Pure server-side Egress Gate evaluation transforming bounded query results into
 * a policy-compliant model payload with zero leaks in metadata_only / downgraded / blocked paths.
 */
export function evaluateEgressGate(input: EvaluateEgressGateInput): EgressGateEvaluation {
  const limits: EgressLimits = input.limits ?? DEFAULT_EGRESS_LIMITS;

  // 1. metadata_only: zero cell values, zero aggregate numbers, always metadata envelope.
  if (input.dataSourcePolicy === 'metadata_only') {
    return buildMetadataOnlyEvaluation(
      input,
      'metadata_only',
      input.columns.map((c) => c.name),
      [],
    );
  }

  // 2. Analyze SQL against effective column egress modes.
  const analysis = analyzeSqlForEgress({
    dialect: input.dialect,
    database: input.database,
    sql: input.sql,
    dataSourcePolicy: input.dataSourcePolicy,
    activeEntries: input.activeEntries,
  });

  if (!analysis.ok) {
    return buildMetadataOnlyEvaluation(
      input,
      'blocked',
      input.columns.map((c) => c.name),
      [],
      UNANALYZABLE_SQL_HINT,
    );
  }

  // 3. controlled_aggregate static checks.
  if (input.dataSourcePolicy === 'controlled_aggregate') {
    if (analysis.blockedAggregateColumns.length > 0) {
      return buildMetadataOnlyEvaluation(
        input,
        'blocked',
        analysis.blockedAggregateColumns,
        analysis.blockedAggregateReasons,
        `${BLOCKED_AGGREGATE_HINT_PREFIX} Blocked columns: ${analysis.blockedAggregateColumns.join(', ')}.`,
      );
    }
    if (!analysis.isTopLevelAggregate) {
      return buildMetadataOnlyEvaluation(
        input,
        'downgraded_to_user_only',
        [],
        [],
        NON_AGGREGATE_DOWNGRADE_HINT,
      );
    }
  }

  // 4. Resolve per-column egress behavior (controlled_aggregate allowed or controlled_detail).
  const fallbackMap = buildFallbackColumnEgressMap(input.dataSourcePolicy, input.activeEntries);
  const maskedColumns: string[] = [];
  const blockedColumns: string[] = [];
  const keptColumns: ControlledQueryColumn[] = [];
  const keptPlans: Array<{
    sourceIndex: number;
    effectiveMode: ColumnEgressMode;
    maskingRule: ColumnMaskingRule | null;
  }> = [];

  for (let i = 0; i < input.columns.length; i++) {
    const col = input.columns[i]!;
    const resolved = resolveColumnBehavior(
      col.name,
      i,
      analysis.outputBindings,
      input.columns.length,
      fallbackMap,
    );
    if (resolved.effectiveMode === 'block_egress') {
      blockedColumns.push(col.name);
      continue;
    }
    if (resolved.effectiveMode === 'masked') {
      maskedColumns.push(col.name);
    }
    keptColumns.push({ ...col });
    keptPlans.push({
      sourceIndex: i,
      effectiveMode: resolved.effectiveMode,
      maskingRule: resolved.maskingRule,
    });
  }

  // 5. Transform, mask, sanitize, and truncate rows up to maxModelRows / maxModelCellChars.
  let modelViewTruncated = input.rows.length > limits.maxModelRows;
  const rowCap = Math.min(input.rows.length, limits.maxModelRows);
  const modelRows: ControlledQueryCellValue[][] = [];

  for (let r = 0; r < rowCap; r++) {
    const rawRow = input.rows[r]!;
    const nextRow: ControlledQueryCellValue[] = [];
    for (const plan of keptPlans) {
      const rawCell = rawRow[plan.sourceIndex] ?? null;
      const maskedCell =
        plan.effectiveMode === 'masked'
          ? maskCellValue(rawCell, plan.maskingRule ?? 'partial_mask', input.taskSalt)
          : rawCell;
      const trunc = truncateCellForModel(maskedCell, limits.maxModelCellChars);
      if (trunc.truncated) {
        modelViewTruncated = true;
      }
      nextRow.push(trunc.value);
    }
    modelRows.push(nextRow);
  }

  const decision: EgressDecision =
    input.dataSourcePolicy === 'controlled_aggregate' ? 'aggregate_allowed' : 'detail_allowed';

  const hint =
    blockedColumns.length > 0
      ? `Blocked column(s) omitted with policy marker ${BLOCKED_BY_EGRESS_PLACEHOLDER}: ${blockedColumns.join(', ')}.`
      : undefined;

  let payload: EgressModelPayload = {
    resultId: input.resultId,
    dataSourceId: input.dataSourceId,
    columns: keptColumns,
    rows: modelRows,
    rowCount: input.rows.length,
    truncated: input.truncated,
    durationMs: input.durationMs,
    egressPolicy: input.dataSourcePolicy,
    egressDecision: decision,
    modelViewTruncated,
    maskedColumns,
    blockedColumns,
    ...(hint ? { hint } : {}),
  };

  // 6. Enforce UTF-8 JSON byte limit by trimming trailing rows, then verbose metadata.
  let bytes = measureBytes(payload);
  if (bytes > limits.maxModelBytes) {
    modelViewTruncated = true;
    while (modelRows.length > 0) {
      modelRows.pop();
      payload = {
        ...payload,
        rows: modelRows,
        modelViewTruncated: true,
      };
      bytes = measureBytes(payload);
      if (bytes <= limits.maxModelBytes) {
        break;
      }
    }

    if (bytes > limits.maxModelBytes && payload.hint !== undefined) {
      const { hint: _droppedHint, ...withoutHint } = payload;
      payload = withoutHint;
      bytes = measureBytes(payload);
    }

    if (bytes > limits.maxModelBytes && payload.blockedColumns.length > 0) {
      const trimmedBlocked = [...payload.blockedColumns];
      const totalBlocked = trimmedBlocked.length;
      while (trimmedBlocked.length > 0 && bytes > limits.maxModelBytes) {
        trimmedBlocked.pop();
        const suffix = `...(${totalBlocked - trimmedBlocked.length} more)`;
        payload = {
          ...payload,
          blockedColumns:
            trimmedBlocked.length > 0 ? [...trimmedBlocked, suffix] : [`(${totalBlocked} blocked)`],
        };
        bytes = measureBytes(payload);
      }
      if (bytes > limits.maxModelBytes) {
        payload = { ...payload, blockedColumns: [] };
        bytes = measureBytes(payload);
      }
    }

    if (bytes > limits.maxModelBytes && payload.maskedColumns.length > 0) {
      const trimmedMasked = [...payload.maskedColumns];
      const totalMasked = trimmedMasked.length;
      while (trimmedMasked.length > 0 && bytes > limits.maxModelBytes) {
        trimmedMasked.pop();
        const suffix = `...(${totalMasked - trimmedMasked.length} more)`;
        payload = {
          ...payload,
          maskedColumns:
            trimmedMasked.length > 0 ? [...trimmedMasked, suffix] : [`(${totalMasked} masked)`],
        };
        bytes = measureBytes(payload);
      }
      if (bytes > limits.maxModelBytes) {
        payload = { ...payload, maskedColumns: [] };
        bytes = measureBytes(payload);
      }
    }
  }

  return {
    payload,
    egressPolicy: input.dataSourcePolicy,
    egressDecision: decision,
    rowsTotal: input.rows.length,
    rowsSentToModel: modelRows.length,
    bytesSentToModel: bytes,
    modelViewTruncated,
    maskedColumns,
    blockedColumns,
    blockedAggregateReasons: [],
  };
}

/**
 * Builds the zero-business-value audit detail object for `agent.data_egress`.
 * Never includes cell values, parameter values, or raw SQL strings.
 */
export function buildEgressAuditDetail(
  evaluation: EgressGateEvaluation,
  ctx: EgressAuditContext,
): Record<string, unknown> {
  return {
    dataSourceId: ctx.dataSourceId,
    taskId: ctx.taskId ?? null,
    modelId: ctx.modelId ?? null,
    providerId: ctx.providerId ?? null,
    resultId: evaluation.payload.resultId,
    egressPolicy: evaluation.egressPolicy,
    egressDecision: evaluation.egressDecision,
    rowsTotal: evaluation.rowsTotal,
    rowsSentToModel: evaluation.rowsSentToModel,
    bytesSentToModel: evaluation.bytesSentToModel,
    modelViewTruncated: evaluation.modelViewTruncated,
    maskedColumns: [...evaluation.maskedColumns],
    blockedColumns: [...evaluation.blockedColumns],
    ...(evaluation.blockedAggregateReasons.length > 0
      ? { blockedAggregateReasons: [...evaluation.blockedAggregateReasons] }
      : {}),
    sqlFingerprint: ctx.sqlFingerprint,
  };
}
