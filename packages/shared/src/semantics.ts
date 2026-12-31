import { z } from 'zod';
import { ApprovedScopeColumnRefSchema } from './data-source-schema.js';

export const SEMANTIC_ENTRY_STATUSES = ['draft', 'confirmed'] as const;
export const SemanticEntryStatusSchema = z.enum(SEMANTIC_ENTRY_STATUSES);
export type SemanticEntryStatus = z.infer<typeof SemanticEntryStatusSchema>;

export const SEMANTIC_SOURCE_ORIGINS = ['manual', 'ai_suggested', 'demo_seed'] as const;
export const SemanticSourceOriginSchema = z.enum(SEMANTIC_SOURCE_ORIGINS);
export type SemanticSourceOrigin = z.infer<typeof SemanticSourceOriginSchema>;

export const SEMANTIC_DRIFT_STATUSES = ['healthy', 'unapproved_ref', 'drifted_ref'] as const;
export const SemanticDriftStatusSchema = z.enum(SEMANTIC_DRIFT_STATUSES);
export type SemanticDriftStatus = z.infer<typeof SemanticDriftStatusSchema>;

export const SEMANTIC_ENTRY_TYPES = ['table', 'column', 'relation', 'term'] as const;
export const SemanticEntryTypeSchema = z.enum(SEMANTIC_ENTRY_TYPES);
export type SemanticEntryType = z.infer<typeof SemanticEntryTypeSchema>;

export const SEMANTIC_COLUMN_ROLES = [
  'dimension',
  'measure',
  'time',
  'identifier',
  'currency',
  'status',
  'attribute',
] as const;
export const SemanticColumnRoleSchema = z.enum(SEMANTIC_COLUMN_ROLES);
export type SemanticColumnRole = z.infer<typeof SemanticColumnRoleSchema>;

export const SEMANTIC_RELATION_JOIN_TYPES = ['inner', 'left', 'right', 'full'] as const;
export const SemanticRelationJoinTypeSchema = z.enum(SEMANTIC_RELATION_JOIN_TYPES);
export type SemanticRelationJoinType = z.infer<typeof SemanticRelationJoinTypeSchema>;

export const SEMANTIC_RELATION_CARDINALITIES = [
  'one_to_one',
  'one_to_many',
  'many_to_one',
  'many_to_many',
] as const;
export const SemanticRelationCardinalitySchema = z.enum(SEMANTIC_RELATION_CARDINALITIES);
export type SemanticRelationCardinality = z.infer<typeof SemanticRelationCardinalitySchema>;

export const SEMANTIC_TERM_KINDS = ['term', 'metric'] as const;
export const SemanticTermKindSchema = z.enum(SEMANTIC_TERM_KINDS);
export type SemanticTermKind = z.infer<typeof SemanticTermKindSchema>;

const NonWildcardIdentifierSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .refine((value) => !value.includes('*'), 'Wildcard identifiers are forbidden');

export const SemanticColumnRefSchema = ApprovedScopeColumnRefSchema.extend({
  database: NonWildcardIdentifierSchema,
  schema: NonWildcardIdentifierSchema,
  table: NonWildcardIdentifierSchema,
  column: NonWildcardIdentifierSchema,
}).strict();
export type SemanticColumnRef = z.infer<typeof SemanticColumnRefSchema>;

export const SemanticTableRefSchema = z
  .object({
    database: NonWildcardIdentifierSchema,
    schema: NonWildcardIdentifierSchema,
    table: NonWildcardIdentifierSchema,
  })
  .strict();
export type SemanticTableRef = z.infer<typeof SemanticTableRefSchema>;

const SemanticAliasesSchema = z.array(z.string().trim().min(1).max(64)).max(20);

export const SemanticColumnEnumValueSchema = z
  .object({
    value: z.string().trim().min(1).max(128),
    label: z.string().trim().min(1).max(128),
    description: z.string().trim().max(500).optional(),
  })
  .strict();
export type SemanticColumnEnumValue = z.infer<typeof SemanticColumnEnumValueSchema>;

const SemanticAuditMetaShape = {
  id: z.string().uuid(),
  dataSourceId: z.string().uuid(),
  status: SemanticEntryStatusSchema,
  sourceOrigin: SemanticSourceOriginSchema,
  confirmedBy: z.string().uuid().nullable(),
  confirmedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  driftStatus: SemanticDriftStatusSchema,
};

