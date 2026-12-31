import type {
  ApprovedScopeColumnRef,
  ConfirmedSemanticCatalogResponse,
  ConfirmedSemanticColumn,
  ConfirmedSemanticRelation,
  ConfirmedSemanticTable,
  ConfirmedSemanticTerm,
  ConsumerSemanticDriftWarning,
  ManageSemanticDriftWarning,
  SemanticCatalogManageResponse,
  SemanticColumnEntry,
  SemanticColumnEnumValue,
  SemanticColumnRef,
  SemanticColumnRole,
  SemanticDriftReason,
  SemanticDriftStatus,
  SemanticEntryStatus,
  SemanticRelationCardinality,
  SemanticRelationEntry,
  SemanticRelationJoinType,
  SemanticSourceOrigin,
  SemanticTableEntry,
  SemanticTableRef,
  SemanticTermEntry,
  SemanticTermKind,
  SnapshotTable,
} from '@abi/shared';
import { scopeRefKey, snapshotTableKey } from './data-source-schema.service.js';

export interface RawSemanticAuditFields {
  readonly id: string;
  readonly dataSourceId: string;
  readonly status: SemanticEntryStatus;
  readonly sourceOrigin: SemanticSourceOrigin;
  readonly confirmedBy: string | null;
  readonly confirmedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface RawSemanticTableRecord extends RawSemanticAuditFields {
  readonly database: string;
  readonly schema: string;
  readonly table: string;
  readonly displayName: string;
  readonly description: string;
  readonly aliases: readonly string[];
}

export interface RawSemanticColumnRecord extends RawSemanticAuditFields {
  readonly database: string;
  readonly schema: string;
  readonly table: string;
  readonly column: string;
  readonly displayName: string;
  readonly description: string;
  readonly aliases: readonly string[];
  readonly semanticRole: SemanticColumnRole | null;
  readonly unit: string | null;
  readonly enumValues: readonly SemanticColumnEnumValue[];
}

export interface RawSemanticRelationRecord extends RawSemanticAuditFields {
  readonly source: SemanticColumnRef;
  readonly target: SemanticColumnRef;
  readonly joinType: SemanticRelationJoinType;
  readonly cardinality: SemanticRelationCardinality;
  readonly description: string;
}

export interface RawSemanticTermRecord extends RawSemanticAuditFields {
  readonly kind: SemanticTermKind;
  readonly code: string;
  readonly name: string;
  readonly aliases: readonly string[];
  readonly definition: string;
  readonly filterSql: string | null;
  readonly aggregationSql: string | null;
  readonly referencedColumns: readonly SemanticColumnRef[];
  readonly unit: string | null;
  readonly currencyNote: string | null;
}

export interface RawSemanticCatalogInput {
  readonly dataSourceId: string;
  readonly tables: readonly RawSemanticTableRecord[];
  readonly columns: readonly RawSemanticColumnRecord[];
  readonly relations: readonly RawSemanticRelationRecord[];
  readonly terms: readonly RawSemanticTermRecord[];
}

interface DriftIndex {
  readonly snapshotMissing: boolean;
  readonly snapshotTables: Map<string, Set<string>>;
  readonly approvedTableKeys: Set<string>;
  readonly approvedColumnKeys: Set<string>;
}

interface EvaluatedDrift<T> {
  readonly driftStatus: SemanticDriftStatus;
  readonly reason: SemanticDriftReason | null;
  readonly missingRefs: T[];
  readonly unapprovedRefs: T[];
}

function buildDriftIndex(
  snapshotTables: readonly SnapshotTable[] | null,
  approvedRefs: readonly ApprovedScopeColumnRef[],
): DriftIndex {
  const snapshotMap = new Map<string, Set<string>>();
  if (snapshotTables) {
    for (const table of snapshotTables) {
      snapshotMap.set(
        snapshotTableKey(table.database, table.schema, table.name),
        new Set(table.columns.map((col) => col.name)),
      );
    }
  }

  const approvedTableKeys = new Set<string>();
  const approvedColumnKeys = new Set<string>();
  for (const ref of approvedRefs) {
    approvedTableKeys.add(snapshotTableKey(ref.database, ref.schema, ref.table));
    approvedColumnKeys.add(scopeRefKey(ref));
  }

  return {
    snapshotMissing: snapshotTables === null,
    snapshotTables: snapshotMap,
    approvedTableKeys,
    approvedColumnKeys,
  };
}

function formatTableRef(ref: SemanticTableRef): string {
  return `${ref.database}.${ref.schema}.${ref.table}`;
}

function formatColumnRef(ref: SemanticColumnRef): string {
  return `${ref.database}.${ref.schema}.${ref.table}.${ref.column}`;
}

function evaluateTableDrift(ref: SemanticTableRef, idx: DriftIndex): EvaluatedDrift<SemanticTableRef> {
  if (idx.snapshotMissing) {
    return {
      driftStatus: 'drifted_ref',
      reason: 'snapshot_missing',
      missingRefs: [ref],
      unapprovedRefs: [],
    };
  }
  const tKey = snapshotTableKey(ref.database, ref.schema, ref.table);
  if (!idx.snapshotTables.has(tKey)) {
    return {
      driftStatus: 'drifted_ref',
      reason: 'referenced_table_missing',
      missingRefs: [ref],
      unapprovedRefs: [],
    };
  }
  if (!idx.approvedTableKeys.has(tKey)) {
    return {
      driftStatus: 'unapproved_ref',
      reason: 'referenced_table_unapproved',
      missingRefs: [],
      unapprovedRefs: [ref],
    };
  }
  return {
    driftStatus: 'healthy',
    reason: null,
    missingRefs: [],
    unapprovedRefs: [],
  };
}

function evaluateColumnsDrift(
  refs: readonly SemanticColumnRef[],
  idx: DriftIndex,
): EvaluatedDrift<SemanticColumnRef> {
  if (refs.length === 0) {
    return {
      driftStatus: 'healthy',
      reason: null,
      missingRefs: [],
      unapprovedRefs: [],
    };
  }
  if (idx.snapshotMissing) {
    return {
      driftStatus: 'drifted_ref',
      reason: 'snapshot_missing',
      missingRefs: [...refs],
      unapprovedRefs: [],
    };
  }

  const missingRefs: SemanticColumnRef[] = [];
  const unapprovedRefs: SemanticColumnRef[] = [];
  let hasMissingTable = false;

  for (const ref of refs) {
    const tKey = snapshotTableKey(ref.database, ref.schema, ref.table);
    const cols = idx.snapshotTables.get(tKey);
    if (!cols) {
      hasMissingTable = true;
      missingRefs.push(ref);
      continue;
    }
    if (!cols.has(ref.column)) {
      missingRefs.push(ref);
      continue;
    }
    if (!idx.approvedColumnKeys.has(scopeRefKey(ref))) {
      unapprovedRefs.push(ref);
    }
  }

  if (missingRefs.length > 0) {
    return {
      driftStatus: 'drifted_ref',
      reason: hasMissingTable ? 'referenced_table_missing' : 'referenced_column_missing',
      missingRefs,
      unapprovedRefs,
    };
  }
  if (unapprovedRefs.length > 0) {
    return {
      driftStatus: 'unapproved_ref',
      reason: 'referenced_column_unapproved',
      missingRefs: [],
      unapprovedRefs,
    };
  }
  return {
    driftStatus: 'healthy',
    reason: null,
    missingRefs: [],
    unapprovedRefs: [],
  };
}

function evaluateAllEntries(
  raw: RawSemanticCatalogInput,
  snapshotTables: readonly SnapshotTable[] | null,
  approvedRefs: readonly ApprovedScopeColumnRef[],
) {
  const idx = buildDriftIndex(snapshotTables, approvedRefs);

  const tables = raw.tables.map((row) => {
    const ref: SemanticTableRef = {
      database: row.database,
      schema: row.schema,
      table: row.table,
    };
    return { row, ref, drift: evaluateTableDrift(ref, idx) };
  });

  const columns = raw.columns.map((row) => {
    const ref: SemanticColumnRef = {
      database: row.database,
      schema: row.schema,
      table: row.table,
      column: row.column,
    };
    return { row, ref, drift: evaluateColumnsDrift([ref], idx) };
  });

  const relations = raw.relations.map((row) => ({
    row,
    drift: evaluateColumnsDrift([row.source, row.target], idx),
  }));

  const terms = raw.terms.map((row) => ({
    row,
    drift: evaluateColumnsDrift(row.referencedColumns, idx),
  }));

  return { tables, columns, relations, terms };
}

/**
 * Projects the full manage-facing Semantic Catalog (`data_source.manage` only).
 * Retains draft entries, drifted entries, and unapproved references with explicit diagnostic lists.
 */
export function projectManageSemanticCatalog(
  raw: RawSemanticCatalogInput,
  snapshotTables: readonly SnapshotTable[] | null,
  approvedRefs: readonly ApprovedScopeColumnRef[],
): SemanticCatalogManageResponse {
  const evaluated = evaluateAllEntries(raw, snapshotTables, approvedRefs);
  const warnings: ManageSemanticDriftWarning[] = [];

  const tables: SemanticTableEntry[] = evaluated.tables.map(({ row, ref, drift }) => {
    if (drift.driftStatus !== 'healthy' && drift.reason) {
      warnings.push({
        entryType: 'table',
        entryId: row.id,
        key: formatTableRef(ref),
        label: row.displayName,
        driftStatus: drift.driftStatus,
        reason: drift.reason,
        missingRefs: drift.missingRefs.map(formatTableRef),
        unapprovedRefs: drift.unapprovedRefs.map(formatTableRef),
      });
    }
    return {
      id: row.id,
      dataSourceId: row.dataSourceId,
      database: row.database,
      schema: row.schema,
      table: row.table,
      displayName: row.displayName,
      description: row.description,
      aliases: [...row.aliases],
      status: row.status,
      sourceOrigin: row.sourceOrigin,
      confirmedBy: row.confirmedBy,
      confirmedAt: row.confirmedAt,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      driftStatus: drift.driftStatus,
      ...(drift.missingRefs.length > 0 ? { missingRefs: drift.missingRefs } : {}),
      ...(drift.unapprovedRefs.length > 0 ? { unapprovedRefs: drift.unapprovedRefs } : {}),
    };
  });

  const columns: SemanticColumnEntry[] = evaluated.columns.map(({ row, ref, drift }) => {
    if (drift.driftStatus !== 'healthy' && drift.reason) {
      warnings.push({
        entryType: 'column',
        entryId: row.id,
        key: formatColumnRef(ref),
        label: row.displayName,
        driftStatus: drift.driftStatus,
        reason: drift.reason,
        missingRefs: drift.missingRefs.map(formatColumnRef),
        unapprovedRefs: drift.unapprovedRefs.map(formatColumnRef),
      });
    }
    return {
      id: row.id,
      dataSourceId: row.dataSourceId,
      database: row.database,
      schema: row.schema,
      table: row.table,
      column: row.column,
      displayName: row.displayName,
      description: row.description,
      aliases: [...row.aliases],
      semanticRole: row.semanticRole,
      unit: row.unit,
      enumValues: row.enumValues.map((ev) => ({ ...ev })),
      status: row.status,
      sourceOrigin: row.sourceOrigin,
      confirmedBy: row.confirmedBy,
      confirmedAt: row.confirmedAt,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      driftStatus: drift.driftStatus,
      ...(drift.missingRefs.length > 0 ? { missingRefs: drift.missingRefs } : {}),
      ...(drift.unapprovedRefs.length > 0 ? { unapprovedRefs: drift.unapprovedRefs } : {}),
    };
  });

  const relations: SemanticRelationEntry[] = evaluated.relations.map(({ row, drift }) => {
    const key = `${formatColumnRef(row.source)} -> ${formatColumnRef(row.target)}`;
    if (drift.driftStatus !== 'healthy' && drift.reason) {
      warnings.push({
        entryType: 'relation',
        entryId: row.id,
        key,
        label: row.description || key,
        driftStatus: drift.driftStatus,
        reason: drift.reason,
        missingRefs: drift.missingRefs.map(formatColumnRef),
        unapprovedRefs: drift.unapprovedRefs.map(formatColumnRef),
      });
    }
    return {
      id: row.id,
      dataSourceId: row.dataSourceId,
      source: { ...row.source },
      target: { ...row.target },
      joinType: row.joinType,
      cardinality: row.cardinality,
      description: row.description,
      status: row.status,
      sourceOrigin: row.sourceOrigin,
      confirmedBy: row.confirmedBy,
      confirmedAt: row.confirmedAt,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      driftStatus: drift.driftStatus,
      ...(drift.missingRefs.length > 0 ? { missingRefs: drift.missingRefs } : {}),
      ...(drift.unapprovedRefs.length > 0 ? { unapprovedRefs: drift.unapprovedRefs } : {}),
    };
  });

  const terms: SemanticTermEntry[] = evaluated.terms.map(({ row, drift }) => {
    if (drift.driftStatus !== 'healthy' && drift.reason) {
      warnings.push({
        entryType: 'term',
        entryId: row.id,
        key: row.code,
        label: row.name,
        kind: row.kind,
        driftStatus: drift.driftStatus,
        reason: drift.reason,
        missingRefs: drift.missingRefs.map(formatColumnRef),
        unapprovedRefs: drift.unapprovedRefs.map(formatColumnRef),
      });
    }
    return {
      id: row.id,
      dataSourceId: row.dataSourceId,
      kind: row.kind,
      code: row.code,
      name: row.name,
      aliases: [...row.aliases],
      definition: row.definition,
      filterSql: row.filterSql,
      aggregationSql: row.aggregationSql,
      referencedColumns: row.referencedColumns.map((r) => ({ ...r })),
      unit: row.unit,
      currencyNote: row.currencyNote,
      status: row.status,
      sourceOrigin: row.sourceOrigin,
      confirmedBy: row.confirmedBy,
      confirmedAt: row.confirmedAt,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      driftStatus: drift.driftStatus,
      ...(drift.missingRefs.length > 0 ? { missingRefs: drift.missingRefs } : {}),
      ...(drift.unapprovedRefs.length > 0 ? { unapprovedRefs: drift.unapprovedRefs } : {}),
    };
  });

  const allStatuses = [
    ...tables.map((e) => ({ status: e.status, driftStatus: e.driftStatus })),
    ...columns.map((e) => ({ status: e.status, driftStatus: e.driftStatus })),
    ...relations.map((e) => ({ status: e.status, driftStatus: e.driftStatus })),
    ...terms.map((e) => ({ status: e.status, driftStatus: e.driftStatus })),
  ];

  return {
    dataSourceId: raw.dataSourceId,
    tables,
    columns,
    relations,
    terms,
    warnings,
    summary: {
      tableCount: tables.length,
      columnCount: columns.length,
      relationCount: relations.length,
      termCount: terms.filter((t) => t.kind === 'term').length,
      metricCount: terms.filter((t) => t.kind === 'metric').length,
      draftCount: allStatuses.filter((e) => e.status === 'draft').length,
      confirmedCount: allStatuses.filter((e) => e.status === 'confirmed').length,
      driftedCount: allStatuses.filter((e) => e.driftStatus === 'drifted_ref').length,
      unapprovedCount: allStatuses.filter((e) => e.driftStatus === 'unapproved_ref').length,
    },
  };
}

/**
 * Projects the consumer-facing (`data_source.use`) Semantic Catalog.
 * Strictly includes ONLY `confirmed` entries whose references exist in the latest
 * Schema Snapshot AND remain inside Approved Scope.
 * Drifted/unapproved relations & terms are excluded and reported via redacted warnings
 * that NEVER expose raw unapproved table/column names.
 */
export function projectConfirmedSemanticCatalog(
  raw: RawSemanticCatalogInput,
  snapshotTables: readonly SnapshotTable[] | null,
  approvedRefs: readonly ApprovedScopeColumnRef[],
): ConfirmedSemanticCatalogResponse {
  const evaluated = evaluateAllEntries(raw, snapshotTables, approvedRefs);
  const driftWarnings: ConsumerSemanticDriftWarning[] = [];

  const tables: ConfirmedSemanticTable[] = [];
  for (const { row, drift } of evaluated.tables) {
    if (row.status !== 'confirmed') continue;
    if (drift.driftStatus !== 'healthy') continue;
    tables.push({
      id: row.id,
      database: row.database,
      schema: row.schema,
      table: row.table,
      displayName: row.displayName,
      description: row.description,
      aliases: [...row.aliases],
    });
  }

  const columns: ConfirmedSemanticColumn[] = [];
  for (const { row, drift } of evaluated.columns) {
    if (row.status !== 'confirmed') continue;
    if (drift.driftStatus !== 'healthy') continue;
    columns.push({
      id: row.id,
      database: row.database,
      schema: row.schema,
      table: row.table,
      column: row.column,
      displayName: row.displayName,
      description: row.description,
      aliases: [...row.aliases],
      semanticRole: row.semanticRole,
      unit: row.unit,
      enumValues: row.enumValues.map((ev) => ({ ...ev })),
    });
  }

  const relations: ConfirmedSemanticRelation[] = [];
  for (const { row, drift } of evaluated.relations) {
    if (row.status !== 'confirmed') continue;
    if (drift.driftStatus !== 'healthy' && drift.reason) {
      driftWarnings.push({
        entryType: 'relation',
        entryId: row.id,
        key: `relation:${row.id}`,
        label: row.description || 'Table relation',
        driftStatus: drift.driftStatus,
        reason: drift.reason,
      });
      continue;
    }
    relations.push({
      id: row.id,
      source: { ...row.source },
      target: { ...row.target },
      joinType: row.joinType,
      cardinality: row.cardinality,
      description: row.description,
    });
  }

  const terms: ConfirmedSemanticTerm[] = [];
  for (const { row, drift } of evaluated.terms) {
    if (row.status !== 'confirmed') continue;
    if (drift.driftStatus !== 'healthy' && drift.reason) {
      driftWarnings.push({
        entryType: 'term',
        entryId: row.id,
        key: row.code,
        label: row.name,
        kind: row.kind,
        driftStatus: drift.driftStatus,
        reason: drift.reason,
      });
      continue;
    }
    terms.push({
      id: row.id,
      kind: row.kind,
      code: row.code,
      name: row.name,
      aliases: [...row.aliases],
      definition: row.definition,
      filterSql: row.filterSql,
      aggregationSql: row.aggregationSql,
      referencedColumns: row.referencedColumns.map((r) => ({ ...r })),
      unit: row.unit,
      currencyNote: row.currencyNote,
    });
  }

  return {
    dataSourceId: raw.dataSourceId,
    tables,
    columns,
    relations,
    terms,
    driftWarnings,
    summary: {
      tableCount: tables.length,
      columnCount: columns.length,
      relationCount: relations.length,
      termCount: terms.filter((t) => t.kind === 'term').length,
      metricCount: terms.filter((t) => t.kind === 'metric').length,
      excludedDriftCount: driftWarnings.length,
    },
  };
}
