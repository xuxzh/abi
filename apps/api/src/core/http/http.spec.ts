import { describe, expect, it, vi } from 'vitest';
import { BadRequestException, HttpStatus, Logger, type ArgumentsHost } from '@nestjs/common';
import { ApiExceptionFilter, redactSensitiveText } from './api-exception.filter.js';
import { currentTraceId, runWithTraceId } from './request-context.js';
import { ZodValidationPipe } from './zod-validation.pipe.js';
import { z } from 'zod';

function createMockHost() {
  let statusCode = 0;
  let jsonBody: unknown;
  const host = {
    switchToHttp: () => ({
      getResponse: () => ({
        status: (code: number) => {
          statusCode = code;
          return {
            json: (body: unknown) => {
              jsonBody = body;
            },
          };
        },
      }),
    }),
  } as unknown as ArgumentsHost;
  return { host, getStatus: () => statusCode, getBody: () => jsonBody };
}

describe('core http utilities', () => {
  it('isolates trace ids across concurrent async executions', async () => {
    const results = await Promise.all([
      runWithTraceId('trace-a', async () => {
        await new Promise((resolve) => setTimeout(resolve, 15));
        return currentTraceId();
      }),
      runWithTraceId('trace-b', async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return currentTraceId();
      }),
    ]);
    expect(results).toEqual(['trace-a', 'trace-b']);
  });

  it('redacts database URLs, Bearer tokens, and secret assignments', () => {
    const text =
      'failed postgresql://user:hunter2@host:5432/abi mysql://u:p2@h/db Bearer eyJhbGciOi.abc.def password="top secret"';
    const redacted = redactSensitiveText(text);
    expect(redacted).not.toContain('hunter2');
    expect(redacted).not.toContain('p2@h');
    expect(redacted).not.toContain('eyJhbGciOi');
    expect(redacted).not.toContain('top secret');
    expect(redacted).toContain('[REDACTED_DB_URL]');
    expect(redacted).toContain('Bearer [REDACTED]');
    expect(redacted).toContain('password=[REDACTED]');
  });

  it('formats HttpException, validates contract errorCode/errors, and hides unexpected error details', () => {
    const filter = new ApiExceptionFilter();
    const mock1 = createMockHost();
    runWithTraceId('trace-1', () => {
      filter.catch(
        new BadRequestException({
          errorCode: 'UNKNOWN_CUSTOM_CODE',
          message: 'bad input',
          errors: [{ field: 'name', message: 'token=secret123' }, { invalid: true }],
        }),
        mock1.host,
      );
    });
    expect(mock1.getStatus()).toBe(HttpStatus.BAD_REQUEST);
    expect(mock1.getBody()).toMatchObject({
      success: false,
      errorCode: 'VALIDATION_ERROR',
      message: 'bad input',
      traceId: 'trace-1',
    });
    expect((mock1.getBody() as { errors?: unknown }).errors).toBeUndefined();

    const mockValidErrors = createMockHost();
    filter.catch(
      new BadRequestException({
        errorCode: 'VALIDATION_ERROR',
        message: 'bad input',
        errors: [{ field: 'name', message: 'token=secret123' }],
      }),
      mockValidErrors.host,
    );
    expect((mockValidErrors.getBody() as { errors?: Array<{ message: string }> }).errors).toEqual([
      { field: 'name', message: 'token=[REDACTED]' },
    ]);

    const mock2 = createMockHost();
    const spy = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    try {
      filter.catch(new Error('postgresql://abi:verysecret@db:5432/abi'), mock2.host);
    } finally {
      spy.mockRestore();
    }
    expect(mock2.getStatus()).toBe(HttpStatus.INTERNAL_SERVER_ERROR);
    expect(JSON.stringify(mock2.getBody())).not.toContain('verysecret');
  });

  it('validates input with ZodValidationPipe', () => {
    const pipe = new ZodValidationPipe(z.object({ count: z.number().int().positive() }).strict());
    expect(pipe.transform({ count: 3 })).toEqual({ count: 3 });
    expect(() => pipe.transform({ count: 0 })).toThrowError(BadRequestException);
  });
});
