import { z } from 'zod';
import {
  CONNECTION_LIMITS,
  DataSourceDialectSchema,
  LogicalColumnTypeSchema,
} from './data-sources.js';

export const NAMED_PARAM_NAME_REGEX = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

const QueryParamScalarSchema = z.union([
  z.string().max(4096),
  z.number().finite(),
  z.boolean(),
  z.null(),
]);
export type QueryParamScalar = z.infer<typeof QueryParamScalarSchema>;

export const QueryParamValueSchema = z.union([
  QueryParamScalarSchema,
  z.array(QueryParamScalarSchema).max(1000),
]);
export type QueryParamValue = z.infer<typeof QueryParamValueSchema>;

export const QueryParamsSchema = z
  .record(z.string().regex(NAMED_PARAM_NAME_REGEX, 'invalid parameter name'), QueryParamValueSchema)
  .superRefine((params, ctx) => {
    if (Object.keys(params).length > 100) {
      ctx.addIssue({
        code: 'custom',
        message: 'too many named parameters (maximum 100)',
      });
    }
  });
export type QueryParams = z.infer<typeof QueryParamsSchema>;

export const ControlledQueryRequestSchema = z
  .object({
    sql: z.string().min(1).max(65_536),
    params: QueryParamsSchema.optional(),
    maxRows: z.coerce
      .number()
      .int()
      .min(CONNECTION_LIMITS.minMaxRows)
      .max(CONNECTION_LIMITS.maxMaxRows)
      .default(CONNECTION_LIMITS.defaultMaxRows),
    timeoutMs: z.coerce
      .number()
      .int()
      .min(CONNECTION_LIMITS.minTimeoutMs)
      .max(CONNECTION_LIMITS.maxTimeoutMs)
      .default(CONNECTION_LIMITS.defaultTimeoutMs),
  })
  .strict();
export type ControlledQueryRequest = z.infer<typeof ControlledQueryRequestSchema>;

export const ControlledQueryColumnSchema = z
  .object({
    name: z.string().min(1),
    logicalType: LogicalColumnTypeSchema,
    nativeType: z.string().min(1).optional(),
    nullable: z.boolean().optional(),
  })
  .strict();
export type ControlledQueryColumn = z.infer<typeof ControlledQueryColumnSchema>;

/**
 * Cell value contract: DECIMAL / NUMERIC / MONEY / SMALLMONEY / BIGINT are
 * serialized as exact decimal strings to preserve precision beyond IEEE-754.
 */
export const ControlledQueryCellValueSchema = z.union([
  z.string(),
  z.number().finite(),
  z.boolean(),
  z.null(),
]);
export type ControlledQueryCellValue = z.infer<typeof ControlledQueryCellValueSchema>;

export const ControlledQueryErrorLocationSchema = z
  .object({
    line: z.number().int().min(1).optional(),
    column: z.number().int().min(1).optional(),
    position: z.number().int().min(1).optional(),
  })
  .strict();
export type ControlledQueryErrorLocation = z.infer<typeof ControlledQueryErrorLocationSchema>;

export const ControlledQueryExecutionStatusSchema = z.enum([
  'completed',
  'failed',
  'timeout',
  'cancelled',
  'denied',
]);
export type ControlledQueryExecutionStatus = z.infer<typeof ControlledQueryExecutionStatusSchema>;

export const ControlledQueryResponseSchema = z
  .object({
    dataSourceId: z.string().uuid(),
    dialect: DataSourceDialectSchema,
    columns: z.array(ControlledQueryColumnSchema),
    rows: z.array(z.array(ControlledQueryCellValueSchema)),
    rowCount: z.number().int().min(0),
    truncated: z.boolean(),
    durationMs: z.number().int().min(0),
    executionStatus: z.literal('completed'),
  })
  .strict();
export type ControlledQueryResponse = z.infer<typeof ControlledQueryResponseSchema>;
