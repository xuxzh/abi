import type { DataSourceDialect } from '@abi/shared';

export type SqlNoiseKind =
  | 'line_comment'
  | 'block_comment'
  | 'single_quoted'
  | 'dollar_quoted'
  | 'quoted_identifier';

export interface SqlNoiseSpan {
  readonly start: number;
  readonly end: number;
  readonly kind: SqlNoiseKind;
}

export interface SqlNoiseOptions {
  readonly preserveQuotedIdentifiers?: boolean;
}

export interface SqlNoiseScanResult {
  readonly cleaned: string;
  readonly spans: readonly SqlNoiseSpan[];
  readonly unclosed: SqlNoiseKind | null;
  readonly hasExecutableComment: boolean;
}

interface DialectLexerProfile {
  readonly nestedBlockComments: boolean;
  readonly dollarQuotes: boolean;
  readonly hashLineComment: boolean;
  readonly doubleDashRequiresWhitespace: boolean;
  readonly backslashEscapes: boolean;
  readonly escapeStringPrefix: boolean;
  readonly backtickIdentifiers: boolean;
  readonly bracketIdentifiers: boolean;
  readonly mysqlExecutableComments: boolean;
}

const DIALECT_PROFILES: Readonly<Record<DataSourceDialect, DialectLexerProfile>> = {
  postgresql: {
    nestedBlockComments: true,
    dollarQuotes: true,
    hashLineComment: false,
    doubleDashRequiresWhitespace: false,
    backslashEscapes: false,
    escapeStringPrefix: true,
    backtickIdentifiers: false,
    bracketIdentifiers: false,
    mysqlExecutableComments: false,
  },
  mysql: {
    nestedBlockComments: false,
    dollarQuotes: false,
    hashLineComment: true,
    doubleDashRequiresWhitespace: true,
    backslashEscapes: true,
    escapeStringPrefix: false,
    backtickIdentifiers: true,
    bracketIdentifiers: false,
    mysqlExecutableComments: true,
  },
  mssql: {
    nestedBlockComments: true,
    dollarQuotes: false,
    hashLineComment: false,
    doubleDashRequiresWhitespace: false,
    backslashEscapes: false,
    escapeStringPrefix: false,
    backtickIdentifiers: false,
    bracketIdentifiers: true,
    mysqlExecutableComments: false,
  },
  dmdb: {
    nestedBlockComments: false,
    dollarQuotes: false,
    hashLineComment: false,
    doubleDashRequiresWhitespace: false,
    backslashEscapes: false,
    escapeStringPrefix: false,
    backtickIdentifiers: false,
    bracketIdentifiers: false,
    mysqlExecutableComments: false,
  },
};

const DOLLAR_TAG_PATTERN = /\$([A-Za-z_][A-Za-z0-9_]*)?\$/y;

function isWordChar(ch: string): boolean {
  return /[A-Za-z0-9_$]/.test(ch);
}

function isMysqlLineCommentStart(sql: string, index: number): boolean {
  const after = sql[index + 2];
  if (after === undefined) {
    return true;
  }
  const code = after.charCodeAt(0);
  // MySQL requires whitespace or a control character immediately after `--`.
  return code <= 0x20 || code === 0x7f;
}

function isPgEscapeStringStart(sql: string, index: number): boolean {
  const ch = sql[index];
  if (ch !== 'e' && ch !== 'E') {
    return false;
  }
  if (sql[index + 1] !== "'") {
    return false;
  }
  const prev = index > 0 ? (sql[index - 1] ?? '') : '';
  return prev === '' || !isWordChar(prev);
}

function maskSpans(
  sql: string,
  spans: readonly SqlNoiseSpan[],
  options: SqlNoiseOptions,
): string {
  const preserveQuotedIdentifiers = options.preserveQuotedIdentifiers === true;
  const active = spans.filter(
    (span) => !(preserveQuotedIdentifiers && span.kind === 'quoted_identifier'),
  );
  if (active.length === 0) {
    return sql;
  }
  const chars = sql.split('');
  for (const span of active) {
    for (let i = span.start; i < span.end; i += 1) {
      if (chars[i] !== '\n' && chars[i] !== '\r') {
        chars[i] = ' ';
      }
    }
  }
  return chars.join('');
}

