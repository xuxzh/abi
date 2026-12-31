import type {
  AnalysisValueFormat,
  ControlledQueryCellValue,
  LogicalColumnType,
} from '@abi/shared';

const DECIMAL_STRING_RE = /^([+-]?)(\d+)(?:\.(\d+))?$/;
const NUMERIC_LOGICAL_TYPES = new Set<LogicalColumnType>([
  'integer',
  'bigint',
  'decimal',
  'float',
]);

function addThousandsSeparators(intPart: string): string {
  // Strip leading zeros while keeping a single zero for "0".
  const normalized = intPart.replace(/^0+(?=\d)/, '');
  return normalized.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

function shiftDecimalRightByTwo(raw: string): string | null {
  const match = DECIMAL_STRING_RE.exec(raw.trim());
  if (!match) return null;
  const sign = match[1] === '-' ? '-' : '';
  const intPart = match[2]!;
  const fracPart = match[3] ?? '';
  const paddedFrac = fracPart.padEnd(2, '0');
  const nextInt = intPart + paddedFrac.slice(0, 2);
  const nextFrac = paddedFrac.slice(2);
  const formattedInt = addThousandsSeparators(nextInt);
  return nextFrac.length > 0 ? `${sign}${formattedInt}.${nextFrac}%` : `${sign}${formattedInt}%`;
}

function formatDecimalStringVerbatim(raw: string, groupThousands: boolean): string | null {
  const match = DECIMAL_STRING_RE.exec(raw.trim());
  if (!match) return null;
  const sign = match[1] === '-' ? '-' : '';
  const intPart = match[2]!;
  const fracPart = match[3];
  const formattedInt = groupThousands
    ? addThousandsSeparators(intPart)
    : intPart.replace(/^0+(?=\d)/, '');
  return fracPart !== undefined ? `${sign}${formattedInt}.${fracPart}` : `${sign}${formattedInt}`;
}

/**
 * Formats an exploration cell value without losing decimal/BigInt precision.
 * Decimal strings are formatted purely via string manipulation — never cast to IEEE-754 float.
 */
export function formatExplorationCell(
  value: ControlledQueryCellValue,
  logicalType: LogicalColumnType,
  format: AnalysisValueFormat = 'auto',
): string {
  if (value === null) {
    return '';
  }
  if (typeof value === 'boolean') {
    return value ? 'true' : 'false';
  }

  const raw = typeof value === 'string' ? value : String(value);

  if (format === 'text') {
    return raw;
  }

  if (format === 'percent') {
    return shiftDecimalRightByTwo(raw) ?? raw;
  }

  if (format === 'decimal' || format === 'currency' || format === 'integer' || format === 'number') {
    return formatDecimalStringVerbatim(raw, true) ?? raw;
  }

  if (format === 'date' || format === 'datetime') {
    return raw;
  }

  // `auto`: preserve exact decimal strings verbatim for numeric columns without silent rounding.
  if (NUMERIC_LOGICAL_TYPES.has(logicalType)) {
    return formatDecimalStringVerbatim(raw, false) ?? raw;
  }

  return raw;
}

export interface ParsedChartNumber {
  readonly exactText: string;
  readonly numericValue: number;
}

/**
 * Parses a cell into both its exact decimal text (for tooltips/labels) and a finite number
 * strictly for ECharts axis positioning. Never invents zeros for missing or invalid values.
 */
export function parseDecimalForChart(value: ControlledQueryCellValue): ParsedChartNumber | null {
  if (value === null || typeof value === 'boolean') {
    return null;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    return { exactText: String(value), numericValue: value };
  }
  const trimmed = value.trim();
  if (!DECIMAL_STRING_RE.test(trimmed)) {
    return null;
  }
  const num = Number(trimmed);
  if (!Number.isFinite(num)) {
    return null;
  }
  return { exactText: trimmed, numericValue: num };
}

function parseExactBigIntDecimal(
  value: ControlledQueryCellValue,
): { readonly neg: boolean; readonly intPart: string; readonly fracPart: string } | null {
  if (value === null || typeof value === 'boolean') return null;
  const raw = (typeof value === 'number' ? String(value) : value).trim();
  const match = DECIMAL_STRING_RE.exec(raw);
  if (!match) return null;
  const intPart = match[2]!.replace(/^0+(?=\d)/, '');
  const fracPart = (match[3] ?? '').replace(/0+$/, '');
  const isZero = intPart === '0' && fracPart === '';
  return {
    neg: !isZero && match[1] === '-',
    intPart,
    fracPart,
  };
}

/**
 * Total order comparator for table sorting. Uses exact BigInt/digit comparison for
 * integer and decimal columns so values exceeding Number.MAX_SAFE_INTEGER sort accurately.
 */
export function compareCellValues(
  a: ControlledQueryCellValue,
  b: ControlledQueryCellValue,
  logicalType: LogicalColumnType,
): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;

  if (NUMERIC_LOGICAL_TYPES.has(logicalType)) {
    const da = parseExactBigIntDecimal(a);
    const db = parseExactBigIntDecimal(b);
    if (da && db) {
      if (da.neg !== db.neg) {
        return da.neg ? -1 : 1;
      }
      const signMul = da.neg ? -1 : 1;
      if (da.intPart.length !== db.intPart.length) {
        return (da.intPart.length < db.intPart.length ? -1 : 1) * signMul;
      }
      if (da.intPart !== db.intPart) {
        return (da.intPart < db.intPart ? -1 : 1) * signMul;
      }
      const maxFrac = Math.max(da.fracPart.length, db.fracPart.length);
      const fa = da.fracPart.padEnd(maxFrac, '0');
      const fb = db.fracPart.padEnd(maxFrac, '0');
      if (fa !== fb) {
        return (fa < fb ? -1 : 1) * signMul;
      }
      return 0;
    }
  }

  if (typeof a === 'boolean' && typeof b === 'boolean') {
    return a === b ? 0 : a ? 1 : -1;
  }

  return String(a).localeCompare(String(b));
}

export function isNumericLogicalType(logicalType: LogicalColumnType): boolean {
  return NUMERIC_LOGICAL_TYPES.has(logicalType);
}

/**
 * Formats an exact decimal text string with thousands separators when valid,
 * or returns the raw string unchanged.
 */
export function formatExactDecimalLabel(exactText: string, unit?: string): string {
  const formatted = formatDecimalStringVerbatim(exactText, true) ?? exactText;
  return unit ? `${formatted} ${unit}` : formatted;
}
