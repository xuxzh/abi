import type { ApprovedScopeColumnRef, ApprovedScopeEntry, DataSourceDialect } from '@abi/shared';
import { scanSqlNoise } from './dialects/sql-lexer.js';

export type SqlScopeGateErrorCode =
  | 'WILDCARD_FORBIDDEN'
  | 'SCOPE_VIOLATION'
  | 'AMBIGUOUS_COLUMN'
  | 'DRIFTED_COLUMN'
  | 'UNANALYZABLE_SQL';

export type SqlScopeGateResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly code: SqlScopeGateErrorCode;
      readonly messageKey: string;
      readonly message: string;
    };

export type SqlScopeGateWithRefsResult =
  | { readonly ok: true; readonly referencedColumns: ApprovedScopeColumnRef[] }
  | {
      readonly ok: false;
      readonly code: SqlScopeGateErrorCode;
      readonly messageKey: string;
      readonly message: string;
    };

export interface ValidateSqlApprovedScopeInput {
  readonly dialect: DataSourceDialect;
  readonly database: string;
  readonly sql: string;
  readonly activeEntries: readonly ApprovedScopeEntry[];
  readonly driftedEntries?: readonly ApprovedScopeEntry[];
  /**
   * Optional raw snapshot column names keyed by lowercased `database.schema.table`.
   * When supplied, unqualified column refs are also rejected as ambiguous if they
   * exist as an unapproved column on another table in the same FROM/JOIN scope.
   */
  readonly allKnownColumnsByTable?: ReadonlyMap<string, ReadonlySet<string>>;
}

type TokenKind = 'word' | 'ident' | 'number' | 'punct' | 'param' | 'string' | 'cast' | 'star';

export interface SqlToken {
  readonly kind: TokenKind;
  readonly value: string;
  readonly upper: string;
  readonly pos: number;
}
type Token = SqlToken;

class ScopeGateAbort extends Error {
  constructor(
    readonly code: SqlScopeGateErrorCode,
    readonly messageKey: string,
    message: string,
  ) {
    super(message);
    this.name = 'ScopeGateAbort';
  }
}

function fail(code: SqlScopeGateErrorCode, message: string): never {
  const messageKey =
    code === 'WILDCARD_FORBIDDEN'
      ? 'controlledQuery.wildcardForbidden'
      : code === 'AMBIGUOUS_COLUMN'
        ? 'controlledQuery.ambiguousColumn'
        : code === 'DRIFTED_COLUMN'
          ? 'controlledQuery.driftedColumn'
          : code === 'UNANALYZABLE_SQL'
            ? 'controlledQuery.unanalyzableSql'
            : 'controlledQuery.scopeViolation';
  throw new ScopeGateAbort(code, messageKey, message);
}

export function unquoteIdentifier(raw: string): string {
  if (raw.length >= 2) {
    if (raw.startsWith('"') && raw.endsWith('"')) {
      return raw.slice(1, -1).replace(/""/g, '"');
    }
    if (raw.startsWith('`') && raw.endsWith('`')) {
      return raw.slice(1, -1).replace(/``/g, '`');
    }
    if (raw.startsWith('[') && raw.endsWith(']')) {
      return raw.slice(1, -1).replace(/\]\]/g, ']');
    }
  }
  return raw;
}

