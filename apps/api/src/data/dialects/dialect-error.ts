import type {
  ControlledQueryCellValue,
  ControlledQueryErrorLocation,
  DataSourceDialect,
  DialectErrorCode,
} from '@abi/shared';
import { redactSensitiveText } from '../../core/security/redact.js';

export class DialectExecutionError extends Error {
  readonly code: DialectErrorCode;
  readonly dialect: DataSourceDialect;
  readonly operation: string;
  readonly sqlLocation?: ControlledQueryErrorLocation;
  readonly vendorCode?: string;

  constructor(
    code: DialectErrorCode,
    message: string,
    dialect: DataSourceDialect,
    operation: string,
    options?: {
      cause?: unknown;
      sqlLocation?: ControlledQueryErrorLocation;
      vendorCode?: string;
    },
  ) {
    super(redactSensitiveText(message), options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'DialectExecutionError';
    this.code = code;
    this.dialect = dialect;
    this.operation = operation;
    if (options?.sqlLocation) {
      this.sqlLocation = options.sqlLocation;
    }
    if (options?.vendorCode) {
      this.vendorCode = options.vendorCode;
    }
  }
}

export function redactDialectErrorMessage(cause: unknown): string {
  const raw = cause instanceof Error ? cause.message : String(cause);
  return redactSensitiveText(raw);
}

/**
 * Converts a 1-based UTF-16 character offset in SQL text into `{ position, line, column }`.
 */
export function computeSqlLineColumn(
  sql: string,
  positionOffset1Based: number,
): ControlledQueryErrorLocation | undefined {
  if (!Number.isInteger(positionOffset1Based) || positionOffset1Based < 1) {
    return undefined;
  }
  const bounded = Math.min(positionOffset1Based - 1, sql.length);
  let line = 1;
  let column = 1;
  for (let i = 0; i < bounded; i += 1) {
    if (sql[i] === '\n') {
      line += 1;
      column = 1;
    } else {
      column += 1;
    }
  }
  return { position: positionOffset1Based, line, column };
}

/**
 * Normalizes arbitrary driver cell values to the shared `ControlledQueryCellValue`
 * union (`string | number | boolean | null`) while preserving exact decimal strings.
 */
export function normalizeQueryCellValue(value: unknown): ControlledQueryCellValue {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value === 'string' || typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'bigint') {
    return value.toString();
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : String(value);
  }
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? String(value) : value.toISOString();
  }
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    return `\\x${Buffer.from(value).toString('hex')}`;
  }
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

export function extractVendorCode(cause: unknown): string | undefined {
  if (typeof cause !== 'object' || cause === null) {
    return undefined;
  }
  for (const field of ['code', 'errCode'] as const) {
    const raw = (cause as Record<string, unknown>)[field];
    if (typeof raw === 'string' || typeof raw === 'number') {
      const normalized = String(raw);
      if (/^[A-Za-z0-9_.-]{1,64}$/.test(normalized)) {
        return normalized;
      }
    }
  }
  return undefined;
}
