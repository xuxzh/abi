import {
  resolveEffectiveColumnEgress,
  type ApprovedScopeEntry,
  type ColumnEgressMode,
  type ColumnMaskingRule,
  type DataSourceDialect,
  type DataSourceEgressPolicy,
} from '@abi/shared';
import { tokenizeSql, type SqlToken } from './sql-scope-gate.js';

export interface ColumnEgressRef {
  readonly columnName: string;
  readonly effectiveMode: ColumnEgressMode;
  readonly maskingRule: ColumnMaskingRule | null;
}

export interface OutputColumnBinding {
  readonly outputName: string | null;
  readonly effectiveMode: ColumnEgressMode;
  readonly maskingRule: ColumnMaskingRule | null;
  readonly sourceColumns: readonly ColumnEgressRef[];
}

export type AggregateBlockReason =
  | 'blocked_in_select'
  | 'blocked_in_group_by'
  | 'blocked_in_minmax';

export interface SqlEgressAnalysisResult {
  readonly ok: boolean;
  readonly isTopLevelAggregate: boolean;
  readonly outputBindings: readonly OutputColumnBinding[];
  readonly blockedAggregateColumns: readonly string[];
  readonly blockedAggregateReasons: readonly AggregateBlockReason[];
  readonly errorMessage?: string;
}

export interface AnalyzeSqlForEgressInput {
  readonly dialect: DataSourceDialect;
  readonly database: string;
  readonly sql: string;
  readonly dataSourcePolicy: DataSourceEgressPolicy;
  readonly activeEntries: readonly ApprovedScopeEntry[];
}

const AGGREGATE_FUNCTIONS = new Set([
  'COUNT',
  'COUNT_BIG',
  'SUM',
  'AVG',
  'MIN',
  'MAX',
  'STDDEV',
  'STDDEV_POP',
  'STDDEV_SAMP',
  'VAR_POP',
  'VAR_SAMP',
  'VARIANCE',
  'PERCENTILE_CONT',
  'PERCENTILE_DISC',
  'MEDIAN',
  'APPROX_COUNT_DISTINCT',
  'GROUP_CONCAT',
  'STRING_AGG',
  'ARRAY_AGG',
  'BOOL_AND',
  'BOOL_OR',
  'BIT_AND',
  'BIT_OR',
  'BIT_XOR',
  'JSON_AGG',
  'JSONB_AGG',
  'JSON_OBJECTAGG',
  'JSON_ARRAYAGG',
]);

const MINMAX_FUNCTIONS = new Set(['MIN', 'MAX']);

const CLAUSE_STOP_KEYWORDS = new Set([
  'FROM',
  'WHERE',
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
  'INTO',
  'SET',
  'VALUES',
]);

const JOIN_KEYWORDS = new Set([
  'JOIN',
  'INNER',
  'LEFT',
  'RIGHT',
  'FULL',
  'CROSS',
  'NATURAL',
  'OUTER',
  'ON',
  'USING',
  'LATERAL',
]);

const ALIAS_FORBIDDEN_KEYWORDS = new Set([
  ...CLAUSE_STOP_KEYWORDS,
  ...JOIN_KEYWORDS,
  'AS',
  'SELECT',
  'WITH',
  'AND',
  'OR',
  'THEN',
  'ELSE',
  'END',
  'WHEN',
  'CASE',
  'OVER',
  'FILTER',
]);

const SQL_LITERAL_KEYWORDS = new Set([
  'NULL',
  'TRUE',
  'FALSE',
  'CURRENT_DATE',
  'CURRENT_TIME',
  'CURRENT_TIMESTAMP',
  'LOCALTIME',
  'LOCALTIMESTAMP',
  'NOW',
  'CURRENT_SCHEMA',
  'CURRENT_DATABASE',
  'CURRENT_USER',
  'SESSION_USER',
  'USER',
]);

const MASKING_STRICTNESS: Record<ColumnMaskingRule, number> = {
  partial_mask: 1,
  hash: 2,
  redact: 3,
};

function mergeEffectiveEgress(refs: readonly ColumnEgressRef[]): {
  effectiveMode: ColumnEgressMode;
  maskingRule: ColumnMaskingRule | null;
} {
  let effectiveMode: ColumnEgressMode = 'inherit';
  let maskingRule: ColumnMaskingRule | null = null;

  for (const ref of refs) {
    if (ref.effectiveMode === 'block_egress') {
      return { effectiveMode: 'block_egress', maskingRule: null };
    }
    if (ref.effectiveMode === 'masked') {
      effectiveMode = 'masked';
      const candidate = ref.maskingRule ?? 'partial_mask';
      if (!maskingRule || MASKING_STRICTNESS[candidate] > MASKING_STRICTNESS[maskingRule]) {
        maskingRule = candidate;
      }
    }
  }
  return { effectiveMode, maskingRule };
}

interface CatalogTableEgress {
  readonly databaseLower: string;
  readonly schemaLower: string;
  readonly tableLower: string;
  readonly columns: Map<string, ColumnEgressRef>;
}

interface CatalogEgressIndex {
  readonly targetDatabaseLower: string;
  readonly byKey: Map<string, CatalogTableEgress>;
  readonly bySchemaTable: Map<string, CatalogTableEgress[]>;
  readonly byBareName: Map<string, CatalogTableEgress[]>;
}