export function tokenizeSql(dialect: DataSourceDialect, sql: string): Token[] {
  const scan = scanSqlNoise(dialect, sql, { preserveQuotedIdentifiers: true });
  if (scan.unclosed !== null) {
    fail('UNANALYZABLE_SQL', `SQL contains an unclosed ${scan.unclosed.replace('_', ' ')}`);
  }
  if (scan.hasExecutableComment) {
    fail('UNANALYZABLE_SQL', 'Executable conditional comments are not allowed');
  }

  // Build sorted lookup of string-literal spans to emit synthetic literal tokens
  // so expressions like `CASE WHEN x = 'a' THEN 1` keep proper syntax structure.
  const stringStarts = new Map<number, number>();
  for (const span of scan.spans) {
    if (span.kind === 'single_quoted' || span.kind === 'dollar_quoted') {
      stringStarts.set(span.start, span.end);
    }
  }

  const text = scan.cleaned;
  const tokens: Token[] = [];
  let i = 0;
  const len = text.length;

  while (i < len) {
    const strEnd = stringStarts.get(i);
    if (strEnd !== undefined) {
      tokens.push({ kind: 'string', value: "''", upper: "''", pos: i });
      i = strEnd;
      continue;
    }

    const ch = text[i]!;
    if (ch <= ' ') {
      i += 1;
      continue;
    }

    // Quoted identifier
    if (ch === '"' || ch === '`' || (dialect === 'mssql' && ch === '[')) {
      const close = ch === '[' ? ']' : ch;
      const start = i;
      i += 1;
      while (i < len) {
        if (text[i] === close) {
          if (text[i + 1] === close) {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      const value = unquoteIdentifier(text.slice(start, i));
      tokens.push({ kind: 'ident', value, upper: value.toUpperCase(), pos: start });
      continue;
    }

    // PG cast operator `::`
    if (ch === ':' && text[i + 1] === ':') {
      tokens.push({ kind: 'cast', value: '::', upper: '::', pos: i });
      i += 2;
      continue;
    }

    // Named parameter `:paramName`
    if (ch === ':' && i + 1 < len && /[A-Za-z_]/.test(text[i + 1]!)) {
      const start = i;
      i += 2;
      while (i < len && /[A-Za-z0-9_]/.test(text[i]!)) {
        i += 1;
      }
      const value = text.slice(start, i);
      tokens.push({ kind: 'param', value, upper: value.toUpperCase(), pos: start });
      continue;
    }

    // Number literal
    if (/[0-9]/.test(ch)) {
      const start = i;
      i += 1;
      while (i < len && /[0-9_]/.test(text[i]!)) i += 1;
      if (text[i] === '.' && i + 1 < len && /[0-9]/.test(text[i + 1]!)) {
        i += 1;
        while (i < len && /[0-9_]/.test(text[i]!)) i += 1;
      }
      if ((text[i] === 'e' || text[i] === 'E') && i + 1 < len) {
        let j = i + 1;
        if (text[j] === '+' || text[j] === '-') j += 1;
        if (j < len && /[0-9]/.test(text[j]!)) {
          i = j + 1;
          while (i < len && /[0-9]/.test(text[i]!)) i += 1;
        }
      }
      const value = text.slice(start, i);
      tokens.push({ kind: 'number', value, upper: value, pos: start });
      continue;
    }

    // Unquoted keyword or identifier
    if (/[A-Za-z_]/.test(ch)) {
      const start = i;
      i += 1;
      while (i < len && /[A-Za-z0-9_$#]/.test(text[i]!)) i += 1;
      const value = text.slice(start, i);
      tokens.push({ kind: 'word', value, upper: value.toUpperCase(), pos: start });
      continue;
    }

    if (ch === '*') {
      tokens.push({ kind: 'star', value: '*', upper: '*', pos: i });
      i += 1;
      continue;
    }

    // Two-character operators
    const two = text.slice(i, i + 2);
    if (two === '<>' || two === '!=' || two === '<=' || two === '>=' || two === '||' || two === '=>') {
      tokens.push({ kind: 'punct', value: two, upper: two, pos: i });
      i += 2;
      continue;
    }

    tokens.push({ kind: 'punct', value: ch, upper: ch, pos: i });
    i += 1;
  }

  // Strip a single trailing semicolon if present.
  if (tokens.length > 0 && tokens[tokens.length - 1]!.value === ';') {
    tokens.pop();
  }
  if (tokens.some((tok) => tok.value === ';')) {
    fail('UNANALYZABLE_SQL', 'Multiple SQL statements are not allowed');
  }

  return tokens;
}

interface ApprovedTableInfo {
  readonly key: string;
  readonly database: string;
  readonly schema: string;
  readonly table: string;
  readonly activeColumns: Set<string>;
  readonly activeColumnNames: Map<string, string>;
  readonly driftedColumns: Set<string>;
  readonly allKnownColumns: Set<string>;
}

interface ScopeIndex {
  readonly targetDatabaseLower: string;
  readonly tablesByKey: Map<string, ApprovedTableInfo>;
  readonly tablesBySchemaTable: Map<string, ApprovedTableInfo[]>;
  readonly tablesByBareName: Map<string, ApprovedTableInfo[]>;
  readonly driftedTablesByKey: Map<string, string>;
  readonly driftedTablesBySchemaTable: Map<string, string[]>;
  readonly driftedTablesByBareName: Map<string, string[]>;
}

function buildScopeIndex(input: ValidateSqlApprovedScopeInput): ScopeIndex {
  const tablesByKey = new Map<string, ApprovedTableInfo>();
  const tablesBySchemaTable = new Map<string, ApprovedTableInfo[]>();
  const tablesByBareName = new Map<string, ApprovedTableInfo[]>();
  const driftedTablesByKey = new Map<string, string>();
  const driftedTablesBySchemaTable = new Map<string, string[]>();
  const driftedTablesByBareName = new Map<string, string[]>();

  const ensureTable = (database: string, schema: string, table: string): ApprovedTableInfo => {
    const key = `${database.toLowerCase()}.${schema.toLowerCase()}.${table.toLowerCase()}`;
    let info = tablesByKey.get(key);
    if (!info) {
      const known = input.allKnownColumnsByTable?.get(key);
      info = {
        key,
        database,
        schema,
        table,
        activeColumns: new Set<string>(),
        activeColumnNames: new Map<string, string>(),
        driftedColumns: new Set<string>(),
        allKnownColumns: known ? new Set([...known].map((c) => c.toLowerCase())) : new Set<string>(),
      };
      tablesByKey.set(key, info);

      const stKey = `${schema.toLowerCase()}.${table.toLowerCase()}`;
      const stList = tablesBySchemaTable.get(stKey) ?? [];
      stList.push(info);
      tablesBySchemaTable.set(stKey, stList);

      const bareKey = table.toLowerCase();
      const bareList = tablesByBareName.get(bareKey) ?? [];
      bareList.push(info);
      tablesByBareName.set(bareKey, bareList);
    }
    return info;
  };

  for (const entry of input.activeEntries) {
    if (entry.driftStatus !== 'active') continue;
    const info = ensureTable(entry.database, entry.schema, entry.table);
    const colLower = entry.column.toLowerCase();
    info.activeColumns.add(colLower);
    info.activeColumnNames.set(colLower, entry.column);
    info.allKnownColumns.add(colLower);
  }

  for (const entry of input.driftedEntries ?? []) {
    if (entry.driftStatus === 'missing_table') {
      const key = `${entry.database.toLowerCase()}.${entry.schema.toLowerCase()}.${entry.table.toLowerCase()}`;
      const label = `${entry.schema}.${entry.table}`;
      driftedTablesByKey.set(key, label);
      const stKey = `${entry.schema.toLowerCase()}.${entry.table.toLowerCase()}`;
      const stList = driftedTablesBySchemaTable.get(stKey) ?? [];
      if (!stList.includes(label)) stList.push(label);
      driftedTablesBySchemaTable.set(stKey, stList);
      const bareKey = entry.table.toLowerCase();
      const bareList = driftedTablesByBareName.get(bareKey) ?? [];
      if (!bareList.includes(label)) bareList.push(label);
      driftedTablesByBareName.set(bareKey, bareList);
    } else if (entry.driftStatus === 'missing_column') {
      const info = ensureTable(entry.database, entry.schema, entry.table);
      info.driftedColumns.add(entry.column.toLowerCase());
    }
  }

  return {
    targetDatabaseLower: input.database.toLowerCase(),
    tablesByKey,
    tablesBySchemaTable,
    tablesByBareName,
    driftedTablesByKey,
    driftedTablesBySchemaTable,
    driftedTablesByBareName,
  };
}

interface SourceBinding {
  readonly aliasLower: string;
  readonly displayName: string;
  readonly kind: 'table' | 'cte' | 'derived';
  readonly database?: string;
  readonly schema?: string;
  readonly table?: string;
  readonly schemaLower?: string;
  readonly databaseLower?: string;
  readonly tableLower?: string;
  readonly activeColumns: ReadonlySet<string>;
  readonly activeColumnNames?: ReadonlyMap<string, string>;
  readonly driftedColumns: ReadonlySet<string>;
  readonly allKnownColumns: ReadonlySet<string>;
  readonly hasDynamicColumns?: boolean;
}

interface CteDefinition {
  readonly nameLower: string;
  readonly displayName: string;
  readonly columns: ReadonlySet<string>;
  readonly hasKnownColumns: boolean;
}

interface QueryFrame {
  readonly sources: SourceBinding[];
  readonly parent: QueryFrame | null;
  readonly outputAliases: Set<string>;
  readonly allowOutputAliases: boolean;
}

const CLAUSE_STOP_KEYWORDS = new Set([
  'FROM',
  'WHERE',
  'JOIN',
  'INNER',
  'LEFT',
  'RIGHT',
  'FULL',
  'CROSS',
  'NATURAL',
  'OUTER',
  'APPLY',
  'ON',
  'USING',
  'GROUP',
  'HAVING',
  'WINDOW',
  'QUALIFY',
  'ORDER',
  'LIMIT',
  'OFFSET',
  'FETCH',
  'UNION',
  'INTERSECT',
  'EXCEPT',
  'FOR',
  'OPTION',
]);

const EXPRESSION_KEYWORDS = new Set([
  'AND',
  'OR',
  'NOT',
  'IN',
  'IS',
  'NULL',
  'TRUE',
  'FALSE',
  'LIKE',
  'ILIKE',
  'SIMILAR',
  'TO',
  'ESCAPE',
  'BETWEEN',
  'EXISTS',
  'CASE',
  'WHEN',
  'THEN',
  'ELSE',
  'END',
  'AS',
  'ASC',
  'DESC',
  'NULLS',
  'FIRST',
  'LAST',
  'DISTINCT',
  'ALL',
  'ANY',
  'SOME',
  'OVER',
  'PARTITION',
  'BY',
  'ROWS',
  'RANGE',
  'GROUPS',
  'UNBOUNDED',
  'PRECEDING',
  'FOLLOWING',
  'CURRENT',
  'ROW',
  'EXCLUDE',
  'TIES',
  'NO',
  'OTHERS',
  'FILTER',
  'WHERE',
  'ORDER',
  'GROUP',
  'WITH',
  'WITHOUT',
  'WITHIN',
  'ONLY',
  'COLLATE',
  'AT',
  'TIME',
  'ZONE',
  'TRUE',
  'FALSE',
  'UNKNOWN',
  'ARRAY',
  'INTERVAL',
  'TIMESTAMP',
  'TIMESTAMPTZ',
  'DATE',
  'TIME',
  'TIMETZ',
  'NUMERIC',
  'DECIMAL',
  'DOUBLE',
  'PRECISION',
  'CHARACTER',
  'VARYING',
  'CURRENT_DATE',
  'CURRENT_TIME',
  'CURRENT_TIMESTAMP',
  'LOCALTIME',
  'LOCALTIMESTAMP',
  'NOW',
  'SESSION_USER',
  'CURRENT_USER',
  'USER',
  'CURRENT_SCHEMA',
  'CURRENT_DATABASE',
  'ISNULL',
  'NOTNULL',
  'DIV',
  'MOD',
  'REGEXP',
  'RLIKE',
  'BINARY',
  'XOR',
  'SOUNDS',
  'SYSDATE',
  'SYSTIMESTAMP',
]);

const TABLE_ALIAS_FORBIDDEN_KEYWORDS = new Set([
  ...CLAUSE_STOP_KEYWORDS,
  'AS',
  'INTO',
  'SET',
  'VALUES',
  'SELECT',
  'WITH',
  'AND',
  'OR',
  'THEN',
  'ELSE',
  'END',
]);

class ScopeParser {
  private pos = 0;
  private readonly referencedColumns = new Map<string, ApprovedScopeColumnRef>();

  constructor(
    private readonly tokens: readonly Token[],
    private readonly index: ScopeIndex,
  ) {}

  getReferencedColumns(): ApprovedScopeColumnRef[] {
    return Array.from(this.referencedColumns.values()).sort(
      (a, b) =>
        a.database.localeCompare(b.database) ||
        a.schema.localeCompare(b.schema) ||
        a.table.localeCompare(b.table) ||
        a.column.localeCompare(b.column),
    );
  }

  private recordColumnRef(source: SourceBinding, colLower: string): void {
    if (
      source.kind !== 'table' ||
      !source.database ||
      !source.schema ||
      !source.table
    ) {
      return;
    }
    const colName = source.activeColumnNames?.get(colLower) ?? colLower;
    const key = `${source.database}\0${source.schema}\0${source.table}\0${colName}`;
    if (!this.referencedColumns.has(key)) {
      this.referencedColumns.set(key, {
        database: source.database,
        schema: source.schema,
        table: source.table,
        column: colName,
      });
    }
  }

  private peek(offset = 0): Token | undefined {
    return this.tokens[this.pos + offset];
  }

  private next(): Token | undefined {
    const tok = this.tokens[this.pos];
    if (tok) this.pos += 1;
    return tok;
  }

  private isWord(tok: Token | undefined, upper: string): boolean {
    return tok !== undefined && tok.kind === 'word' && tok.upper === upper;
  }

  private isPunct(tok: Token | undefined, value: string): boolean {
    return tok !== undefined && tok.kind === 'punct' && tok.value === value;
  }

  private matchWord(upper: string): boolean {
    if (this.isWord(this.peek(), upper)) {
      this.pos += 1;
      return true;
    }
    return false;
  }

  private matchPunct(value: string): boolean {
    if (this.isPunct(this.peek(), value)) {
      this.pos += 1;
      return true;
    }
    return false;
  }

  private expectPunct(value: string): void {
    const tok = this.next();
    if (!this.isPunct(tok, value)) {
      fail('UNANALYZABLE_SQL', `Expected "${value}" in SQL query`);
    }
  }

  private isIdentLike(tok: Token | undefined): boolean {
    return tok !== undefined && (tok.kind === 'word' || tok.kind === 'ident');
  }

  private consumeIdentName(): string {
    const tok = this.next();
    if (!this.isIdentLike(tok)) {
      fail('UNANALYZABLE_SQL', 'Expected identifier in SQL query');
    }
    return tok!.value;
  }

  parseRoot(): void {
    if (this.tokens.length === 0) {
      fail('UNANALYZABLE_SQL', 'SQL query is empty');
    }
    this.parseQueryExpression(new Map(), null);
    if (this.pos < this.tokens.length) {
      fail('UNANALYZABLE_SQL', `Unexpected token "${this.tokens[this.pos]!.value}"`);
    }
  }

  private parseQueryExpression(
    outerCtes: ReadonlyMap<string, CteDefinition>,
    parentFrame: QueryFrame | null,
  ): string[] {
    const ctes = new Map(outerCtes);
    if (this.isWord(this.peek(), 'WITH')) {
      this.parseWithClause(ctes, parentFrame);
    }

    const firstColumns = this.parseSelectOrParen(ctes, parentFrame);

    while (
      this.isWord(this.peek(), 'UNION') ||
      this.isWord(this.peek(), 'INTERSECT') ||
      this.isWord(this.peek(), 'EXCEPT')
    ) {
      this.next();
      if (this.isWord(this.peek(), 'ALL') || this.isWord(this.peek(), 'DISTINCT')) {
        this.next();
      }
      this.parseSelectOrParen(ctes, parentFrame);
    }

    // Trailing ORDER BY / LIMIT / OFFSET / FETCH for parenthesized/set-op queries.
    if (this.isWord(this.peek(), 'ORDER')) {
      const syntheticFrame: QueryFrame = {
        sources: [],
        parent: parentFrame,
        outputAliases: new Set(firstColumns.map((c) => c.toLowerCase())),
        allowOutputAliases: true,
      };
      this.parseOrderByClause(ctes, syntheticFrame);
    }
    this.parseTrailingLimitOffset(ctes, parentFrame);

    return firstColumns;
  }

  private parseSelectOrParen(
    ctes: ReadonlyMap<string, CteDefinition>,
    parentFrame: QueryFrame | null,
  ): string[] {
    if (this.matchPunct('(')) {
      const cols = this.parseQueryExpression(ctes, parentFrame);
      this.expectPunct(')');
      return cols;
    }
    if (this.isWord(this.peek(), 'SELECT')) {
      return this.parseSelectStatement(ctes, parentFrame);
    }
    fail('UNANALYZABLE_SQL', 'Expected SELECT statement');
  }

  private parseWithClause(
    ctes: Map<string, CteDefinition>,
    parentFrame: QueryFrame | null,
  ): void {
    this.next(); // WITH
    const isRecursive = this.matchWord('RECURSIVE');

    while (true) {
      const name = this.consumeIdentName();
      const nameLower = name.toLowerCase();

      let explicitCols: string[] | null = null;
      if (this.matchPunct('(')) {
        explicitCols = [];
        while (true) {
          explicitCols.push(this.consumeIdentName());
          if (!this.matchPunct(',')) break;
        }
        this.expectPunct(')');
      }

      if (!this.matchWord('AS')) {
        fail('UNANALYZABLE_SQL', `Expected AS in CTE definition "${name}"`);
      }

      // Skip optional PG MATERIALIZED / NOT MATERIALIZED hint
      if (this.isWord(this.peek(), 'NOT') && this.isWord(this.peek(1), 'MATERIALIZED')) {
        this.pos += 2;
      } else if (this.isWord(this.peek(), 'MATERIALIZED')) {
        this.pos += 1;
      }

      if (!this.matchPunct('(')) {
        fail('UNANALYZABLE_SQL', `Expected "(" for CTE "${name}"`);
      }

      if (isRecursive && explicitCols) {
        ctes.set(nameLower, {
          nameLower,
          displayName: name,
          columns: new Set(explicitCols.map((c) => c.toLowerCase())),
          hasKnownColumns: true,
        });
      }

      const inferredCols = this.parseQueryExpression(ctes, parentFrame);
      this.expectPunct(')');

      const exposedCols = explicitCols ?? inferredCols;
      ctes.set(nameLower, {
        nameLower,
        displayName: name,
        columns: new Set(exposedCols.map((c) => c.toLowerCase())),
        hasKnownColumns: true,
      });

      if (!this.matchPunct(',')) {
        break;
      }
    }
  }

  private parseSelectStatement(
    ctes: ReadonlyMap<string, CteDefinition>,
    parentFrame: QueryFrame | null,
  ): string[] {
    this.next(); // SELECT

    // Optional DISTINCT [ON (...)] / ALL
    const distinctOnRange: Token[][] = [];
    if (this.matchWord('DISTINCT')) {
      if (this.matchWord('ON')) {
        this.expectPunct('(');
        distinctOnRange.push(this.captureUntilParenClose());
      }
    } else {
      this.matchWord('ALL');
    }

    // Optional MSSQL TOP (n) / TOP n [PERCENT]
    if (this.matchWord('TOP')) {
      if (this.matchPunct('(')) {
        this.captureUntilParenClose();
      } else if (this.peek()?.kind === 'number') {
        this.next();
      }
      this.matchWord('PERCENT');
    }

    const selectItems = this.captureSelectList();
    if (selectItems.length === 0) {
      fail('UNANALYZABLE_SQL', 'SELECT list cannot be empty');
    }

    const sources: SourceBinding[] = [];
    let usingCols: { name: string; pos: number }[] = [];
    const onExprs: Token[][] = [];

    if (this.matchWord('FROM')) {
      const fromParsed = this.parseFromClause(ctes, parentFrame);
      sources.push(...fromParsed.sources);
      usingCols = fromParsed.usingCols;
      onExprs.push(...fromParsed.onExprs);
    }

    const outputAliases = new Set<string>();
    const exposedNames: string[] = [];
    const baseFrame: QueryFrame = {
      sources,
      parent: parentFrame,
      outputAliases,
      allowOutputAliases: false,
    };

    // Validate SELECT list now that FROM sources are known.
    for (const item of selectItems) {
      this.validateSelectItem(item, ctes, baseFrame, outputAliases, exposedNames);
    }

    // Validate DISTINCT ON expressions.
    for (const exprTokens of distinctOnRange) {
      this.validateExpressionTokens(exprTokens, ctes, baseFrame);
    }

    // Validate JOIN ON & USING clauses.
    for (const exprTokens of onExprs) {
      this.validateExpressionTokens(exprTokens, ctes, baseFrame);
    }
    for (const using of usingCols) {
      this.validateUsingColumn(using.name, sources);
    }

    // WHERE
    if (this.matchWord('WHERE')) {
      const whereTokens = this.captureClauseTokens();
      this.validateExpressionTokens(whereTokens, ctes, baseFrame);
    }

    // GROUP BY (allow output aliases)
    const aliasFrame: QueryFrame = {
      sources,
      parent: parentFrame,
      outputAliases,
      allowOutputAliases: true,
    };
    if (this.matchWord('GROUP')) {
      if (!this.matchWord('BY')) {
        fail('UNANALYZABLE_SQL', 'Expected BY after GROUP');
      }
      const groupTokens = this.captureClauseTokens();
      this.validateExpressionTokens(groupTokens, ctes, aliasFrame, { allowOrdinal: true });
    }

    // HAVING
    if (this.matchWord('HAVING')) {
      const havingTokens = this.captureClauseTokens();
      this.validateExpressionTokens(havingTokens, ctes, baseFrame);
    }

    // WINDOW
    if (this.matchWord('WINDOW')) {
      const winTokens = this.captureClauseTokens();
      this.validateWindowClauseTokens(winTokens, ctes, baseFrame);
    }

    // QUALIFY
    if (this.matchWord('QUALIFY')) {
      const qualifyTokens = this.captureClauseTokens();
      this.validateExpressionTokens(qualifyTokens, ctes, aliasFrame);
    }

    // ORDER BY (allow output aliases & ordinals)
    if (this.isWord(this.peek(), 'ORDER')) {
      this.parseOrderByClause(ctes, aliasFrame);
    }

    // LIMIT / OFFSET / FETCH
    this.parseTrailingLimitOffset(ctes, baseFrame);

    return exposedNames;
  }

  private captureUntilParenClose(): Token[] {
    const out: Token[] = [];
    let depth = 1;
    while (this.pos < this.tokens.length) {
      const tok = this.next()!;
      if (this.isPunct(tok, '(')) {
        depth += 1;
      } else if (this.isPunct(tok, ')')) {
        depth -= 1;
        if (depth === 0) return out;
      }
      out.push(tok);
    }
    fail('UNANALYZABLE_SQL', 'Unclosed "(" in SQL query');
  }

  private captureSelectList(): Token[][] {
    const items: Token[][] = [];
    let current: Token[] = [];
    let depth = 0;

    while (this.pos < this.tokens.length) {
      const tok = this.peek()!;
      if (depth === 0) {
        if (this.isPunct(tok, ')')) {
          break;
        }
        if (this.isWord(tok, 'INTO')) {
          fail('UNANALYZABLE_SQL', 'SELECT INTO is not allowed');
        }
        if (CLAUSE_STOP_KEYWORDS.has(tok.upper) && tok.kind === 'word') {
          break;
        }
        if (this.isPunct(tok, ',')) {
          this.next();
          items.push(current);
          current = [];
          continue;
        }
      }
      if (this.isPunct(tok, '(')) depth += 1;
      else if (this.isPunct(tok, ')')) {
        depth -= 1;
        if (depth < 0) fail('UNANALYZABLE_SQL', 'Unexpected ")" in SELECT list');
      }
      current.push(this.next()!);
    }

    if (depth !== 0) {
      fail('UNANALYZABLE_SQL', 'Unclosed "(" in SELECT list');
    }
    if (current.length > 0) {
      items.push(current);
    }
    return items;
  }

  private captureClauseTokens(): Token[] {
    const out: Token[] = [];
    let depth = 0;
    while (this.pos < this.tokens.length) {
      const tok = this.peek()!;
      if (depth === 0) {
        if (this.isPunct(tok, ')')) break;
        if (
          tok.kind === 'word' &&
          (tok.upper === 'WHERE' ||
            tok.upper === 'GROUP' ||
            tok.upper === 'HAVING' ||
            tok.upper === 'WINDOW' ||
            tok.upper === 'QUALIFY' ||
            tok.upper === 'ORDER' ||
            tok.upper === 'LIMIT' ||
            tok.upper === 'OFFSET' ||
            tok.upper === 'FETCH' ||
            tok.upper === 'UNION' ||
            tok.upper === 'INTERSECT' ||
            tok.upper === 'EXCEPT' ||
            tok.upper === 'FOR' ||
            tok.upper === 'OPTION')
        ) {
          break;
        }
      }
      if (this.isPunct(tok, '(')) depth += 1;
      else if (this.isPunct(tok, ')')) {
        depth -= 1;
        if (depth < 0) fail('UNANALYZABLE_SQL', 'Unexpected ")" in SQL clause');
      }
      out.push(this.next()!);
    }
    if (depth !== 0) {
      fail('UNANALYZABLE_SQL', 'Unclosed "(" in SQL clause');
    }
    return out;
  }

  private parseOrderByClause(
    ctes: ReadonlyMap<string, CteDefinition>,
    frame: QueryFrame,
  ): void {
    if (!this.matchWord('ORDER')) return;
    if (!this.matchWord('BY')) {
      fail('UNANALYZABLE_SQL', 'Expected BY after ORDER');
    }
    const tokens = this.captureClauseTokens();
    this.validateExpressionTokens(tokens, ctes, frame, { allowOrdinal: true });
  }

  private parseTrailingLimitOffset(
    ctes: ReadonlyMap<string, CteDefinition>,
    frame: QueryFrame | null,
  ): void {
    const dummyFrame: QueryFrame = frame ?? {
      sources: [],
      parent: null,
      outputAliases: new Set(),
      allowOutputAliases: false,
    };
    while (
      this.isWord(this.peek(), 'LIMIT') ||
      this.isWord(this.peek(), 'OFFSET') ||
      this.isWord(this.peek(), 'FETCH')
    ) {
      this.next();
      const tokens = this.captureClauseTokens();
      this.validateExpressionTokens(tokens, ctes, dummyFrame, { allowOrdinal: true });
    }
  }

  private parseFromClause(
    ctes: ReadonlyMap<string, CteDefinition>,
    parentFrame: QueryFrame | null,
  ): {
    sources: SourceBinding[];
    usingCols: { name: string; pos: number }[];
    onExprs: Token[][];
  } {
    const sources: SourceBinding[] = [];
    const usingCols: { name: string; pos: number }[] = [];
    const onExprs: Token[][] = [];

    sources.push(this.parseTableFactor(ctes, parentFrame));

    while (this.pos < this.tokens.length) {
      if (this.matchPunct(',')) {
        sources.push(this.parseTableFactor(ctes, parentFrame));
        continue;
      }

      if (this.isWord(this.peek(), 'NATURAL')) {
        fail('UNANALYZABLE_SQL', 'NATURAL JOIN is not allowed in controlled queries');
      }

      let isJoin = false;
      if (this.matchWord('JOIN')) {
        isJoin = true;
      } else if (
        this.isWord(this.peek(), 'INNER') ||
        this.isWord(this.peek(), 'LEFT') ||
        this.isWord(this.peek(), 'RIGHT') ||
        this.isWord(this.peek(), 'FULL') ||
        this.isWord(this.peek(), 'CROSS') ||
        this.isWord(this.peek(), 'OUTER')
      ) {
        const kw = this.next()!.upper;
        if (kw === 'LEFT' || kw === 'RIGHT' || kw === 'FULL') {
          this.matchWord('OUTER');
        }
        if (kw === 'CROSS' || kw === 'OUTER') {
          if (this.matchWord('APPLY')) {
            isJoin = true;
          } else if (this.matchWord('JOIN')) {
            isJoin = true;
          } else {
            fail('UNANALYZABLE_SQL', `Expected JOIN after ${kw}`);
          }
        } else if (this.matchWord('JOIN')) {
          isJoin = true;
        } else {
          fail('UNANALYZABLE_SQL', `Expected JOIN after ${kw}`);
        }
      }

      if (!isJoin) break;

      sources.push(this.parseTableFactor(ctes, parentFrame));

      if (this.matchWord('ON')) {
        onExprs.push(this.captureJoinOnTokens());
      } else if (this.matchWord('USING')) {
        this.expectPunct('(');
        while (true) {
          const tok = this.peek();
          if (!this.isIdentLike(tok)) {
            fail('UNANALYZABLE_SQL', 'Expected column name in USING clause');
          }
          this.next();
          usingCols.push({ name: tok!.value, pos: tok!.pos });
          if (!this.matchPunct(',')) break;
        }
        this.expectPunct(')');
      }
    }

    return { sources, usingCols, onExprs };
  }

  private captureJoinOnTokens(): Token[] {
    const out: Token[] = [];
    let depth = 0;
    while (this.pos < this.tokens.length) {
      const tok = this.peek()!;
      if (depth === 0) {
        if (this.isPunct(tok, ')') || this.isPunct(tok, ',')) break;
        if (tok.kind === 'word' && CLAUSE_STOP_KEYWORDS.has(tok.upper)) break;
      }
      if (this.isPunct(tok, '(')) depth += 1;
      else if (this.isPunct(tok, ')')) {
        depth -= 1;
        if (depth < 0) fail('UNANALYZABLE_SQL', 'Unexpected ")" in JOIN ON clause');
      }
      out.push(this.next()!);
    }
    if (depth !== 0) {
      fail('UNANALYZABLE_SQL', 'Unclosed "(" in JOIN ON clause');
    }
    return out;
  }

  private parseTableFactor(
    ctes: ReadonlyMap<string, CteDefinition>,
    parentFrame: QueryFrame | null,
  ): SourceBinding {
    // Derived table: (SELECT ...) [AS] alias [(col1, ...)]
    if (this.matchPunct('(')) {
      const startPeek = this.peek();
      if (!this.isWord(startPeek, 'SELECT') && !this.isWord(startPeek, 'WITH')) {
        fail('UNANALYZABLE_SQL', 'Parenthesized FROM target is not supported');
      }
      const cols = this.parseQueryExpression(ctes, parentFrame);
      this.expectPunct(')');
      const { alias, explicitCols } = this.parseOptionalTableAlias();
      if (!alias) {
        fail('UNANALYZABLE_SQL', 'Derived table must specify an alias');
      }
      const exposed = explicitCols ?? cols;
      return {
        aliasLower: alias.toLowerCase(),
        displayName: alias,
        kind: 'derived',
        activeColumns: new Set(exposed.map((c) => c.toLowerCase())),
        driftedColumns: new Set(),
        allKnownColumns: new Set(exposed.map((c) => c.toLowerCase())),
      };
    }

    // Regular table / schema.table / db.schema.table (reject table functions like unnest(...)).
    const parts: string[] = [this.consumeIdentName()];
    while (this.matchPunct('.')) {
      parts.push(this.consumeIdentName());
    }
    if (this.isPunct(this.peek(), '(')) {
      fail('UNANALYZABLE_SQL', `Table-valued function "${parts.join('.')}(...)" is not allowed`);
    }
    if (parts.length > 3) {
      fail('SCOPE_VIOLATION', `Unsupported table reference "${parts.join('.')}"`);
    }

    const { alias } = this.parseOptionalTableAlias();

    // Check CTE match first (single-part identifier only).
    if (parts.length === 1) {
      const cte = ctes.get(parts[0]!.toLowerCase());
      if (cte) {
        const effectiveAlias = alias ?? parts[0]!;
        return {
          aliasLower: effectiveAlias.toLowerCase(),
          displayName: effectiveAlias,
          kind: 'cte',
          activeColumns: cte.columns,
          driftedColumns: new Set(),
          allKnownColumns: cte.columns,
        };
      }
    }

    const resolved = this.resolveApprovedTable(parts);
    const effectiveAlias = alias ?? resolved.table;
    return {
      aliasLower: effectiveAlias.toLowerCase(),
      displayName: effectiveAlias,
      kind: 'table',
      database: resolved.database,
      schema: resolved.schema,
      table: resolved.table,
      databaseLower: resolved.database.toLowerCase(),
      schemaLower: resolved.schema.toLowerCase(),
      tableLower: resolved.table.toLowerCase(),
      activeColumns: resolved.activeColumns,
      activeColumnNames: resolved.activeColumnNames,
      driftedColumns: resolved.driftedColumns,
      allKnownColumns: resolved.allKnownColumns,
    };
  }

  private parseOptionalTableAlias(): { alias: string | null; explicitCols: string[] | null } {
    let alias: string | null = null;
    if (this.matchWord('AS')) {
      alias = this.consumeIdentName();
    } else {
      const next = this.peek();
      if (
        this.isIdentLike(next) &&
        !(next!.kind === 'word' && TABLE_ALIAS_FORBIDDEN_KEYWORDS.has(next!.upper))
      ) {
        alias = this.next()!.value;
      }
    }

    let explicitCols: string[] | null = null;
    if (alias && this.matchPunct('(')) {
      explicitCols = [];
      while (true) {
        explicitCols.push(this.consumeIdentName());
        if (!this.matchPunct(',')) break;
      }
      this.expectPunct(')');
    }

    return { alias, explicitCols };
  }

  private resolveApprovedTable(parts: readonly string[]): ApprovedTableInfo {
    const label = parts.join('.');
    if (parts.length === 1) {
      const key = parts[0]!.toLowerCase();
      const matches = this.index.tablesByBareName.get(key) ?? [];
      if (matches.length === 1) return matches[0]!;
      if (matches.length > 1) {
        fail('AMBIGUOUS_COLUMN', `Table name "${label}" is ambiguous across multiple schemas`);
      }
      const drifted = this.index.driftedTablesByBareName.get(key);
      if (drifted && drifted.length > 0) {
        fail('DRIFTED_COLUMN', `Table "${label}" is missing or drifted from latest snapshot`);
      }
      fail('SCOPE_VIOLATION', `Table "${label}" is not in approved scope`);
    }

    if (parts.length === 2) {
      const stKey = `${parts[0]!.toLowerCase()}.${parts[1]!.toLowerCase()}`;
      const matches = this.index.tablesBySchemaTable.get(stKey) ?? [];
      if (matches.length === 1) return matches[0]!;
      if (matches.length > 1) {
        fail('AMBIGUOUS_COLUMN', `Table reference "${label}" is ambiguous`);
      }
      const drifted = this.index.driftedTablesBySchemaTable.get(stKey);
      if (drifted && drifted.length > 0) {
        fail('DRIFTED_COLUMN', `Table "${label}" is missing or drifted from latest snapshot`);
      }
      fail('SCOPE_VIOLATION', `Table "${label}" is not in approved scope`);
    }

    const dbLower = parts[0]!.toLowerCase();
    if (dbLower !== this.index.targetDatabaseLower) {
      fail('SCOPE_VIOLATION', `Cross-database reference "${label}" is not allowed`);
    }
    const fullKey = `${dbLower}.${parts[1]!.toLowerCase()}.${parts[2]!.toLowerCase()}`;
    const info = this.index.tablesByKey.get(fullKey);
    if (info) return info;
    if (this.index.driftedTablesByKey.has(fullKey)) {
      fail('DRIFTED_COLUMN', `Table "${label}" is missing or drifted from latest snapshot`);
    }
    fail('SCOPE_VIOLATION', `Table "${label}" is not in approved scope`);
  }

  private validateSelectItem(
    tokens: readonly Token[],
    ctes: ReadonlyMap<string, CteDefinition>,
    frame: QueryFrame,
    outputAliases: Set<string>,
    exposedNames: string[],
  ): void {
    if (tokens.length === 0) {
      fail('UNANALYZABLE_SQL', 'Empty SELECT projection item');
    }

    // Direct wildcard: `SELECT *`
    if (tokens.length === 1 && tokens[0]!.kind === 'star') {
      fail('WILDCARD_FORBIDDEN', 'SELECT * is forbidden; list columns explicitly');
    }

    // Extract trailing output alias: `expr AS alias` or `expr alias`
    let exprEnd = tokens.length;
    let alias: string | null = null;
    if (tokens.length >= 2) {
      const last = tokens[tokens.length - 1]!;
      const prev = tokens[tokens.length - 2]!;
      if (
        this.isIdentLike(last) &&
        this.isWord(prev, 'AS')
      ) {
        alias = last.value;
        exprEnd = tokens.length - 2;
      } else if (
        this.isIdentLike(last) &&
        !(last.kind === 'word' && EXPRESSION_KEYWORDS.has(last.upper)) &&
        !this.isPunct(prev, '.') &&
        !this.isPunct(prev, '(') &&
        !this.isPunct(prev, ',') &&
        prev.kind !== 'cast' &&
        !(prev.kind === 'word' && (prev.upper === 'AND' || prev.upper === 'OR' || prev.upper === 'NOT' || prev.upper === 'IS' || prev.upper === 'END' || prev.upper === 'CASE' || prev.upper === 'ELSE' || prev.upper === 'THEN' || prev.upper === 'WHEN'))
      ) {
        // Handle implicit alias: `amount total`, `SUM(amount) total`, `1 n`, `'x' label`, `o.id order_id`
        if (
          prev.kind === 'number' ||
          prev.kind === 'string' ||
          prev.kind === 'param' ||
          this.isPunct(prev, ')') ||
          this.isIdentLike(prev)
        ) {
          if (
            !(
              prev.kind === 'word' &&
              (prev.upper === 'END' ? false : EXPRESSION_KEYWORDS.has(prev.upper))
            )
          ) {
            alias = last.value;
            exprEnd = tokens.length - 1;
          }
        }
      }
      // Special case: `CASE ... END alias`
      if (
        alias === null &&
        this.isIdentLike(last) &&
        this.isWord(prev, 'END') &&
        !(last.kind === 'word' && EXPRESSION_KEYWORDS.has(last.upper))
      ) {
        alias = last.value;
        exprEnd = tokens.length - 1;
      }
    }

    const exprTokens = tokens.slice(0, exprEnd);
    if (exprTokens.length === 0) {
      fail('UNANALYZABLE_SQL', 'Missing expression before SELECT alias');
    }

    this.validateExpressionTokens(exprTokens, ctes, frame);

    if (alias) {
      outputAliases.add(alias.toLowerCase());
      exposedNames.push(alias);
    } else {
      const last = exprTokens[exprTokens.length - 1]!;
      if (this.isIdentLike(last)) {
        exposedNames.push(last.value);
      }
    }
  }

  private validateWindowClauseTokens(
    tokens: readonly Token[],
    ctes: ReadonlyMap<string, CteDefinition>,
    frame: QueryFrame,
  ): void {
    let i = 0;
    while (i < tokens.length) {
      if (!this.isIdentLike(tokens[i])) {
        fail('UNANALYZABLE_SQL', 'Invalid WINDOW clause');
      }
      i += 1;
      if (!this.isWord(tokens[i], 'AS')) {
        fail('UNANALYZABLE_SQL', 'Expected AS in WINDOW clause');
      }
      i += 1;
      if (!this.isPunct(tokens[i], '(')) {
        fail('UNANALYZABLE_SQL', 'Expected "(" in WINDOW clause');
      }
      let depth = 1;
      const start = i + 1;
      i += 1;
      while (i < tokens.length && depth > 0) {
        if (this.isPunct(tokens[i], '(')) depth += 1;
        else if (this.isPunct(tokens[i], ')')) depth -= 1;
        i += 1;
      }
      if (depth !== 0) {
        fail('UNANALYZABLE_SQL', 'Unclosed "(" in WINDOW clause');
      }
      this.validateExpressionTokens(tokens.slice(start, i - 1), ctes, frame);
      if (this.isPunct(tokens[i], ',')) i += 1;
    }
  }

  private validateExpressionTokens(
    tokens: readonly Token[],
    ctes: ReadonlyMap<string, CteDefinition>,
    frame: QueryFrame,
    options?: { allowOrdinal?: boolean },
  ): void {
    let i = 0;
    const len = tokens.length;

    while (i < len) {
      const tok = tokens[i]!;

      // Reject bare `*` unless clearly used as binary multiplication (`expr * expr`).
      if (tok.kind === 'star') {
        const prev = i > 0 ? tokens[i - 1] : undefined;
        const next = i + 1 < len ? tokens[i + 1] : undefined;
        const isQualifiedWildcard = prev !== undefined && this.isPunct(prev, '.');
        if (isQualifiedWildcard) {
          fail('WILDCARD_FORBIDDEN', 'Qualified wildcard (alias.*) is forbidden; list columns explicitly');
        }
        const looksLikeMultiply =
          prev !== undefined &&
          next !== undefined &&
          (prev.kind === 'number' ||
            prev.kind === 'ident' ||
            prev.kind === 'word' ||
            prev.kind === 'param' ||
            this.isPunct(prev, ')')) &&
          (next.kind === 'number' ||
            next.kind === 'ident' ||
            next.kind === 'word' ||
            next.kind === 'param' ||
            this.isPunct(next, '(') ||
            this.isPunct(next, '+') ||
            this.isPunct(next, '-'));
        if (!looksLikeMultiply) {
          fail('WILDCARD_FORBIDDEN', 'Wildcard (*) is forbidden; list columns explicitly');
        }
        i += 1;
        continue;
      }

      // Skip PG ::type casts (and optional precision/scale like ::numeric(18, 2) or []).
      if (tok.kind === 'cast') {
        i += 1;
        while (i < len && (this.isIdentLike(tokens[i]) || this.isWord(tokens[i], 'DOUBLE') || this.isWord(tokens[i], 'PRECISION') || this.isWord(tokens[i], 'CHARACTER') || this.isWord(tokens[i], 'VARYING') || this.isWord(tokens[i], 'TIME') || this.isWord(tokens[i], 'WITH') || this.isWord(tokens[i], 'WITHOUT') || this.isWord(tokens[i], 'ZONE'))) {
          i += 1;
          if (this.isPunct(tokens[i], '.')) {
            i += 1;
            continue;
          }
          break;
        }
        if (this.isPunct(tokens[i], '(')) {
          i = this.skipMatchingParen(tokens, i);
        }
        while (this.isPunct(tokens[i], '[') && this.isPunct(tokens[i + 1], ']')) {
          i += 2;
        }
        continue;
      }

      // Nested parenthesized expression or subquery `(SELECT ...)` / `(WITH ...)`
      if (this.isPunct(tok, '(')) {
        const nextTok = tokens[i + 1];
        const end = this.skipMatchingParen(tokens, i);
        const inner = tokens.slice(i + 1, end - 1);
        if (this.isWord(nextTok, 'SELECT') || this.isWord(nextTok, 'WITH')) {
          const subParser = new ScopeParser(inner, this.index);
          subParser.parseQueryExpression(ctes, frame);
          if (subParser.pos < inner.length) {
            fail('UNANALYZABLE_SQL', 'Unexpected trailing token inside subquery');
          }
        } else {
          this.validateExpressionTokens(inner, ctes, frame);
        }
        i = end;
        continue;
      }

      // Skip literals, params, punctuation, numbers (ordinals handled cleanly).
      if (
        tok.kind === 'number' ||
        tok.kind === 'string' ||
        tok.kind === 'param' ||
        tok.kind === 'punct'
      ) {
        if (tok.kind === 'number' && options?.allowOrdinal) {
          i += 1;
          continue;
        }
        i += 1;
        continue;
      }

      // Unquoted SQL keywords
      if (tok.kind === 'word' && EXPRESSION_KEYWORDS.has(tok.upper)) {
        // Inside CAST(expr AS type[(n,m)]), skip the type specification after AS.
        if (tok.upper === 'AS' && i + 1 < len) {
          i += 1;
          while (
            i < len &&
            (this.isIdentLike(tokens[i]) ||
              this.isWord(tokens[i], 'DOUBLE') ||
              this.isWord(tokens[i], 'PRECISION') ||
              this.isWord(tokens[i], 'CHARACTER') ||
              this.isWord(tokens[i], 'VARYING') ||
              this.isWord(tokens[i], 'TIME') ||
              this.isWord(tokens[i], 'WITH') ||
              this.isWord(tokens[i], 'WITHOUT') ||
              this.isWord(tokens[i], 'ZONE'))
          ) {
            i += 1;
            if (this.isPunct(tokens[i], '.')) {
              i += 1;
              continue;
            }
            if (this.isPunct(tokens[i], '(')) {
              i = this.skipMatchingParen(tokens, i);
            }
            if (
              i < len &&
              tokens[i]!.kind === 'word' &&
              (tokens[i]!.upper === 'PRECISION' ||
                tokens[i]!.upper === 'VARYING' ||
                tokens[i]!.upper === 'WITH' ||
                tokens[i]!.upper === 'WITHOUT' ||
                tokens[i]!.upper === 'TIME' ||
                tokens[i]!.upper === 'ZONE')
            ) {
              continue;
            }
            break;
          }
          continue;
        }
        // INTERVAL '1 day' unit — skip trailing unit word if present
        if (tok.upper === 'INTERVAL' && tokens[i + 1]?.kind === 'string') {
          i += 2;
          continue;
        }
        i += 1;
        continue;
      }

      // Identifier or dotted chain: `col`, `alias.col`, `schema.table.col`, `fn(...)`, `COUNT(*)`.
      if (this.isIdentLike(tok)) {
        const chain: string[] = [tok.value];
        let j = i + 1;
        let endedWithWildcard = false;
        while (j < len && this.isPunct(tokens[j], '.')) {
          j += 1;
          const part = tokens[j];
          if (part?.kind === 'star') {
            endedWithWildcard = true;
            j += 1;
            break;
          }
          if (!this.isIdentLike(part)) {
            fail('UNANALYZABLE_SQL', `Invalid dotted identifier after "${chain.join('.')}"`);
          }
          chain.push(part!.value);
          j += 1;
        }

        if (endedWithWildcard) {
          fail(
            'WILDCARD_FORBIDDEN',
            `Qualified wildcard "${chain.join('.')}.*" is forbidden; list columns explicitly`,
          );
        }

        // Function call: `fn(...)` or `schema.fn(...)`
        if (j < len && this.isPunct(tokens[j], '(')) {
          const fnName = chain[chain.length - 1]!.toUpperCase();
          const argEnd = this.skipMatchingParen(tokens, j);
          const argTokens = tokens.slice(j + 1, argEnd - 1);

          // Allow COUNT(*) explicitly; disallow other wildcard function calls.
          if (
            fnName === 'COUNT' &&
            chain.length === 1 &&
            argTokens.length === 1 &&
            argTokens[0]!.kind === 'star'
          ) {
            i = argEnd;
            continue;
          }

          if (fnName === 'CAST' && chain.length === 1) {
            this.validateCastArgs(argTokens, ctes, frame);
            i = argEnd;
            continue;
          }

          if (fnName === 'EXTRACT' && chain.length === 1) {
            const fromIdx = argTokens.findIndex((t) => this.isWord(t, 'FROM'));
            if (fromIdx === -1) {
              fail('UNANALYZABLE_SQL', 'Invalid EXTRACT expression');
            }
            this.validateExpressionTokens(argTokens.slice(fromIdx + 1), ctes, frame);
            i = argEnd;
            continue;
          }

          if ((fnName === 'SUBSTRING' || fnName === 'TRIM') && chain.length === 1) {
            this.validateSpecialFromFunctionArgs(argTokens, ctes, frame);
            i = argEnd;
            continue;
          }

          this.validateExpressionTokens(argTokens, ctes, frame);
          i = argEnd;
          continue;
        }

        // Column reference validation
        this.validateColumnReference(chain, frame);
        i = j;
        continue;
      }

      i += 1;
    }
  }

  private validateCastArgs(
    argTokens: readonly Token[],
    ctes: ReadonlyMap<string, CteDefinition>,
    frame: QueryFrame,
  ): void {
    let depth = 0;
    let asIndex = -1;
    for (let i = 0; i < argTokens.length; i += 1) {
      if (this.isPunct(argTokens[i], '(')) depth += 1;
      else if (this.isPunct(argTokens[i], ')')) depth -= 1;
      else if (depth === 0 && this.isWord(argTokens[i], 'AS')) {
        asIndex = i;
        break;
      }
    }
    if (asIndex === -1) {
      fail('UNANALYZABLE_SQL', 'Invalid CAST expression');
    }
    this.validateExpressionTokens(argTokens.slice(0, asIndex), ctes, frame);
  }

  private validateSpecialFromFunctionArgs(
    argTokens: readonly Token[],
    ctes: ReadonlyMap<string, CteDefinition>,
    frame: QueryFrame,
  ): void {
    // Strip leading TRIM(LEADING|TRAILING|BOTH ...) keyword, then validate expression segments.
    const filtered = argTokens.filter(
      (t) =>
        !(
          t.kind === 'word' &&
          (t.upper === 'FROM' || t.upper === 'FOR' || t.upper === 'LEADING' || t.upper === 'TRAILING' || t.upper === 'BOTH')
        ),
    );
    this.validateExpressionTokens(filtered, ctes, frame);
  }

  private skipMatchingParen(tokens: readonly Token[], openIndex: number): number {
    let depth = 0;
    for (let i = openIndex; i < tokens.length; i += 1) {
      if (this.isPunct(tokens[i], '(')) depth += 1;
      else if (this.isPunct(tokens[i], ')')) {
        depth -= 1;
        if (depth === 0) return i + 1;
      }
    }
    fail('UNANALYZABLE_SQL', 'Unclosed "(" in SQL expression');
  }

  private validateUsingColumn(colName: string, sources: readonly SourceBinding[]): void {
    if (sources.length < 2) {
      fail('UNANALYZABLE_SQL', `USING (${colName}) requires joined tables`);
    }
    const colLower = colName.toLowerCase();
    for (const src of sources) {
      if (src.activeColumns.has(colLower)) continue;
      if (src.driftedColumns.has(colLower)) {
        fail('DRIFTED_COLUMN', `Column "${src.displayName}.${colName}" is drifted or missing`);
      }
    }
    // Fail-closed: USING column must be active on at least two sources and never unapproved on a participating source.
    const activeSources = sources.filter((src) => src.activeColumns.has(colLower));
    if (activeSources.length < 2) {
      fail('SCOPE_VIOLATION', `USING column "${colName}" is not approved on joined tables`);
    }
    for (const src of activeSources) {
      this.recordColumnRef(src, colLower);
    }
  }

  private validateColumnReference(chain: readonly string[], frame: QueryFrame): void {
    const label = chain.join('.');

    if (chain.length === 1) {
      const colLower = chain[0]!.toLowerCase();
      if (frame.allowOutputAliases && frame.outputAliases.has(colLower)) {
        return;
      }
      this.resolveUnqualifiedColumn(colLower, label, frame);
      return;
    }

    if (chain.length > 4) {
      fail('SCOPE_VIOLATION', `Unsupported column reference "${label}"`);
    }

    const colName = chain[chain.length - 1]!;
    const colLower = colName.toLowerCase();
    const qualifierParts = chain.slice(0, -1).map((p) => p.toLowerCase());

    const source = this.resolveQualifiedSource(qualifierParts, frame);
    if (!source) {
      fail('SCOPE_VIOLATION', `Column reference "${label}" does not match any approved table in scope`);
    }

    if (source.activeColumns.has(colLower)) {
      this.recordColumnRef(source, colLower);
      return;
    }
    if (source.driftedColumns.has(colLower)) {
      fail('DRIFTED_COLUMN', `Column "${label}" is missing or drifted from latest snapshot`);
    }
    fail('SCOPE_VIOLATION', `Column "${label}" is not in approved scope`);
  }

  private resolveUnqualifiedColumn(
    colLower: string,
    label: string,
    startFrame: QueryFrame,
  ): void {
    let frame: QueryFrame | null = startFrame;
    while (frame !== null) {
      if (frame.sources.length === 0) {
        frame = frame.parent;
        continue;
      }

      const activeMatches: SourceBinding[] = [];
      const driftedMatches: SourceBinding[] = [];
      const knownMatches: SourceBinding[] = [];

      for (const src of frame.sources) {
        if (src.activeColumns.has(colLower)) {
          activeMatches.push(src);
        } else if (src.driftedColumns.has(colLower)) {
          driftedMatches.push(src);
        }
        if (src.allKnownColumns.has(colLower)) {
          knownMatches.push(src);
        }
      }

      if (activeMatches.length > 1 || (activeMatches.length >= 1 && knownMatches.length > 1)) {
        fail(
          'AMBIGUOUS_COLUMN',
          `Unqualified column "${label}" is ambiguous across multiple tables; qualify with a table alias`,
        );
      }
      if (activeMatches.length === 1) {
        this.recordColumnRef(activeMatches[0]!, colLower);
        return;
      }
      if (driftedMatches.length > 0) {
        fail('DRIFTED_COLUMN', `Column "${label}" is missing or drifted from latest snapshot`);
      }

      // If this frame is a correlated subquery, check outer frame before failing.
      if (frame.parent === null) {
        break;
      }
      frame = frame.parent;
    }

    fail('SCOPE_VIOLATION', `Column "${label}" is not in approved scope`);
  }

  private resolveQualifiedSource(
    qualifierParts: readonly string[],
    startFrame: QueryFrame,
  ): SourceBinding | null {
    let frame: QueryFrame | null = startFrame;
    while (frame !== null) {
      let matches: SourceBinding[] = [];
      if (qualifierParts.length === 1) {
        const alias = qualifierParts[0]!;
        matches = frame.sources.filter((src) => src.aliasLower === alias);
      } else if (qualifierParts.length === 2) {
        const [schema, table] = qualifierParts;
        matches = frame.sources.filter(
          (src) => src.schemaLower === schema && src.tableLower === table,
        );
      } else if (qualifierParts.length === 3) {
        const [db, schema, table] = qualifierParts;
        if (db !== this.index.targetDatabaseLower) {
          fail('SCOPE_VIOLATION', `Cross-database reference "${qualifierParts.join('.')}" is not allowed`);
        }
        matches = frame.sources.filter(
          (src) =>
            src.databaseLower === db &&
            src.schemaLower === schema &&
            src.tableLower === table,
        );
      }

      if (matches.length === 1) {
        return matches[0]!;
      }
      if (matches.length > 1) {
        fail(
          'AMBIGUOUS_COLUMN',
          `Table qualifier "${qualifierParts.join('.')}" is ambiguous in current scope`,
        );
      }
      frame = frame.parent;
    }
    return null;
  }
}

/**
 * Fail-closed column-level static Approved Scope gate.
 * Scans every table and column reference across SELECT, WHERE, JOIN, GROUP BY,
 * HAVING, WINDOW, QUALIFY, ORDER BY, CTEs, derived tables, and subqueries.
 */
export function validateSqlApprovedScope(
  input: ValidateSqlApprovedScopeInput,
): SqlScopeGateResult {
  const res = validateSqlApprovedScopeWithRefs(input);
  if (res.ok) {
    return { ok: true };
  }
  return res;
}

/**
 * Same fail-closed gate as `validateSqlApprovedScope`, additionally returning
 * the deduplicated list of base-table approved columns referenced by the SQL.
 */
export function validateSqlApprovedScopeWithRefs(
  input: ValidateSqlApprovedScopeInput,
): SqlScopeGateWithRefsResult {
  try {
    const tokens = tokenizeSql(input.dialect, input.sql);
    const index = buildScopeIndex(input);
    const parser = new ScopeParser(tokens, index);
    parser.parseRoot();
    return { ok: true, referencedColumns: parser.getReferencedColumns() };
  } catch (error) {
    if (error instanceof ScopeGateAbort) {
      return {
        ok: false,
        code: error.code,
        messageKey: error.messageKey,
        message: error.message,
      };
    }
    return {
      ok: false,
      code: 'UNANALYZABLE_SQL',
      messageKey: 'controlledQuery.unanalyzableSql',
      message: 'SQL query could not be statically analyzed',
    };
  }
}
