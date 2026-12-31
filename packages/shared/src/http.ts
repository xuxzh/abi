import { z } from 'zod';

export const ApiErrorCodeSchema = z.enum([
  'INTERNAL_ERROR',
  'VALIDATION_ERROR',
  'NOT_FOUND',
  'UNAUTHORIZED',
  'FORBIDDEN',
  'CONFLICT',
  'TASK_ALREADY_ACTIVE',
  'RATE_LIMITED',
  'EXPORT_LIMIT_EXCEEDED',
  'DATABASE_UNAVAILABLE',
  'SERVICE_UNAVAILABLE',
]);
export type ApiErrorCode = z.infer<typeof ApiErrorCodeSchema>;

export const FieldErrorSchema = z
  .object({
    field: z.string().min(1),
    message: z.string().min(1),
    code: z.string().min(1).optional(),
  })
  .strict();
export type FieldError = z.infer<typeof FieldErrorSchema>;

export const SqlErrorLocationSchema = z
  .object({
    line: z.number().int().min(1).optional(),
    column: z.number().int().min(1).optional(),
    position: z.number().int().min(1).optional(),
  })
  .strict();
export type SqlErrorLocation = z.infer<typeof SqlErrorLocationSchema>;

export const ApiErrorEnvelopeSchema = z
  .object({
    success: z.literal(false),
    errorCode: ApiErrorCodeSchema,
    messageKey: z.string().min(1).optional(),
    message: z.string(),
    errors: z.array(FieldErrorSchema).optional(),
    sqlLocation: SqlErrorLocationSchema.optional(),
    traceId: z.string().optional(),
    timestamp: z.string(),
  })
  .strict();
export type ApiErrorEnvelope = z.infer<typeof ApiErrorEnvelopeSchema>;

export function paginatedResponseSchema<T extends z.ZodTypeAny>(itemSchema: T) {
  return z
    .object({
      items: z.array(itemSchema),
      total: z.number().int().min(0),
      page: z.number().int().min(1),
      pageSize: z.number().int().min(1),
    })
    .strict();
}

export interface PaginatedResponse<T> {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
}

export function apiSuccessEnvelopeSchema<T extends z.ZodTypeAny>(data: T) {
  return z
    .object({
      success: z.literal(true),
      code: z.literal(0),
      data,
      traceId: z.string().optional(),
      timestamp: z.string(),
    })
    .strict();
}

export interface ApiSuccessEnvelope<T> {
  success: true;
  code: 0;
  data: T;
  traceId?: string;
  timestamp: string;
}

export type ApiEnvelope<T> = ApiSuccessEnvelope<T> | ApiErrorEnvelope;

export const PaginationQuerySchema = z
  .object({
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(200).default(20),
  })
  .strict();
export type PaginationQuery = z.infer<typeof PaginationQuerySchema>;

export const HealthCheckStatusSchema = z.enum([
  'ok',
  'failed',
  'not_configured',
  'placeholder',
]);
export type HealthCheckStatus = z.infer<typeof HealthCheckStatusSchema>;

export const HealthResponseSchema = z
  .object({
    status: z.enum(['ok', 'degraded']),
    service: z.literal('abi-api'),
    checks: z
      .object({
        api: z.object({ status: HealthCheckStatusSchema }).strict(),
        database: z
          .object({
            status: HealthCheckStatusSchema,
            type: z.literal('postgres'),
            majorVersion: z.number().int().nullable().optional(),
          })
          .strict(),
        storage: z.object({ status: HealthCheckStatusSchema }).strict(),
        sandbox: z.object({ status: HealthCheckStatusSchema }).strict(),
        model: z.object({ status: HealthCheckStatusSchema }).strict(),
      })
      .strict(),
  })
  .strict();
export type HealthResponse = z.infer<typeof HealthResponseSchema>;