export const SemanticTableEntrySchema = z
  .object({
    ...SemanticAuditMetaShape,
    database: z.string().min(1),
    schema: z.string().min(1),
    table: z.string().min(1),
    displayName: z.string().min(1),
    description: z.string(),
    aliases: z.array(z.string()),
    missingRefs: z.array(SemanticTableRefSchema).optional(),
    unapprovedRefs: z.array(SemanticTableRefSchema).optional(),
  })
  .strict();
export type SemanticTableEntry = z.infer<typeof SemanticTableEntrySchema>;

export const SemanticColumnEntrySchema = z
  .object({
    ...SemanticAuditMetaShape,
    database: z.string().min(1),
    schema: z.string().min(1),
    table: z.string().min(1),
    column: z.string().min(1),
    displayName: z.string().min(1),
    description: z.string(),
    aliases: z.array(z.string()),
    semanticRole: SemanticColumnRoleSchema.nullable(),
    unit: z.string().nullable(),
    enumValues: z.array(SemanticColumnEnumValueSchema),
    missingRefs: z.array(SemanticColumnRefSchema).optional(),
    unapprovedRefs: z.array(SemanticColumnRefSchema).optional(),
  })
  .strict();
export type SemanticColumnEntry = z.infer<typeof SemanticColumnEntrySchema>;

export const SemanticRelationEntrySchema = z
  .object({
    ...SemanticAuditMetaShape,
    source: SemanticColumnRefSchema,
    target: SemanticColumnRefSchema,
    joinType: SemanticRelationJoinTypeSchema,
    cardinality: SemanticRelationCardinalitySchema,
    description: z.string(),
    missingRefs: z.array(SemanticColumnRefSchema).optional(),
    unapprovedRefs: z.array(SemanticColumnRefSchema).optional(),
  })
  .strict();
export type SemanticRelationEntry = z.infer<typeof SemanticRelationEntrySchema>;

export const SemanticTermEntrySchema = z
  .object({
    ...SemanticAuditMetaShape,
    kind: SemanticTermKindSchema,
    code: z.string().min(1),
    name: z.string().min(1),
    aliases: z.array(z.string()),
    definition: z.string(),
    filterSql: z.string().nullable(),
    aggregationSql: z.string().nullable(),
    referencedColumns: z.array(SemanticColumnRefSchema),
    unit: z.string().nullable(),
    currencyNote: z.string().nullable(),
    missingRefs: z.array(SemanticColumnRefSchema).optional(),
    unapprovedRefs: z.array(SemanticColumnRefSchema).optional(),
  })
  .strict();
export type SemanticTermEntry = z.infer<typeof SemanticTermEntrySchema>;

export const UpsertSemanticTableRequestSchema = z
  .object({
    database: NonWildcardIdentifierSchema,
    schema: NonWildcardIdentifierSchema,
    table: NonWildcardIdentifierSchema,
    displayName: z.string().trim().min(1).max(128),
    description: z.string().trim().max(2000).default(''),
    aliases: SemanticAliasesSchema.default([]),
    status: SemanticEntryStatusSchema.optional(),
  })
  .strict();
export type UpsertSemanticTableRequest = z.infer<typeof UpsertSemanticTableRequestSchema>;

export const UpsertSemanticColumnRequestSchema = z
  .object({
    database: NonWildcardIdentifierSchema,
    schema: NonWildcardIdentifierSchema,
    table: NonWildcardIdentifierSchema,
    column: NonWildcardIdentifierSchema,
    displayName: z.string().trim().min(1).max(128),
    description: z.string().trim().max(2000).default(''),
    aliases: SemanticAliasesSchema.default([]),
    semanticRole: SemanticColumnRoleSchema.nullable().optional(),
    unit: z.string().trim().min(1).max(64).nullable().optional(),
    enumValues: z.array(SemanticColumnEnumValueSchema).max(100).default([]),
    status: SemanticEntryStatusSchema.optional(),
  })
  .strict();
export type UpsertSemanticColumnRequest = z.infer<typeof UpsertSemanticColumnRequestSchema>;

export const CreateSemanticRelationRequestSchema = z
  .object({
    source: SemanticColumnRefSchema,
    target: SemanticColumnRefSchema,
    joinType: SemanticRelationJoinTypeSchema.default('inner'),
    cardinality: SemanticRelationCardinalitySchema.default('many_to_one'),
    description: z.string().trim().max(2000).default(''),
    status: SemanticEntryStatusSchema.optional(),
  })
  .strict();
export type CreateSemanticRelationRequest = z.infer<typeof CreateSemanticRelationRequestSchema>;

