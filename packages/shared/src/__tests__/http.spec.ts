import { describe, expect, it } from 'vitest';
import {
  ApiErrorEnvelopeSchema,
  HealthResponseSchema,
  PaginationQuerySchema,
  apiSuccessEnvelopeSchema,
  paginatedResponseSchema,
} from '../http.js';
import { z } from 'zod';

describe('@abi/shared http contracts', () => {
  it('parses valid success and error envelopes including optional messageKey and RATE_LIMITED', () => {
    const schema = apiSuccessEnvelopeSchema(z.object({ ok: z.boolean() }).strict());
    const ok = schema.parse({
      success: true,
      code: 0,
      data: { ok: true },
      traceId: 'trace-1',
      timestamp: '2026-12-31T00:00:00.000Z',
    });
    expect(ok.data.ok).toBe(true);

    const err = ApiErrorEnvelopeSchema.parse({
      success: false,
      errorCode: 'VALIDATION_ERROR',
      messageKey: 'error.VALIDATION_ERROR',
      message: 'Invalid request',
      errors: [{ field: 'page', message: 'must be >= 1' }],
      traceId: 'trace-2',
      timestamp: '2026-12-31T00:00:00.000Z',
    });
    expect(err.errorCode).toBe('VALIDATION_ERROR');
    expect(err.messageKey).toBe('error.VALIDATION_ERROR');

    const rateLimited = ApiErrorEnvelopeSchema.parse({
      success: false,
      errorCode: 'RATE_LIMITED',
      messageKey: 'error.RATE_LIMITED',
      message: 'Too many requests',
      timestamp: '2026-12-31T00:00:00.000Z',
    });
    expect(rateLimited.errorCode).toBe('RATE_LIMITED');
  });

  it('parses paginated response payloads', () => {
    const listSchema = paginatedResponseSchema(z.object({ id: z.string() }).strict());
    const parsed = listSchema.parse({
      items: [{ id: '1' }],
      total: 1,
      page: 1,
      pageSize: 20,
    });
    expect(parsed.items).toHaveLength(1);
    expect(parsed.total).toBe(1);
  });

  it('rejects unknown fields and invalid error codes', () => {
    const bad = ApiErrorEnvelopeSchema.safeParse({
      success: false,
      errorCode: 'LEGACY_REPORT_ERROR',
      message: 'nope',
      timestamp: '2026-12-31T00:00:00.000Z',
    });
    expect(bad.success).toBe(false);

    const schema = apiSuccessEnvelopeSchema(z.string());
    expect(
      schema.safeParse({
        success: true,
        code: 0,
        data: 'x',
        extra: 1,
        timestamp: '2026-12-31T00:00:00.000Z',
      }).success,
    ).toBe(false);
  });

  it('applies pagination defaults and bounds', () => {
    expect(PaginationQuerySchema.parse({})).toEqual({ page: 1, pageSize: 20 });
    expect(PaginationQuerySchema.safeParse({ page: 0 }).success).toBe(false);
    expect(PaginationQuerySchema.safeParse({ pageSize: 201 }).success).toBe(false);
  });

  it('validates the health response contract', () => {
    const parsed = HealthResponseSchema.parse({
      status: 'ok',
      service: 'abi-api',
      checks: {
        api: { status: 'ok' },
        database: { status: 'ok', type: 'postgres', majorVersion: 18 },
        storage: { status: 'ok' },
        sandbox: { status: 'placeholder' },
        model: { status: 'not_configured' },
      },
    });
    expect(parsed.status).toBe('ok');
  });
});