function buildCatalogEgressIndex(input: AnalyzeSqlForEgressInput): CatalogEgressIndex {
  const byKey = new Map<string, CatalogTableEgress>();
  const bySchemaTable = new Map<string, CatalogTableEgress[]>();
  const byBareName = new Map<string, CatalogTableEgress[]>();

  for (const entry of input.activeEntries) {
    if (entry.driftStatus !== 'active') continue;
    const dbLower = entry.database.toLowerCase();
    const schemaLower = entry.schema.toLowerCase();
    const tableLower = entry.table.toLowerCase();
    const key = `${dbLower}.${schemaLower}.${tableLower}`;

    let table = byKey.get(key);
    if (!table) {
      table = {
        databaseLower: dbLower,
        schemaLower,
        tableLower,
        columns: new Map<string, ColumnEgressRef>(),
      };
      byKey.set(key, table);

      const stKey = `${schemaLower}.${tableLower}`;
      const stList = bySchemaTable.get(stKey) ?? [];
      stList.push(table);
      bySchemaTable.set(stKey, stList);

      const bareList = byBareName.get(tableLower) ?? [];
      bareList.push(table);
      byBareName.set(tableLower, bareList);
    }

    const resolved = resolveEffectiveColumnEgress(
      input.dataSourcePolicy,
      entry.egressMode,
      entry.maskingRule,
    );
    table.columns.set(entry.column.toLowerCase(), {
      columnName: entry.column,
      effectiveMode: resolved.effectiveMode,
      maskingRule: resolved.maskingRule,
    });
  }

  return {
    targetDatabaseLower: input.database.toLowerCase(),
    byKey,
    bySchemaTable,
    byBareName,
  };
}

interface SourceBinding {
  readonly aliasLower: string;
  readonly schemaLower: string | null;
  readonly tableLower: string | null;
  readonly databaseLower: string | null;
  /** For base tables, single ref per column; for CTE/derived tables, propagated source refs. */
  readonly columns: ReadonlyMap<string, readonly ColumnEgressRef[]>;
}

interface QueryFrame {
  readonly sources: SourceBinding[];
  readonly parent: QueryFrame | null;
}

interface ExprAnalysis {
  readonly hasTopLevelAggregate: boolean;
  readonly hasUnaggregatedColumn: boolean;
  readonly referencedCols: ColumnEgressRef[];
}

interface SelectItemAnalysis extends ExprAnalysis {
  readonly outputName: string | null;
}

interface QueryAnalysis {
  readonly isAggregate: boolean;
  readonly outputBindings: OutputColumnBinding[];
}

class EgressAnalyzer {
  private pos = 0;
  private readonly blockedColumns = new Set<string>();
  private readonly blockedReasons = new Set<AggregateBlockReason>();

  constructor(
    private readonly tokens: readonly SqlToken[],
    private readonly index: CatalogEgressIndex,
    private readonly dataSourcePolicy: DataSourceEgressPolicy,
  ) {}

  private peek(offset = 0): SqlToken | undefined {
    return this.tokens[this.pos + offset];
  }

  private next(): SqlToken | undefined {
    const tok = this.tokens[this.pos];
    if (tok) this.pos += 1;
    return tok;
  }

  private isWord(tok: SqlToken | undefined, upper: string): boolean {
    return tok !== undefined && tok.kind === 'word' && tok.upper === upper;
  }