export const UpdateSemanticRelationRequestSchema = z
  .object({
    source: SemanticColumnRefSchema.optional(),
    target: SemanticColumnRefSchema.optional(),
    joinType: SemanticRelationJoinTypeSchema.optional(),
    cardinality: SemanticRelationCardinalitySchema.optional(),
    description: z.string().trim().max(2000).optional(),
    status: SemanticEntryStatusSchema.optional(),
  })
  .strict();
export type UpdateSemanticRelationRequest = z.infer<typeof UpdateSemanticRelationRequestSchema>;

export const SemanticTermCodeSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[a-z][a-z0-9_]*$/, 'Code must start with a lowercase letter and contain only lowercase letters, digits, or underscores');

export const CreateSemanticTermRequestSchema = z
  .object({
    kind: SemanticTermKindSchema,
    code: SemanticTermCodeSchema,
    name: z.string().trim().min(1).max(128),
    aliases: SemanticAliasesSchema.default([]),
    definition: z.string().trim().min(1).max(4000),
    filterSql: z.string().trim().max(2000).nullable().optional(),
    aggregationSql: z.string().trim().max(2000).nullable().optional(),
    referencedColumns: z.array(SemanticColumnRefSchema).max(50).default([]),
    unit: z.string().trim().min(1).max(64).nullable().optional(),
    currencyNote: z.string().trim().max(1000).nullable().optional(),
    status: SemanticEntryStatusSchema.optional(),
  })
  .strict();
export type CreateSemanticTermRequest = z.infer<typeof CreateSemanticTermRequestSchema>;

export const UpdateSemanticTermRequestSchema = z
  .object({
    kind: SemanticTermKindSchema.optional(),
    code: SemanticTermCodeSchema.optional(),
    name: z.string().trim().min(1).max(128).optional(),
    aliases: SemanticAliasesSchema.optional(),
    definition: z.string().trim().min(1).max(4000).optional(),
    filterSql: z.string().trim().max(2000).nullable().optional(),
    aggregationSql: z.string().trim().max(2000).nullable().optional(),
    referencedColumns: z.array(SemanticColumnRefSchema).max(50).optional(),
    unit: z.string().trim().min(1).max(64).nullable().optional(),
    currencyNote: z.string().trim().max(1000).nullable().optional(),
    status: SemanticEntryStatusSchema.optional(),
  })
  .strict();
export type UpdateSemanticTermRequest = z.infer<typeof UpdateSemanticTermRequestSchema>;

export const ConfirmSemanticEntryTargetSchema = z
  .object({
    entryType: SemanticEntryTypeSchema,
    id: z.string().uuid(),
  })
  .strict();
export type ConfirmSemanticEntryTarget = z.infer<typeof ConfirmSemanticEntryTargetSchema>;

export const ConfirmSemanticEntriesRequestSchema = z
  .object({
    entries: z.array(ConfirmSemanticEntryTargetSchema).min(1).max(200),
  })
  .strict();
export type ConfirmSemanticEntriesRequest = z.infer<typeof ConfirmSemanticEntriesRequestSchema>;

export const ConfirmSemanticEntriesResponseSchema = z
  .object({
    dataSourceId: z.string().uuid(),
    confirmedCount: z.number().int().min(0),
    confirmedEntries: z.array(ConfirmSemanticEntryTargetSchema),
  })
  .strict();
export type ConfirmSemanticEntriesResponse = z.infer<typeof ConfirmSemanticEntriesResponseSchema>;

export const SemanticDriftReasonSchema = z.enum([
  'snapshot_missing',
  'referenced_table_missing',
  'referenced_column_missing',
  'referenced_table_unapproved',
  'referenced_column_unapproved',
]);
export type SemanticDriftReason = z.infer<typeof SemanticDriftReasonSchema>;

/**
 * Redacted drift warning safe for consumer-facing (`data_source.use`) catalog responses.
 * Strictly omits raw unapproved table/column names and SQL fragments.
 */
export const ConsumerSemanticDriftWarningSchema = z
  .object({
    entryType: SemanticEntryTypeSchema,
    entryId: z.string().uuid(),
    key: z.string().min(1),
    label: z.string().min(1),
    kind: SemanticTermKindSchema.optional(),
    driftStatus: z.enum(['unapproved_ref', 'drifted_ref']),
    reason: SemanticDriftReasonSchema,
  })
  .strict();
export type ConsumerSemanticDriftWarning = z.infer<typeof ConsumerSemanticDriftWarningSchema>;

/**
 * Full drift warning for manage-facing (`data_source.manage`) responses.
 */
export const ManageSemanticDriftWarningSchema = ConsumerSemanticDriftWarningSchema.extend({
  missingRefs: z.array(z.string().min(1)),
  unapprovedRefs: z.array(z.string().min(1)),
}).strict();
export type ManageSemanticDriftWarning = z.infer<typeof ManageSemanticDriftWarningSchema>;

