import {
  QueryParamsSchema,
  type DataSourceDialect,
  type QueryParamValue,
  type QueryParams,
} from '@abi/shared';
import { DialectExecutionError } from './dialect-error.js';
import { scanSqlNoise } from './sql-lexer.js';

export interface NamedParamOccurrence {
  readonly name: string;
  readonly start: number;
  readonly end: number;
}

export interface CompiledNamedQuery {
  readonly sql: string;
  readonly values: QueryParamValue[];
  readonly paramNames: string[];
}

const PARAM_TOKEN_PATTERN = /:([a-zA-Z_][a-zA-Z0-9_]*)/y;

function buildIgnoredMask(sql: string, dialect: DataSourceDialect): Uint8Array {
  const { spans } = scanSqlNoise(dialect, sql);
  const ignored = new Uint8Array(sql.length);
  for (const span of spans) {
    ignored.fill(1, span.start, span.end);
  }
  return ignored;
}

function scanNamedParamOccurrences(
  dialect: DataSourceDialect,
  sql: string,
): NamedParamOccurrence[] {
  const ignored = buildIgnoredMask(sql, dialect);
  const occurrences: NamedParamOccurrence[] = [];

  for (let index = 0; index < sql.length; index += 1) {
    if (ignored[index] === 1 || sql[index] !== ':') {
      continue;
    }
    const prev = index > 0 ? sql[index - 1] : '';
    const next = index + 1 < sql.length ? sql[index + 1] : '';
    // Skip PostgreSQL ::type casts and := assignment operators.
    if (prev === ':' || next === ':' || next === '=') {
      continue;
    }

    PARAM_TOKEN_PATTERN.lastIndex = index;
    const match = PARAM_TOKEN_PATTERN.exec(sql);
    if (!match) {
      continue;
    }
    occurrences.push({
      name: match[1]!,
      start: index,
      end: index + match[0].length,
    });
    index += match[0].length - 1;
  }

  return occurrences;
}

/**
 * Extracts unique named parameter identifiers (`:paramName`) in appearance order,
 * ignoring comments, string literals, quoted identifiers, PG `::type` casts, and `:=`.
 */
export function extractNamedParams(dialect: DataSourceDialect, sql: string): string[] {
  const seen = new Set<string>();
  const names: string[] = [];
  for (const occurrence of scanNamedParamOccurrences(dialect, sql)) {
    if (!seen.has(occurrence.name)) {
      seen.add(occurrence.name);
      names.push(occurrence.name);
    }
  }
  return names;
}

/**
 * Validates and compiles `:paramName` placeholders into dialect-native bindings:
 * - PostgreSQL: positional `$1, $2, ...` reusing the same index for repeated names
 * - MySQL: `?` placeholders duplicating values in appearance order
 * - SQL Server: named `@p1, @p2, ...` reusing the same index for repeated names (no array params)
 * - DM8: sequential positional `:1, :2, ...` in appearance order (no array params)
 */
export function compileNamedParams(
  dialect: DataSourceDialect,
  sql: string,
  params?: QueryParams,
): CompiledNamedQuery {
  let validatedParams: Record<string, QueryParamValue> = {};
  if (params !== undefined) {
    const parsed = QueryParamsSchema.safeParse(params);
    if (!parsed.success) {
      throw new DialectExecutionError(
        'QUERY_FAILED',
        `Invalid query parameters: ${parsed.error.issues[0]?.message ?? 'validation failed'}`,
        dialect,
        'compileParams',
      );
    }
    validatedParams = parsed.data;
  }

  const occurrences = scanNamedParamOccurrences(dialect, sql);
  if (occurrences.length === 0) {
    return { sql, values: [], paramNames: [] };
  }

  for (const occurrence of occurrences) {
    if (!Object.prototype.hasOwnProperty.call(validatedParams, occurrence.name)) {
      throw new DialectExecutionError(
        'QUERY_FAILED',
        `Missing required query parameter: :${occurrence.name}`,
        dialect,
        'compileParams',
      );
    }
  }

  const paramNames: string[] = [];
  const seenNames = new Set<string>();
  const indexedByName = new Map<string, number>();
  const values: QueryParamValue[] = [];
  const chunks: string[] = [];
  let cursor = 0;

  for (const occurrence of occurrences) {
    chunks.push(sql.slice(cursor, occurrence.start));
    const value = validatedParams[occurrence.name]!;

    if ((dialect === 'mssql' || dialect === 'dmdb') && Array.isArray(value)) {
      throw new DialectExecutionError(
        'CAPABILITY_NOT_SUPPORTED',
        `Array query parameters are not supported for dialect ${dialect}: :${occurrence.name}`,
        dialect,
        'compileParams',
      );
    }

    if (!seenNames.has(occurrence.name)) {
      seenNames.add(occurrence.name);
      paramNames.push(occurrence.name);
    }

    if (dialect === 'postgresql') {
      let pgIndex = indexedByName.get(occurrence.name);
      if (pgIndex === undefined) {
        pgIndex = values.length + 1;
        indexedByName.set(occurrence.name, pgIndex);
        values.push(value);
      }
      chunks.push(`$${pgIndex}`);
    } else if (dialect === 'mssql') {
      let mssqlIndex = indexedByName.get(occurrence.name);
      if (mssqlIndex === undefined) {
        mssqlIndex = values.length + 1;
        indexedByName.set(occurrence.name, mssqlIndex);
        values.push(value);
      }
      chunks.push(`@p${mssqlIndex}`);
    } else if (dialect === 'dmdb') {
      // DM8 dmdb 1.0.52452 returns null when re-binding the same positional slot,
      // so assign strictly sequential :1, :2, ... in appearance order.
      values.push(value);
      chunks.push(`:${values.length}`);
    } else {
      values.push(value);
      chunks.push('?');
    }

    cursor = occurrence.end;
  }
  chunks.push(sql.slice(cursor));

  return {
    sql: chunks.join(''),
    values,
    paramNames,
  };
}