export function scanSqlNoise(
  dialect: DataSourceDialect,
  sql: string,
  options: SqlNoiseOptions = {},
): SqlNoiseScanResult {
  const profile = DIALECT_PROFILES[dialect];
  const spans: SqlNoiseSpan[] = [];
  let unclosed: SqlNoiseKind | null = null;
  let hasExecutableComment = false;

  let index = 0;
  const len = sql.length;

  while (index < len) {
    const ch = sql[index]!;
    const next = sql[index + 1];

    // Line comment: --
    if (
      ch === '-' &&
      next === '-' &&
      (!profile.doubleDashRequiresWhitespace || isMysqlLineCommentStart(sql, index))
    ) {
      const start = index;
      index += 2;
      while (index < len && sql[index] !== '\n') {
        index += 1;
      }
      spans.push({ start, end: index, kind: 'line_comment' });
      continue;
    }

    // MySQL # line comment
    if (profile.hashLineComment && ch === '#') {
      const start = index;
      index += 1;
      while (index < len && sql[index] !== '\n') {
        index += 1;
      }
      spans.push({ start, end: index, kind: 'line_comment' });
      continue;
    }

    // Block comment: /* ... */
    if (ch === '/' && next === '*') {
      const start = index;
      if (
        profile.mysqlExecutableComments &&
        (sql[index + 2] === '!' || (sql[index + 2] === 'M' && sql[index + 3] === '!'))
      ) {
        hasExecutableComment = true;
      }
      index += 2;
      let depth = 1;
      while (index < len && depth > 0) {
        if (profile.nestedBlockComments && sql[index] === '/' && sql[index + 1] === '*') {
          depth += 1;
          index += 2;
          continue;
        }
        if (sql[index] === '*' && sql[index + 1] === '/') {
          depth -= 1;
          index += 2;
          continue;
        }
        index += 1;
      }
      if (depth > 0) {
        unclosed = 'block_comment';
      }
      spans.push({ start, end: index, kind: 'block_comment' });
      continue;
    }

    // Single-quoted string literal (including PG E'...' escape strings)
    const isPgEscape = profile.escapeStringPrefix && isPgEscapeStringStart(sql, index);
    if (ch === "'" || isPgEscape) {
      const start = index;
      const allowBackslash = profile.backslashEscapes || isPgEscape;
      index += isPgEscape ? 2 : 1;
      let closed = false;
      while (index < len) {
        const cur = sql[index]!;
        if (allowBackslash && cur === '\\' && index + 1 < len) {
          index += 2;
          continue;
        }
        if (cur === "'") {
          if (sql[index + 1] === "'") {
            index += 2;
            continue;
          }
          index += 1;
          closed = true;
          break;
        }
        index += 1;
      }
      if (!closed) {
        unclosed = 'single_quoted';
      }
      spans.push({ start, end: index, kind: 'single_quoted' });
      continue;
    }

    // PostgreSQL dollar-quoted string literal: $$...$$ or $tag$...$tag$
    if (profile.dollarQuotes && ch === '$') {
      DOLLAR_TAG_PATTERN.lastIndex = index;
      const match = DOLLAR_TAG_PATTERN.exec(sql);
      if (match) {
        const tag = match[0];
        const start = index;
        const closeIndex = sql.indexOf(tag, index + tag.length);
        if (closeIndex === -1) {
          unclosed = 'dollar_quoted';
          index = len;
        } else {
          index = closeIndex + tag.length;
        }
        spans.push({ start, end: index, kind: 'dollar_quoted' });
        continue;
      }
    }

    // Double-quoted identifier
    if (ch === '"') {
      const start = index;
      index += 1;
      let closed = false;
      while (index < len) {
        if (sql[index] === '"') {
          if (sql[index + 1] === '"') {
            index += 2;
            continue;
          }
          index += 1;
          closed = true;
          break;
        }
        index += 1;
      }
      if (!closed) {
        unclosed = 'quoted_identifier';
      }
      spans.push({ start, end: index, kind: 'quoted_identifier' });
      continue;
    }

    // MySQL backtick identifier
    if (profile.backtickIdentifiers && ch === '`') {
      const start = index;
      index += 1;
      let closed = false;
      while (index < len) {
        if (sql[index] === '`') {
          if (sql[index + 1] === '`') {
            index += 2;
            continue;
          }
          index += 1;
          closed = true;
          break;
        }
        index += 1;
      }
      if (!closed) {
        unclosed = 'quoted_identifier';
      }
      spans.push({ start, end: index, kind: 'quoted_identifier' });
      continue;
    }

    // MSSQL bracket identifier
    if (profile.bracketIdentifiers && ch === '[') {
      const start = index;
      index += 1;
      let closed = false;
      while (index < len) {
        if (sql[index] === ']') {
          if (sql[index + 1] === ']') {
            index += 2;
            continue;
          }
          index += 1;
          closed = true;
          break;
        }
        index += 1;
      }
      if (!closed) {
        unclosed = 'quoted_identifier';
      }
      spans.push({ start, end: index, kind: 'quoted_identifier' });
      continue;
    }

    index += 1;
  }

  return {
    cleaned: maskSpans(sql, spans, options),
    spans,
    unclosed,
    hasExecutableComment,
  };
}

export function stripSqlNoise(
  dialect: DataSourceDialect,
  sql: string,
  options: SqlNoiseOptions = {},
): string {
  return scanSqlNoise(dialect, sql, options).cleaned;
}
