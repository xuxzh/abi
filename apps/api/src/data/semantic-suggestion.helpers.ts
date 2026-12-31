import {
  AiSemanticSuggestionPayloadSchema,
  type AiSuggestedColumn,
  type AiSuggestedRelation,
  type AiSuggestedTable,
  type AiSuggestedTerm,
  type ApprovedScopeColumnRef,
  type DataSourceDialect,
  type LogicalColumnType,
  type SemanticCatalogManageResponse,
  type SemanticTableRef,
  type SnapshotTable,
} from '@abi/shared';

export interface ApprovedColumnMetadata {
  readonly column: string;
  readonly logicalType: LogicalColumnType;
}

export interface ApprovedTableMetadata {
  readonly database: string;
  readonly schema: string;
  readonly table: string;
  readonly columns: readonly ApprovedColumnMetadata[];
}

export interface ValidatedSemanticSuggestions {
  readonly tables: AiSuggestedTable[];
  readonly columns: AiSuggestedColumn[];
  readonly relations: AiSuggestedRelation[];
  readonly terms: AiSuggestedTerm[];
  readonly rejectedOutOfScopeCount: number;
}

function tableKey(ref: { database: string; schema: string; table: string }): string {
  return JSON.stringify([ref.database, ref.schema, ref.table]);
}

function columnKey(ref: {
  database: string;
  schema: string;
  table: string;
  column: string;
}): string {
  return JSON.stringify([ref.database, ref.schema, ref.table, ref.column]);
}

function relationKey(rel: {
  source: { database: string; schema: string; table: string; column: string };
  target: { database: string; schema: string; table: string; column: string };
}): string {
  return JSON.stringify([columnKey(rel.source), columnKey(rel.target)]);
}

/**
 * Projects strictly Approved Scope metadata (table/column names + logical types)
 * from the platform-stored schema snapshot. Never queries business databases and
 * never emits unapproved tables or columns.
 */
export function projectApprovedTableMetadata(
  snapshotTables: readonly SnapshotTable[],
  approvedRefs: readonly ApprovedScopeColumnRef[],
  requestedTables?: readonly SemanticTableRef[],
): ApprovedTableMetadata[] {
  const approvedSet = new Set(approvedRefs.map(columnKey));
  const requestedSet =
    requestedTables && requestedTables.length > 0
      ? new Set(requestedTables.map(tableKey))
      : null;

  const result: ApprovedTableMetadata[] = [];
  for (const table of snapshotTables) {
    const tKey = tableKey({
      database: table.database,
      schema: table.schema,
      table: table.name,
    });
    if (requestedSet && !requestedSet.has(tKey)) {
      continue;
    }

    const columns: ApprovedColumnMetadata[] = [];
    for (const col of table.columns) {
      const cKey = columnKey({
        database: table.database,
        schema: table.schema,
        table: table.name,
        column: col.name,
      });
      if (approvedSet.has(cKey)) {
        columns.push({
          column: col.name,
          logicalType: col.logicalType ?? 'unknown',
        });
      }
    }

    if (columns.length > 0) {
      result.push({
        database: table.database,
        schema: table.schema,
        table: table.name,
        columns,
      });
    }
  }

  return result;
}

/**
 * Builds the model prompt strictly from Approved Scope metadata and healthy confirmed semantics.
 * Draft entries, drifted/unapproved-ref entries, and raw missingRefs/unapprovedRefs are excluded.
 */