export const SemanticCatalogManageSummarySchema = z
  .object({
    tableCount: z.number().int().min(0),
    columnCount: z.number().int().min(0),
    relationCount: z.number().int().min(0),
    termCount: z.number().int().min(0),
    metricCount: z.number().int().min(0),
    draftCount: z.number().int().min(0),
    confirmedCount: z.number().int().min(0),
    driftedCount: z.number().int().min(0),
    unapprovedCount: z.number().int().min(0),
  })
  .strict();
export type SemanticCatalogManageSummary = z.infer<typeof SemanticCatalogManageSummarySchema>;

export const SemanticCatalogManageResponseSchema = z
  .object({
    dataSourceId: z.string().uuid(),
    tables: z.array(SemanticTableEntrySchema),
    columns: z.array(SemanticColumnEntrySchema),
    relations: z.array(SemanticRelationEntrySchema),
    terms: z.array(SemanticTermEntrySchema),
    warnings: z.array(ManageSemanticDriftWarningSchema),
    summary: SemanticCatalogManageSummarySchema,
  })
  .strict();
export type SemanticCatalogManageResponse = z.infer<typeof SemanticCatalogManageResponseSchema>;

export const ConfirmedSemanticTableSchema = z
  .object({
    id: z.string().uuid(),
    database: z.string().min(1),
    schema: z.string().min(1),
    table: z.string().min(1),
    displayName: z.string().min(1),
    description: z.string(),
    aliases: z.array(z.string()),
  })
  .strict();
export type ConfirmedSemanticTable = z.infer<typeof ConfirmedSemanticTableSchema>;

export const ConfirmedSemanticColumnSchema = z
  .object({
    id: z.string().uuid(),
    database: z.string().min(1),
    schema: z.string().min(1),
    table: z.string().min(1),
    column: z.string().min(1),
    displayName: z.string().min(1),
    description: z.string(),
    aliases: z.array(z.string()),
    semanticRole: SemanticColumnRoleSchema.nullable(),
    unit: z.string().nullable(),
    enumValues: z.array(SemanticColumnEnumValueSchema),
  })
  .strict();
export type ConfirmedSemanticColumn = z.infer<typeof ConfirmedSemanticColumnSchema>;

export const ConfirmedSemanticRelationSchema = z
  .object({
    id: z.string().uuid(),
    source: SemanticColumnRefSchema,
    target: SemanticColumnRefSchema,
    joinType: SemanticRelationJoinTypeSchema,
    cardinality: SemanticRelationCardinalitySchema,
    description: z.string(),
  })
  .strict();
export type ConfirmedSemanticRelation = z.infer<typeof ConfirmedSemanticRelationSchema>;

export const ConfirmedSemanticTermSchema = z
  .object({
    id: z.string().uuid(),
    kind: SemanticTermKindSchema,
    code: z.string().min(1),
    name: z.string().min(1),
    aliases: z.array(z.string()),
    definition: z.string(),
    filterSql: z.string().nullable(),
    aggregationSql: z.string().nullable(),
    referencedColumns: z.array(SemanticColumnRefSchema),
    unit: z.string().nullable(),
    currencyNote: z.string().nullable(),
  })
  .strict();
export type ConfirmedSemanticTerm = z.infer<typeof ConfirmedSemanticTermSchema>;

export const ConfirmedSemanticCatalogSummarySchema = z
  .object({
    tableCount: z.number().int().min(0),
    columnCount: z.number().int().min(0),
    relationCount: z.number().int().min(0),
    termCount: z.number().int().min(0),
    metricCount: z.number().int().min(0),
    excludedDriftCount: z.number().int().min(0),
  })
  .strict();
export type ConfirmedSemanticCatalogSummary = z.infer<typeof ConfirmedSemanticCatalogSummarySchema>;

export const ConfirmedSemanticCatalogResponseSchema = z
  .object({
    dataSourceId: z.string().uuid(),
    tables: z.array(ConfirmedSemanticTableSchema),
    columns: z.array(ConfirmedSemanticColumnSchema),
    relations: z.array(ConfirmedSemanticRelationSchema),
    terms: z.array(ConfirmedSemanticTermSchema),
    driftWarnings: z.array(ConsumerSemanticDriftWarningSchema),
    summary: ConfirmedSemanticCatalogSummarySchema,
  })
  .strict();
export type ConfirmedSemanticCatalogResponse = z.infer<typeof ConfirmedSemanticCatalogResponseSchema>;
