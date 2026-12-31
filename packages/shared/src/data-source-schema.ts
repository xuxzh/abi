import { z } from 'zod';
import {
  ColumnEgressModeSchema,
  ColumnMaskingRuleSchema,
  DataSourceDialectSchema,
  LogicalColumnTypeSchema,
} from './data-sources.js';

export const DataSourceTableTypeSchema = z.enum(['table', 'view']);
export type DataSourceTableType = z.infer<typeof DataSourceTableTypeSchema>;

export const SchemaSnapshotStatusSchema = z.enum(['ok', 'partial', 'failed']);
export type SchemaSnapshotStatus = z.infer<typeof SchemaSnapshotStatusSchema>;

export const SchemaSnapshotTruncatedBySchema = z.enum(['tables', 'columns', 'metadata']);
export type SchemaSnapshotTruncatedBy = z.infer<typeof SchemaSnapshotTruncatedBySchema>;

export const SnapshotColumnSchema = z
  .object({
    name: z.string().min(1),
    dataType: z.string().min(1),
    nativeType: z.string().min(1).optional(),
    logicalType: LogicalColumnTypeSchema.optional(),
    nullable: z.boolean(),
    comment: z.string().optional(),
    isSensitive: z.boolean().optional(),
  })
  .strict();
export type SnapshotColumn = z.infer<typeof SnapshotColumnSchema>;

export const SnapshotTableSchema = z
  .object({
    database: z.string().min(1),
    schema: z.string().min(1),
    name: z.string().min(1),
    type: DataSourceTableTypeSchema,
    columns: z.array(SnapshotColumnSchema),
    columnsPending: z.boolean().optional(),
    primaryKey: z.array(z.string().min(1)).optional(),
  })
  .strict();
export type SnapshotTable = z.infer<typeof SnapshotTableSchema>;

export const SchemaSnapshotSchema = z
  .object({
    dataSourceId: z.string().uuid(),
    dialect: DataSourceDialectSchema,
    database: z.string().min(1),
    status: SchemaSnapshotStatusSchema,
    schemaFingerprint: z.string().regex(/^[0-9a-f]{64}$/),
    fetchedAt: z.string(),
    truncated: z.boolean(),
    truncatedBy: z.array(SchemaSnapshotTruncatedBySchema).optional(),
    tables: z.array(SnapshotTableSchema),
  })
  .strict()
  .superRefine((snapshot, ctx) => {
    if (snapshot.truncatedBy === undefined) return;
    if (snapshot.truncatedBy.length === 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['truncatedBy'],
        message: 'truncatedBy must be non-empty when present',
      });
    }
    if (!snapshot.truncated) {
      ctx.addIssue({
        code: 'custom',
        path: ['truncatedBy'],
        message: 'truncatedBy requires truncated === true',
      });
    }
  });
export type SchemaSnapshot = z.infer<typeof SchemaSnapshotSchema>;

export const ApprovedScopeColumnRefSchema = z
  .object({
    database: z.string().trim().min(1).max(128),
    schema: z.string().trim().min(1).max(128),
    table: z.string().trim().min(1).max(128),
    column: z.string().trim().min(1).max(128),
  })
  .strict();
export type ApprovedScopeColumnRef = z.infer<typeof ApprovedScopeColumnRefSchema>;

export const ApprovedScopeDriftStatusSchema = z.enum([
  'active',
  'missing_table',
  'missing_column',
]);
export type ApprovedScopeDriftStatus = z.infer<typeof ApprovedScopeDriftStatusSchema>;

export const ApprovedScopeEntrySchema = ApprovedScopeColumnRefSchema.extend({
  approvedBy: z.string().uuid().nullable().optional(),
  approvedAt: z.string(),
  driftStatus: ApprovedScopeDriftStatusSchema,
  egressMode: ColumnEgressModeSchema,
  maskingRule: ColumnMaskingRuleSchema.nullable(),
}).strict();
export type ApprovedScopeEntry = z.infer<typeof ApprovedScopeEntrySchema>;

export const ApprovedScopeColumnUpdateSchema = ApprovedScopeColumnRefSchema.extend({
  egressMode: ColumnEgressModeSchema.optional(),
  maskingRule: ColumnMaskingRuleSchema.nullable().optional(),
}).strict();
export type ApprovedScopeColumnUpdate = z.infer<typeof ApprovedScopeColumnUpdateSchema>;

export const ApprovedScopeResponseSchema = z
  .object({
    dataSourceId: z.string().uuid(),
    entries: z.array(ApprovedScopeEntrySchema),
    updatedAt: z.string().nullable().optional(),
  })
  .strict();
export type ApprovedScopeResponse = z.infer<typeof ApprovedScopeResponseSchema>;

export const UpdateApprovedScopeRequestSchema = z
  .object({
    columns: z.array(ApprovedScopeColumnUpdateSchema).max(10_000),
  })
  .strict();
export type UpdateApprovedScopeRequest = z.infer<typeof UpdateApprovedScopeRequestSchema>;

export const RawSchemaWithScopeResponseSchema = z
  .object({
    snapshot: SchemaSnapshotSchema.nullable(),
    approvedColumns: z.array(ApprovedScopeEntrySchema),
    driftedEntries: z.array(ApprovedScopeEntrySchema),
  })
  .strict();
export type RawSchemaWithScopeResponse = z.infer<typeof RawSchemaWithScopeResponseSchema>;

export const CatalogColumnSchema = z
  .object({
    name: z.string().min(1),
    dataType: z.string().min(1),
    nativeType: z.string().min(1).optional(),
    logicalType: LogicalColumnTypeSchema,
    nullable: z.boolean(),
    comment: z.string().optional(),
  })
  .strict();
export type CatalogColumn = z.infer<typeof CatalogColumnSchema>;

export const CatalogTableSchema = z
  .object({
    database: z.string().min(1),
    schema: z.string().min(1),
    name: z.string().min(1),
    type: DataSourceTableTypeSchema,
    columns: z.array(CatalogColumnSchema),
  })
  .strict();
export type CatalogTable = z.infer<typeof CatalogTableSchema>;

export const DataSourceCatalogResponseSchema = z
  .object({
    dataSourceId: z.string().uuid(),
    dialect: DataSourceDialectSchema,
    database: z.string().min(1),
    syncedAt: z.string().nullable(),
    tables: z.array(CatalogTableSchema),
  })
  .strict();
export type DataSourceCatalogResponse = z.infer<typeof DataSourceCatalogResponseSchema>;