export function buildSemanticSuggestionPrompts(input: {
  readonly dialect: DataSourceDialect;
  readonly approvedTables: readonly ApprovedTableMetadata[];
  readonly existingCatalog: SemanticCatalogManageResponse;
}): { systemPrompt: string; userPrompt: string } {
  const allowedTableKeys = new Set(input.approvedTables.map(tableKey));
  const allowedColumnKeys = new Set<string>();
  for (const t of input.approvedTables) {
    for (const c of t.columns) {
      allowedColumnKeys.add(
        columnKey({
          database: t.database,
          schema: t.schema,
          table: t.table,
          column: c.column,
        }),
      );
    }
  }

  const confirmedTables = input.existingCatalog.tables
    .filter(
      (t) =>
        t.status === 'confirmed' &&
        t.driftStatus === 'healthy' &&
        allowedTableKeys.has(tableKey(t)),
    )
    .map((t) => ({
      database: t.database,
      schema: t.schema,
      table: t.table,
      displayName: t.displayName,
      description: t.description,
      aliases: t.aliases,
    }));

  const confirmedColumns = input.existingCatalog.columns
    .filter(
      (c) =>
        c.status === 'confirmed' &&
        c.driftStatus === 'healthy' &&
        allowedColumnKeys.has(columnKey(c)),
    )
    .map((c) => ({
      database: c.database,
      schema: c.schema,
      table: c.table,
      column: c.column,
      displayName: c.displayName,
      description: c.description,
      aliases: c.aliases,
      semanticRole: c.semanticRole,
      unit: c.unit,
      enumValues: c.enumValues,
    }));

  const confirmedRelations = input.existingCatalog.relations
    .filter(
      (r) =>
        r.status === 'confirmed' &&
        r.driftStatus === 'healthy' &&
        allowedColumnKeys.has(columnKey(r.source)) &&
        allowedColumnKeys.has(columnKey(r.target)),
    )
    .map((r) => ({
      source: r.source,
      target: r.target,
      joinType: r.joinType,
      cardinality: r.cardinality,
      description: r.description,
    }));

  const confirmedTerms = input.existingCatalog.terms
    .filter(
      (term) =>
        term.status === 'confirmed' &&
        term.driftStatus === 'healthy' &&
        term.referencedColumns.every((ref) => allowedColumnKeys.has(columnKey(ref))),
    )
    .map((term) => ({
      kind: term.kind,
      code: term.code,
      name: term.name,
      aliases: term.aliases,
      definition: term.definition,
      filterSql: term.filterSql,
      aggregationSql: term.aggregationSql,
      referencedColumns: term.referencedColumns,
      unit: term.unit,
      currencyNote: term.currencyNote,
    }));

  const systemPrompt = [
    'You are a BI semantic modeling assistant.',
    'Generate draft business semantic suggestions strictly from the provided Approved Scope metadata (table names, column names, logical types) and existing confirmed semantics.',
    'Rules:',
    '1. Return ONLY a single valid JSON object matching the required schema (no prose outside JSON).',
    '2. Reference ONLY tables and columns listed in approvedTables. Never invent or guess unapproved columns.',
    '3. Do NOT repeat or overwrite entries that already exist in confirmedSemantics.',
    '4. For terms/metrics, code must match ^[a-z][a-z0-9_]*$ and every column in referencedColumns must exist in approvedTables.',
    '5. Never fabricate sample business row values.',
    'JSON schema:',
    '{',
    '  "tables": [{ "database": string, "schema": string, "table": string, "displayName": string, "description": string, "aliases": string[] }],',
    '  "columns": [{ "database": string, "schema": string, "table": string, "column": string, "displayName": string, "description": string, "aliases": string[], "semanticRole": "dimension"|"measure"|"time"|"identifier"|"currency"|"status"|"attribute"|null, "unit": string|null, "enumValues": [{ "value": string, "label": string }] }],',
    '  "relations": [{ "source": { "database", "schema", "table", "column" }, "target": { "database", "schema", "table", "column" }, "joinType": "inner"|"left"|"right"|"full", "cardinality": "one_to_one"|"one_to_many"|"many_to_one"|"many_to_many", "description": string }],',
    '  "terms": [{ "kind": "term"|"metric", "code": string, "name": string, "aliases": string[], "definition": string, "filterSql": string|null, "aggregationSql": string|null, "referencedColumns": [{ "database", "schema", "table", "column" }], "unit": string|null, "currencyNote": string|null }]',
    '}',
  ].join('\n');

  const userPrompt = JSON.stringify(
    {
      dialect: input.dialect,
      approvedTables: input.approvedTables,
      confirmedSemantics: {
        tables: confirmedTables,
        columns: confirmedColumns,
        relations: confirmedRelations,
        terms: confirmedTerms,
      },
    },
    null,
    2,
  );

  return { systemPrompt, userPrompt };
}

function extractJsonObjectText(rawText: string): string {
  const trimmed = rawText.trim();
  if (!trimmed) {
    throw new Error('Model returned empty output instead of JSON.');
  }

  const fenceMatch = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  if (fenceMatch?.[1]) {
    return fenceMatch[1].trim();
  }

  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    return trimmed.slice(firstBrace, lastBrace + 1);
  }

  throw new Error('Model output does not contain a valid JSON object.');
}

/**
 * Parses model text as structured semantic suggestions, validates against Zod contracts,
 * rejects any reference outside Approved Scope, and deduplicates entries within the batch.
 */
export function parseAndValidateSemanticSuggestionOutput(
  rawText: string,
  approvedTables: readonly ApprovedTableMetadata[],
): ValidatedSemanticSuggestions {
  const jsonText = extractJsonObjectText(rawText);
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(jsonText);
  } catch {
    throw new Error('Model output is not valid JSON.');
  }

  const payload = AiSemanticSuggestionPayloadSchema.parse(parsedJson);

  const allowedTableKeys = new Set(approvedTables.map(tableKey));
  const allowedColumnKeys = new Set<string>();
  for (const t of approvedTables) {
    for (const c of t.columns) {
      allowedColumnKeys.add(
        columnKey({
          database: t.database,
          schema: t.schema,
          table: t.table,
          column: c.column,
        }),
      );
    }
  }

  let rejectedOutOfScopeCount = 0;

  const tables: AiSuggestedTable[] = [];
  const seenTables = new Set<string>();
  for (const item of payload.tables) {
    const key = tableKey(item);
    if (!allowedTableKeys.has(key)) {
      rejectedOutOfScopeCount += 1;
      continue;
    }
    if (seenTables.has(key)) continue;
    seenTables.add(key);
    tables.push(item);
  }

  const columns: AiSuggestedColumn[] = [];
  const seenColumns = new Set<string>();
  for (const item of payload.columns) {
    const key = columnKey(item);
    if (!allowedColumnKeys.has(key)) {
      rejectedOutOfScopeCount += 1;
      continue;
    }
    if (seenColumns.has(key)) continue;
    seenColumns.add(key);
    columns.push(item);
  }

  const relations: AiSuggestedRelation[] = [];
  const seenRelations = new Set<string>();
  for (const item of payload.relations) {
    if (
      !allowedColumnKeys.has(columnKey(item.source)) ||
      !allowedColumnKeys.has(columnKey(item.target))
    ) {
      rejectedOutOfScopeCount += 1;
      continue;
    }
    const key = relationKey(item);
    if (seenRelations.has(key)) continue;
    seenRelations.add(key);
    relations.push(item);
  }

  const terms: AiSuggestedTerm[] = [];
  const seenTermCodes = new Set<string>();
  for (const item of payload.terms) {
    const allRefsApproved = item.referencedColumns.every((ref) =>
      allowedColumnKeys.has(columnKey(ref)),
    );
    if (!allRefsApproved) {
      rejectedOutOfScopeCount += 1;
      continue;
    }
    if (seenTermCodes.has(item.code)) continue;
    seenTermCodes.add(item.code);
    terms.push(item);
  }

  return {
    tables,
    columns,
    relations,
    terms,
    rejectedOutOfScopeCount,
  };
}