  private isPunct(tok: SqlToken | undefined, value: string): boolean {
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

  private isIdentLike(tok: SqlToken | undefined): boolean {
    return tok !== undefined && (tok.kind === 'word' || tok.kind === 'ident');
  }

  private recordBlocked(cols: readonly ColumnEgressRef[], reason: AggregateBlockReason): void {
    for (const col of cols) {
      if (col.effectiveMode === 'block_egress') {
        this.blockedColumns.add(col.columnName);
        this.blockedReasons.add(reason);
      }
    }
  }

  analyze(): SqlEgressAnalysisResult {
    if (this.tokens.length === 0) {
      return {
        ok: false,
        isTopLevelAggregate: false,
        outputBindings: [],
        blockedAggregateColumns: [],
        blockedAggregateReasons: [],
        errorMessage: 'SQL query is empty',
      };
    }

    const res = this.parseQueryExpression(new Map(), null, true);
    return {
      ok: true,
      isTopLevelAggregate: res.isAggregate,
      outputBindings: res.outputBindings,
      blockedAggregateColumns: [...this.blockedColumns],
      blockedAggregateReasons: [...this.blockedReasons],
    };
  }

  private parseQueryExpression(
    outerCtes: ReadonlyMap<string, readonly OutputColumnBinding[]>,
    parentFrame: QueryFrame | null,
    isTopLevel: boolean,
  ): QueryAnalysis {
    const ctes = new Map(outerCtes);
    if (this.isWord(this.peek(), 'WITH')) {
      this.parseWithClause(ctes, parentFrame);
    }

    const first = this.parseSelectOrParen(ctes, parentFrame, isTopLevel);
    let allAggregate = first.isAggregate;
    const mergedBindings: OutputColumnBinding[] = first.outputBindings.map((b) => ({
      ...b,
      sourceColumns: [...b.sourceColumns],
    }));

    while (
      this.isWord(this.peek(), 'UNION') ||
      this.isWord(this.peek(), 'INTERSECT') ||
      this.isWord(this.peek(), 'EXCEPT')
    ) {
      this.next();
      if (this.isWord(this.peek(), 'ALL') || this.isWord(this.peek(), 'DISTINCT')) {
        this.next();
      }
      const branch = this.parseSelectOrParen(ctes, parentFrame, isTopLevel);
      allAggregate = allAggregate && branch.isAggregate;
      for (let idx = 0; idx < mergedBindings.length && idx < branch.outputBindings.length; idx++) {
        const left = mergedBindings[idx]!;
        const right = branch.outputBindings[idx]!;
        const combinedSources = [...left.sourceColumns, ...right.sourceColumns];
        const merged = mergeEffectiveEgress(combinedSources);
        mergedBindings[idx] = {
          outputName: left.outputName,
          effectiveMode: merged.effectiveMode,
          maskingRule: merged.maskingRule,
          sourceColumns: combinedSources,
        };
      }
    }

    if (this.isWord(this.peek(), 'ORDER')) {
      this.next();
      this.matchWord('BY');
      this.parseClauseExpressions(ctes, parentFrame, mergedBindings, false, false, false);
    }
    this.skipTrailingLimitOffset(ctes, parentFrame);

    return {
      isAggregate: allAggregate,
      outputBindings: mergedBindings,
    };
  }

  private parseWithClause(
    ctes: Map<string, readonly OutputColumnBinding[]>,
    parentFrame: QueryFrame | null,
  ): void {
    this.next(); // WITH
    this.matchWord('RECURSIVE');

    while (this.pos < this.tokens.length) {
      const nameTok = this.next();
      if (!this.isIdentLike(nameTok)) break;
      const cteNameLower = nameTok!.value.toLowerCase();

      const explicitCols: string[] = [];
      if (this.matchPunct('(')) {
        while (this.pos < this.tokens.length && !this.isPunct(this.peek(), ')')) {
          const colTok = this.next();
          if (this.isIdentLike(colTok)) {
            explicitCols.push(colTok!.value);
          }
          if (!this.matchPunct(',')) break;
        }
        this.matchPunct(')');
      }

      if (!this.matchWord('AS')) break;
      this.matchWord('MATERIALIZED');
      if (this.isWord(this.peek(), 'NOT')) {
        this.next();
        this.matchWord('MATERIALIZED');
      }

      if (!this.matchPunct('(')) break;
      const cteQuery = this.parseQueryExpression(ctes, parentFrame, false);
      this.matchPunct(')');

      const bindings = cteQuery.outputBindings.map((binding, idx): OutputColumnBinding => {
        const overrideName = explicitCols[idx];
        return overrideName ? { ...binding, outputName: overrideName } : binding;
      });
      ctes.set(cteNameLower, bindings);

      if (!this.matchPunct(',')) break;
    }
  }

  private parseSelectOrParen(
    ctes: ReadonlyMap<string, readonly OutputColumnBinding[]>,
    parentFrame: QueryFrame | null,
    isTopLevel: boolean,
  ): QueryAnalysis {
    if (this.matchPunct('(')) {
      const inner = this.parseQueryExpression(ctes, parentFrame, isTopLevel);
      this.matchPunct(')');
      return inner;
    }
    return this.parseSelectStatement(ctes, parentFrame, isTopLevel);
  }

  private parseSelectStatement(
    ctes: ReadonlyMap<string, readonly OutputColumnBinding[]>,
    parentFrame: QueryFrame | null,
    isTopLevel: boolean,
  ): QueryAnalysis {
    if (!this.matchWord('SELECT')) {
      return { isAggregate: false, outputBindings: [] };
    }

    // Handle DISTINCT / ALL / DISTINCT ON (...)
    if (this.matchWord('DISTINCT')) {
      if (this.matchWord('ON') && this.matchPunct('(')) {
        this.skipBalancedParens();
      }
    } else {
      this.matchWord('ALL');
    }

    // MSSQL TOP n [PERCENT]
    if (this.matchWord('TOP')) {
      if (this.matchPunct('(')) {
        this.skipBalancedParens();
      } else {
        this.next();
      }
      this.matchWord('PERCENT');
    }

    // Capture raw token slices for SELECT items first so we can resolve columns against FROM scope.
    const rawSelectSlices: Array<{ start: number; end: number }> = [];
    let sliceStart = this.pos;
    let depth = 0;

    while (this.pos < this.tokens.length) {
      const tok = this.peek()!;
      if (tok.kind === 'punct' && tok.value === '(') {
        depth += 1;
        this.pos += 1;
        continue;
      }
      if (tok.kind === 'punct' && tok.value === ')') {
        if (depth === 0) break;
        depth -= 1;
        this.pos += 1;
        continue;
      }
      if (depth === 0) {
        if (tok.kind === 'punct' && tok.value === ',') {
          rawSelectSlices.push({ start: sliceStart, end: this.pos });
          this.pos += 1;
          sliceStart = this.pos;
          continue;
        }
        if (tok.kind === 'word' && CLAUSE_STOP_KEYWORDS.has(tok.upper)) {
          break;
        }
      }
      this.pos += 1;
    }
    if (this.pos > sliceStart) {
      rawSelectSlices.push({ start: sliceStart, end: this.pos });
    }

    const frame: QueryFrame = { sources: [], parent: parentFrame };

    // Parse FROM / JOIN before resolving SELECT column references.
    if (this.matchWord('FROM')) {
      this.parseFromClause(ctes, frame);
    }

    // Analyze each SELECT item against the populated FROM frame.
    const savedPos = this.pos;
    const selectItems: SelectItemAnalysis[] = rawSelectSlices.map((slice) => {
      const itemTokens = this.tokens.slice(slice.start, slice.end);
      return this.analyzeSelectItem(itemTokens, ctes, frame, isTopLevel);
    });
    this.pos = savedPos;

    const outputBindings: OutputColumnBinding[] = selectItems.map((item) => {
      const merged = mergeEffectiveEgress(item.referencedCols);
      return {
        outputName: item.outputName,
        effectiveMode: merged.effectiveMode,
        maskingRule: merged.maskingRule,
        sourceColumns: item.referencedCols,
      };
    });

    // Optional WHERE
    if (this.matchWord('WHERE')) {
      this.parseClauseExpressions(ctes, frame, outputBindings, false, false, false);
    }

    // Optional GROUP BY
    let hasGroupBy = false;
    if (this.matchWord('GROUP')) {
      this.matchWord('BY');
      hasGroupBy = true;
      this.parseGroupByClause(ctes, frame, outputBindings, isTopLevel);
    }

    // Optional HAVING
    if (this.matchWord('HAVING')) {
      this.parseClauseExpressions(ctes, frame, outputBindings, false, false, false);
    }

    // Optional WINDOW
    if (this.matchWord('WINDOW')) {
      this.parseClauseExpressions(ctes, frame, outputBindings, false, false, false);
    }

    // Optional QUALIFY
    if (this.matchWord('QUALIFY')) {
      this.parseClauseExpressions(ctes, frame, outputBindings, false, false, false);
    }

    // Optional ORDER BY
    if (this.matchWord('ORDER')) {
      this.matchWord('BY');
      this.parseClauseExpressions(ctes, frame, outputBindings, false, false, false);
    }

    this.skipTrailingLimitOffset(ctes, frame);

    const isAggregate =
      hasGroupBy ||
      (selectItems.length > 0 &&
        selectItems.every((item) => !item.hasUnaggregatedColumn) &&
        selectItems.some((item) => item.hasTopLevelAggregate));

    return {
      isAggregate,
      outputBindings,
    };
  }

  private parseFromClause(
    ctes: ReadonlyMap<string, readonly OutputColumnBinding[]>,
    frame: QueryFrame,
  ): void {
    while (this.pos < this.tokens.length) {
      const tok = this.peek();
      if (!tok) break;
      if (tok.kind === 'punct' && tok.value === ')') break;
      if (tok.kind === 'word' && CLAUSE_STOP_KEYWORDS.has(tok.upper)) break;

      if (this.matchPunct(',')) continue;
      if (tok.kind === 'word' && JOIN_KEYWORDS.has(tok.upper)) {
        if (tok.upper === 'ON' || tok.upper === 'USING') {
          this.next();
          if (tok.upper === 'USING' && this.matchPunct('(')) {
            this.skipBalancedParens();
          } else {
            this.parseJoinCondition(ctes, frame);
          }
          continue;
        }
        this.next();
        continue;
      }

      if (this.matchPunct('(')) {
        const nextTok = this.peek();
        if (this.isWord(nextTok, 'SELECT') || this.isWord(nextTok, 'WITH')) {
          const derived = this.parseQueryExpression(ctes, frame.parent, false);
          this.matchPunct(')');
          const alias = this.consumeOptionalAlias();
          const cols = new Map<string, readonly ColumnEgressRef[]>();
          for (const binding of derived.outputBindings) {
            if (binding.outputName) {
              cols.set(binding.outputName.toLowerCase(), binding.sourceColumns);
            }
          }
          frame.sources.push({
            aliasLower: (alias ?? '').toLowerCase(),
            schemaLower: null,
            tableLower: null,
            databaseLower: null,
            columns: cols,
          });
        } else {
          // Parenthesized join group
          this.parseFromClause(ctes, frame);
          this.matchPunct(')');
        }
        continue;
      }

      if (this.isIdentLike(tok)) {
        const parts: string[] = [this.next()!.value];
        while (this.matchPunct('.') && this.isIdentLike(this.peek())) {
          parts.push(this.next()!.value);
        }

        // Table-valued function call
        if (this.matchPunct('(')) {
          this.skipBalancedParens();
          this.consumeOptionalAlias();
          continue;
        }

        const alias = this.consumeOptionalAlias();
        const tableBinding = this.resolveTableSource(parts, alias, ctes);
        if (tableBinding) {
          frame.sources.push(tableBinding);
        }
        continue;
      }

      this.pos += 1;
    }
  }

  private parseJoinCondition(
    ctes: ReadonlyMap<string, readonly OutputColumnBinding[]>,
    frame: QueryFrame,
  ): void {
    const start = this.pos;
    let depth = 0;
    while (this.pos < this.tokens.length) {
      const tok = this.peek()!;
      if (tok.kind === 'punct' && tok.value === '(') {
        depth += 1;
        this.pos += 1;
        continue;
      }
      if (tok.kind === 'punct' && tok.value === ')') {
        if (depth === 0) break;
        depth -= 1;
        this.pos += 1;
        continue;
      }
      if (
        depth === 0 &&
        ((tok.kind === 'punct' && tok.value === ',') ||
          (tok.kind === 'word' &&
            (CLAUSE_STOP_KEYWORDS.has(tok.upper) ||
              (JOIN_KEYWORDS.has(tok.upper) && tok.upper !== 'ON' && tok.upper !== 'USING'))))
      ) {
        break;
      }
      this.pos += 1;
    }
    const exprTokens = this.tokens.slice(start, this.pos);
    this.analyzeExpressionTokens(exprTokens, ctes, frame, false, false);
  }

  private consumeOptionalAlias(): string | null {
    if (this.matchWord('AS')) {
      const tok = this.next();
      return this.isIdentLike(tok) ? tok!.value : null;
    }
    const nextTok = this.peek();
    if (
      nextTok &&
      ((nextTok.kind === 'ident') ||
        (nextTok.kind === 'word' && !ALIAS_FORBIDDEN_KEYWORDS.has(nextTok.upper)))
    ) {
      this.pos += 1;
      return nextTok.value;
    }
    return null;
  }

  private resolveTableSource(
    parts: readonly string[],
    alias: string | null,
    ctes: ReadonlyMap<string, readonly OutputColumnBinding[]>,
  ): SourceBinding | null {
    const lastPart = parts[parts.length - 1]!;
    const lastLower = lastPart.toLowerCase();

    if (parts.length === 1 && ctes.has(lastLower)) {
      const cteBindings = ctes.get(lastLower)!;
      const cols = new Map<string, readonly ColumnEgressRef[]>();
      for (const b of cteBindings) {
        if (b.outputName) {
          cols.set(b.outputName.toLowerCase(), b.sourceColumns);
        }
      }
      return {
        aliasLower: (alias ?? lastPart).toLowerCase(),
        schemaLower: null,
        tableLower: lastLower,
        databaseLower: null,
        columns: cols,
      };
    }

    let table: CatalogTableEgress | undefined;
    if (parts.length === 1) {
      const matches = this.index.byBareName.get(lastLower);
      if (matches && matches.length === 1) table = matches[0];
    } else if (parts.length === 2) {
      const key = `${parts[0]!.toLowerCase()}.${parts[1]!.toLowerCase()}`;
      const matches = this.index.bySchemaTable.get(key);
      if (matches && matches.length === 1) table = matches[0];
    } else if (parts.length >= 3) {
      const key = `${parts[parts.length - 3]!.toLowerCase()}.${parts[parts.length - 2]!.toLowerCase()}.${lastLower}`;
      table = this.index.byKey.get(key);
    }

    if (!table) return null;
    const cols = new Map<string, readonly ColumnEgressRef[]>();
    for (const [colKey, ref] of table.columns.entries()) {
      cols.set(colKey, [ref]);
    }
    return {
      aliasLower: (alias ?? lastPart).toLowerCase(),
      schemaLower: table.schemaLower,
      tableLower: table.tableLower,
      databaseLower: table.databaseLower,
      columns: cols,
    };
  }

  private analyzeSelectItem(
    rawTokens: readonly SqlToken[],
    ctes: ReadonlyMap<string, readonly OutputColumnBinding[]>,
    frame: QueryFrame,
    isTopLevel: boolean,
  ): SelectItemAnalysis {
    let exprEnd = rawTokens.length;
    let outputName: string | null = null;

    // Detect explicit `AS alias` or trailing implicit alias at depth 0
    let depth = 0;
    let asIndex = -1;
    for (let i = 0; i < rawTokens.length; i++) {
      const t = rawTokens[i]!;
      if (t.kind === 'punct' && t.value === '(') depth += 1;
      else if (t.kind === 'punct' && t.value === ')') depth = Math.max(0, depth - 1);
      else if (depth === 0 && t.kind === 'word' && t.upper === 'AS') {
        asIndex = i;
      }
    }

    if (asIndex >= 0 && asIndex === rawTokens.length - 2 && this.isIdentLike(rawTokens[rawTokens.length - 1])) {
      outputName = rawTokens[rawTokens.length - 1]!.value;
      exprEnd = asIndex;
    } else if (rawTokens.length >= 2) {
      const last = rawTokens[rawTokens.length - 1]!;
      const prev = rawTokens[rawTokens.length - 2]!;
      if (
        (last.kind === 'ident' ||
          (last.kind === 'word' && !ALIAS_FORBIDDEN_KEYWORDS.has(last.upper))) &&
        !(prev.kind === 'cast') &&
        !(prev.kind === 'punct' && (prev.value === '.' || prev.value === '+' || prev.value === '-' || prev.value === '*' || prev.value === '/')) &&
        !(prev.kind === 'word' && (prev.upper === 'AND' || prev.upper === 'OR' || prev.upper === 'IS' || prev.upper === 'NOT' || prev.upper === 'CASE' || prev.upper === 'WHEN' || prev.upper === 'THEN' || prev.upper === 'ELSE' || prev.upper === 'DISTINCT' || prev.upper === 'END' || prev.upper === 'ASC' || prev.upper === 'DESC'))
      ) {
        // Avoid misreading `CASE ... END` or `CAST(x AS int)` as having an implicit alias
        if (!(last.kind === 'word' && (last.upper === 'END' || last.upper === 'ASC' || last.upper === 'DESC'))) {
          outputName = last.value;
          exprEnd = rawTokens.length - 1;
        }
      }
    }

    const exprTokens = rawTokens.slice(0, exprEnd);

    if (!outputName && exprTokens.length > 0) {
      const last = exprTokens[exprTokens.length - 1]!;
      if (this.isIdentLike(last)) {
        // Single identifier or qualified col `t.col`
        const isPureIdentChain = exprTokens.every((t, idx) =>
          idx % 2 === 0 ? this.isIdentLike(t) : t.kind === 'punct' && t.value === '.',
        );
        if (isPureIdentChain) {
          outputName = last.value;
        }
      }
    }

    const analysis = this.analyzeExpressionTokens(exprTokens, ctes, frame, false, false);
    if (isTopLevel && this.dataSourcePolicy === 'controlled_aggregate') {
      this.recordBlocked(analysis.referencedCols, 'blocked_in_select');
    }

    return {
      ...analysis,
      outputName,
    };
  }

  private parseGroupByClause(
    ctes: ReadonlyMap<string, readonly OutputColumnBinding[]>,
    frame: QueryFrame,
    outputBindings: readonly OutputColumnBinding[],
    _isTopLevel: boolean,
  ): void {
    // Support GROUP BY ROLLUP/CUBE/GROUPING SETS simply by scanning items
    const items = this.readCommaSeparatedClauseItems();
    for (const itemTokens of items) {
      if (itemTokens.length === 0) continue;

      // Ordinal reference: GROUP BY 1
      if (itemTokens.length === 1 && itemTokens[0]!.kind === 'number') {
        const ordinal = Number.parseInt(itemTokens[0]!.value, 10);
        if (Number.isInteger(ordinal) && ordinal >= 1 && ordinal <= outputBindings.length) {
          const target = outputBindings[ordinal - 1]!;
          if (this.dataSourcePolicy === 'controlled_aggregate') {
            this.recordBlocked(target.sourceColumns, 'blocked_in_group_by');
          }
          continue;
        }
      }

      // Output alias reference: GROUP BY p
      if (itemTokens.length === 1 && this.isIdentLike(itemTokens[0])) {
        const lower = itemTokens[0]!.value.toLowerCase();
        const aliasTarget = outputBindings.find(
          (b) => b.outputName && b.outputName.toLowerCase() === lower,
        );
        if (aliasTarget && this.dataSourcePolicy === 'controlled_aggregate') {
          this.recordBlocked(aliasTarget.sourceColumns, 'blocked_in_group_by');
        }
      }

      const analysis = this.analyzeExpressionTokens(itemTokens, ctes, frame, false, false);
      if (this.dataSourcePolicy === 'controlled_aggregate') {
        this.recordBlocked(analysis.referencedCols, 'blocked_in_group_by');
      }
    }
  }

  private parseClauseExpressions(
    ctes: ReadonlyMap<string, readonly OutputColumnBinding[]>,
    frame: QueryFrame | null,
    _outputBindings: readonly OutputColumnBinding[],
    _insideAgg: boolean,
    _insideMinMax: boolean,
    _isTopLevel: boolean,
  ): void {
    const start = this.pos;
    let depth = 0;
    while (this.pos < this.tokens.length) {
      const tok = this.peek()!;
      if (tok.kind === 'punct' && tok.value === '(') {
        depth += 1;
        this.pos += 1;
        continue;
      }
      if (tok.kind === 'punct' && tok.value === ')') {
        if (depth === 0) break;
        depth -= 1;
        this.pos += 1;
        continue;
      }
      if (depth === 0 && tok.kind === 'word' && CLAUSE_STOP_KEYWORDS.has(tok.upper)) {
        break;
      }
      this.pos += 1;
    }
    const exprTokens = this.tokens.slice(start, this.pos);
    if (frame) {
      this.analyzeExpressionTokens(exprTokens, ctes, frame, false, false);
    }
  }

  private readCommaSeparatedClauseItems(): SqlToken[][] {
    const items: SqlToken[][] = [];
    let current: SqlToken[] = [];
    let depth = 0;
    while (this.pos < this.tokens.length) {
      const tok = this.peek()!;
      if (tok.kind === 'punct' && tok.value === '(') {
        depth += 1;
        current.push(tok);
        this.pos += 1;
        continue;
      }
      if (tok.kind === 'punct' && tok.value === ')') {
        if (depth === 0) break;
        depth -= 1;
        current.push(tok);
        this.pos += 1;
        continue;
      }
      if (depth === 0 && tok.kind === 'punct' && tok.value === ',') {
        items.push(current);
        current = [];
        this.pos += 1;
        continue;
      }
      if (depth === 0 && tok.kind === 'word' && CLAUSE_STOP_KEYWORDS.has(tok.upper)) {
        break;
      }
      current.push(tok);
      this.pos += 1;
    }
    if (current.length > 0) items.push(current);
    return items;
  }

  private analyzeExpressionTokens(
    tokens: readonly SqlToken[],
    ctes: ReadonlyMap<string, readonly OutputColumnBinding[]>,
    frame: QueryFrame,
    insideAggregate: boolean,
    insideMinMax: boolean,
  ): ExprAnalysis {
    let hasTopLevelAggregate = false;
    let hasUnaggregatedColumn = false;
    const referencedCols: ColumnEgressRef[] = [];

    let i = 0;
    while (i < tokens.length) {
      const tok = tokens[i]!;

      // Nested subquery: (SELECT ...) or (WITH ...)
      if (tok.kind === 'punct' && tok.value === '(') {
        const endIdx = findMatchingParen(tokens, i);
        const innerTokens = tokens.slice(i + 1, endIdx);
        const firstInner = innerTokens[0];
        if (
          firstInner &&
          firstInner.kind === 'word' &&
          (firstInner.upper === 'SELECT' || firstInner.upper === 'WITH')
        ) {
          const subAnalyzer = new EgressAnalyzer(innerTokens, this.index, this.dataSourcePolicy);
          const subRes = subAnalyzer.parseQueryExpression(ctes, frame, false);
          for (const col of subAnalyzer.blockedColumns) {
            this.blockedColumns.add(col);
          }
          for (const reason of subAnalyzer.blockedReasons) {
            this.blockedReasons.add(reason);
          }
          for (const binding of subRes.outputBindings) {
            referencedCols.push(...binding.sourceColumns);
            if (insideMinMax && this.dataSourcePolicy === 'controlled_aggregate') {
              this.recordBlocked(binding.sourceColumns, 'blocked_in_minmax');
            }
          }
          if (!insideAggregate) {
            hasUnaggregatedColumn = true;
          }
          i = endIdx + 1;
          continue;
        }
        const innerRes = this.analyzeExpressionTokens(
          innerTokens,
          ctes,
          frame,
          insideAggregate,
          insideMinMax,
        );
        if (!insideAggregate && innerRes.hasTopLevelAggregate) {
          hasTopLevelAggregate = true;
        }
        if (innerRes.hasUnaggregatedColumn) {
          hasUnaggregatedColumn = true;
        }
        referencedCols.push(...innerRes.referencedCols);
        i = endIdx + 1;
        continue;
      }

      // Skip CAST(expr AS type): analyze only expr before AS
      if (tok.kind === 'word' && tok.upper === 'CAST' && tokens[i + 1]?.value === '(') {
        const endIdx = findMatchingParen(tokens, i + 1);
        const innerTokens = tokens.slice(i + 2, endIdx);
        let d = 0;
        let asIdx = innerTokens.length;
        for (let k = 0; k < innerTokens.length; k++) {
          const kt = innerTokens[k]!;
          if (kt.kind === 'punct' && kt.value === '(') d += 1;
          else if (kt.kind === 'punct' && kt.value === ')') d = Math.max(0, d - 1);
          else if (d === 0 && kt.kind === 'word' && kt.upper === 'AS') {
            asIdx = k;
            break;
          }
        }
        const innerRes = this.analyzeExpressionTokens(
          innerTokens.slice(0, asIdx),
          ctes,
          frame,
          insideAggregate,
          insideMinMax,
        );
        if (!insideAggregate && innerRes.hasTopLevelAggregate) {
          hasTopLevelAggregate = true;
        }
        if (innerRes.hasUnaggregatedColumn) {
          hasUnaggregatedColumn = true;
        }
        referencedCols.push(...innerRes.referencedCols);
        i = endIdx + 1;
        continue;
      }

      // Skip PostgreSQL ::type casts
      if (tok.kind === 'cast') {
        i += 2;
        continue;
      }

      // Skip DATE_PART / EXTRACT unit keyword? Handled cleanly because unknown bare words resolve to null.
      // Function call: WORD(...)
      if (tok.kind === 'word' && tokens[i + 1]?.kind === 'punct' && tokens[i + 1]?.value === '(') {
        const fnUpper = tok.upper;
        const endIdx = findMatchingParen(tokens, i + 1);
        const argTokens = tokens.slice(i + 2, endIdx);

        // Check for optional FILTER (WHERE ...) or OVER (...)
        let afterIdx = endIdx + 1;
        let isWindowCall = false;
        if (
          tokens[afterIdx]?.kind === 'word' &&
          tokens[afterIdx]?.upper === 'FILTER' &&
          tokens[afterIdx + 1]?.value === '('
        ) {
          const filterEnd = findMatchingParen(tokens, afterIdx + 1);
          const filterRes = this.analyzeExpressionTokens(
            tokens.slice(afterIdx + 2, filterEnd),
            ctes,
            frame,
            true,
            insideMinMax,
          );
          referencedCols.push(...filterRes.referencedCols);
          afterIdx = filterEnd + 1;
        }
        if (tokens[afterIdx]?.kind === 'word' && tokens[afterIdx]?.upper === 'OVER') {
          isWindowCall = true;
          if (tokens[afterIdx + 1]?.value === '(') {
            const overEnd = findMatchingParen(tokens, afterIdx + 1);
            const overRes = this.analyzeExpressionTokens(
              tokens.slice(afterIdx + 2, overEnd),
              ctes,
              frame,
              insideAggregate,
              insideMinMax,
            );
            referencedCols.push(...overRes.referencedCols);
            afterIdx = overEnd + 1;
          } else {
            afterIdx += 2;
          }
        }

        const isAggFn = AGGREGATE_FUNCTIONS.has(fnUpper) && !isWindowCall;
        const isMinMaxFn = MINMAX_FUNCTIONS.has(fnUpper);
        const firstArg = argTokens[0];
        const argRes: ExprAnalysis =
          firstArg &&
          firstArg.kind === 'word' &&
          (firstArg.upper === 'SELECT' || firstArg.upper === 'WITH')
            ? (() => {
                const subAnalyzer = new EgressAnalyzer(argTokens, this.index, this.dataSourcePolicy);
                const subRes = subAnalyzer.parseQueryExpression(ctes, frame, false);
                for (const col of subAnalyzer.blockedColumns) {
                  this.blockedColumns.add(col);
                }
                for (const reason of subAnalyzer.blockedReasons) {
                  this.blockedReasons.add(reason);
                }
                const subRefs: ColumnEgressRef[] = [];
                for (const binding of subRes.outputBindings) {
                  subRefs.push(...binding.sourceColumns);
                }
                return {
                  hasTopLevelAggregate: false,
                  hasUnaggregatedColumn: !(insideAggregate || isAggFn),
                  referencedCols: subRefs,
                };
              })()
            : this.analyzeExpressionTokens(
                argTokens,
                ctes,
                frame,
                insideAggregate || isAggFn,
                insideMinMax || isMinMaxFn,
              );

        if (isMinMaxFn && this.dataSourcePolicy === 'controlled_aggregate') {
          this.recordBlocked(argRes.referencedCols, 'blocked_in_minmax');
        }

        if (isAggFn) {
          if (!insideAggregate) hasTopLevelAggregate = true;
        } else if (isWindowCall && !insideAggregate && argRes.referencedCols.length > 0) {
          hasUnaggregatedColumn = true;
        } else if (!insideAggregate && argRes.hasUnaggregatedColumn) {
          hasUnaggregatedColumn = true;
        } else if (!insideAggregate && argRes.hasTopLevelAggregate) {
          hasTopLevelAggregate = true;
        }

        referencedCols.push(...argRes.referencedCols);
        i = afterIdx;
        continue;
      }

      // Skip literals, params, punctuation, stars
      if (
        tok.kind === 'string' ||
        tok.kind === 'number' ||
        tok.kind === 'param' ||
        tok.kind === 'punct' ||
        tok.kind === 'star'
      ) {
        i += 1;
        continue;
      }

      // Skip SQL literal/keyword words (when not quoted identifiers)
      if (tok.kind === 'word' && (SQL_LITERAL_KEYWORDS.has(tok.upper) || isNonColumnKeyword(tok.upper))) {
        i += 1;
        continue;
      }

      // Qualified or unqualified column reference
      if (this.isIdentLike(tok)) {
        const parts: string[] = [tok.value];
        let j = i + 1;
        while (
          j + 1 < tokens.length &&
          tokens[j]?.kind === 'punct' &&
          tokens[j]?.value === '.' &&
          this.isIdentLike(tokens[j + 1])
        ) {
          parts.push(tokens[j + 1]!.value);
          j += 2;
        }

        const resolvedRefs = this.resolveColumnRefs(parts, frame);
        if (resolvedRefs.length > 0) {
          referencedCols.push(...resolvedRefs);
          if (insideMinMax && this.dataSourcePolicy === 'controlled_aggregate') {
            this.recordBlocked(resolvedRefs, 'blocked_in_minmax');
          }
          if (!insideAggregate) {
            hasUnaggregatedColumn = true;
          }
        }
        i = j;
        continue;
      }

      i += 1;
    }

    return {
      hasTopLevelAggregate,
      hasUnaggregatedColumn,
      referencedCols,
    };
  }

  private resolveColumnRefs(parts: readonly string[], startFrame: QueryFrame): ColumnEgressRef[] {
    const colLower = parts[parts.length - 1]!.toLowerCase();
    const qualifiers = parts.slice(0, -1).map((p) => p.toLowerCase());

    let frame: QueryFrame | null = startFrame;
    while (frame !== null) {
      if (qualifiers.length > 0) {
        const matches = frame.sources.filter((src) => {
          if (qualifiers.length === 1) return src.aliasLower === qualifiers[0];
          if (qualifiers.length === 2) {
            return src.schemaLower === qualifiers[0] && src.tableLower === qualifiers[1];
          }
          return (
            src.databaseLower === qualifiers[0] &&
            src.schemaLower === qualifiers[1] &&
            src.tableLower === qualifiers[2]
          );
        });
        for (const src of matches) {
          const refs = src.columns.get(colLower);
          if (refs && refs.length > 0) return [...refs];
        }
      } else {
        const collected: ColumnEgressRef[] = [];
        for (const src of frame.sources) {
          const refs = src.columns.get(colLower);
          if (refs && refs.length > 0) collected.push(...refs);
        }
        if (collected.length > 0) return collected;
      }
      frame = frame.parent;
    }

    return [];
  }

  private skipBalancedParens(): void {
    let depth = 1;
    while (this.pos < this.tokens.length && depth > 0) {
      const tok = this.next()!;
      if (tok.kind === 'punct' && tok.value === '(') depth += 1;
      else if (tok.kind === 'punct' && tok.value === ')') depth -= 1;
    }
  }

  private skipTrailingLimitOffset(
    ctes: ReadonlyMap<string, readonly OutputColumnBinding[]>,
    frame: QueryFrame | null,
  ): void {
    while (this.pos < this.tokens.length) {
      const tok = this.peek();
      if (!tok) break;
      if (tok.kind === 'word' && (tok.upper === 'LIMIT' || tok.upper === 'OFFSET' || tok.upper === 'FETCH')) {
        this.next();
        this.parseClauseExpressions(ctes, frame, [], false, false, false);
        continue;
      }
      break;
    }
  }
}

function findMatchingParen(tokens: readonly SqlToken[], openIndex: number): number {
  let depth = 0;
  for (let i = openIndex; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (t.kind === 'punct' && t.value === '(') depth += 1;
    else if (t.kind === 'punct' && t.value === ')') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return tokens.length - 1;
}

const EXPRESSION_KEYWORDS = new Set([
  'CASE',
  'WHEN',
  'THEN',
  'ELSE',
  'END',
  'AND',
  'OR',
  'NOT',
  'IS',
  'IN',
  'LIKE',
  'ILIKE',
  'BETWEEN',
  'EXISTS',
  'DISTINCT',
  'ALL',
  'ANY',
  'SOME',
  'ASC',
  'DESC',
  'NULLS',
  'FIRST',
  'LAST',
  'ROWS',
  'RANGE',
  'GROUPS',
  'PRECEDING',
  'FOLLOWING',
  'CURRENT',
  'ROW',
  'UNBOUNDED',
  'INTERVAL',
  'ESCAPE',
  'COLLATE',
  'AT',
  'TIME',
  'ZONE',
  'FILTER',
  'OVER',
  'PARTITION',
  'ORDER',
  'BY',
  'WHERE',
  'NEXT',
  'ONLY',
  'TIES',
  'SIMILAR',
  'TO',
  'UNKNOWN',
]);

function isNonColumnKeyword(upper: string): boolean {
  return EXPRESSION_KEYWORDS.has(upper);
}

/**
 * Statically analyzes a read-only SQL query for M4 Egress Gate enforcement:
 * - Detects whether the top-level query is a valid aggregate (GROUP BY or all-aggregate outputs).
 * - Blocks `block_egress` columns in SELECT projection, GROUP BY (incl. ordinal/alias), and MIN/MAX
 *   under `controlled_aggregate` (including through CTEs and derived tables).
 * - Computes output column bindings (effective egress mode + masking rule) for both
 *   `controlled_aggregate` and `controlled_detail`.
 */
export function analyzeSqlForEgress(input: AnalyzeSqlForEgressInput): SqlEgressAnalysisResult {
  try {
    const tokens = tokenizeSql(input.dialect, input.sql);
    const index = buildCatalogEgressIndex(input);
    const analyzer = new EgressAnalyzer(tokens, index, input.dataSourcePolicy);
    return analyzer.analyze();
  } catch (error) {
    return {
      ok: false,
      isTopLevelAggregate: false,
      outputBindings: [],
      blockedAggregateColumns: [],
      blockedAggregateReasons: [],
      errorMessage:
        error instanceof Error ? error.message : 'SQL query could not be analyzed for egress policy',
    };
  }
}
