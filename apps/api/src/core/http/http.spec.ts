import { describe, expect, it, vi } from 'vitest';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Logger,
  NotFoundException,
  type ArgumentsHost,
} from '@nestjs/common';
import { redactSensitiveText } from '../security/redact.js';
import { ApiExceptionFilter } from './api-exception.filter.js';
import type { ForbiddenAuditEvent, ForbiddenAuditHook } from './forbidden-audit.hook.js';
import {
  currentLocale,
  currentTraceId,
  runWithLocale,
  runWithTraceId,
  setRequestLocale,
} from './request-context.js';
import { ZodValidationPipe } from './zod-validation.pipe.js';
import { z } from 'zod';

function createMockHost(headers: Record<string, string | undefined> = {}) {
  let statusCode = 0;
  let jsonBody: unknown;
  const normalizedHeaders = Object.fromEntries(
    Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]),
  );
  const host = {
    switchToHttp: () => ({
      getRequest: () => ({
        headers: normalizedHeaders,
        header: (name: string) => normalizedHeaders[name.toLowerCase()],
      }),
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

  it('localizes error envelopes with errorCode and messageKey based on Accept-Language and request locale', () => {
    const filter = new ApiExceptionFilter();

    const enNotFound = createMockHost({ 'accept-language': 'en-US,en;q=0.9' });
    filter.catch(new NotFoundException(), enNotFound.host);
    expect(enNotFound.getStatus()).toBe(HttpStatus.NOT_FOUND);
    expect(enNotFound.getBody()).toMatchObject({
      success: false,
      errorCode: 'NOT_FOUND',
      messageKey: 'error.NOT_FOUND',
      message: 'Resource not found',
    });

    const zhDefaultForbidden = createMockHost();
    filter.catch(new ForbiddenException(), zhDefaultForbidden.host);
    expect(zhDefaultForbidden.getStatus()).toBe(HttpStatus.FORBIDDEN);
    expect(zhDefaultForbidden.getBody()).toMatchObject({
      success: false,
      errorCode: 'FORBIDDEN',
      messageKey: 'error.FORBIDDEN',
      message: '没有权限执行该操作',
    });

    const enRateLimited = createMockHost({ 'accept-language': 'en' });
    filter.catch(
      new HttpException(
        { errorCode: 'RATE_LIMITED', messageKey: 'error.RATE_LIMITED' },
        HttpStatus.TOO_MANY_REQUESTS,
      ),
      enRateLimited.host,
    );
    expect(enRateLimited.getStatus()).toBe(HttpStatus.TOO_MANY_REQUESTS);
    expect(enRateLimited.getBody()).toMatchObject({
      success: false,
      errorCode: 'RATE_LIMITED',
      messageKey: 'error.RATE_LIMITED',
      message: 'Too many requests, please try again later',
    });

    const zhConflictOverride = createMockHost({ 'accept-language': 'en-US' });
    runWithLocale('en', () => {
      setRequestLocale('zh-CN');
      expect(currentLocale()).toBe('zh-CN');
      filter.catch(
        new ConflictException({ errorCode: 'CONFLICT', messageKey: 'error.CONFLICT' }),
        zhConflictOverride.host,
      );
    });
    expect(zhConflictOverride.getBody()).toMatchObject({
      success: false,
      errorCode: 'CONFLICT',
      messageKey: 'error.CONFLICT',
      message: '资源状态冲突',
    });

    // ZodValidationPipe integrates cleanly with localized ApiExceptionFilter
    const pipe = new ZodValidationPipe(z.object({ count: z.number().int().positive() }).strict());
    let thrown: unknown;
    try {
      pipe.transform({ count: 0 });
    } catch (err) {
      thrown = err;
    }
    const zhValidation = createMockHost({ 'accept-language': 'zh-CN' });
    filter.catch(thrown, zhValidation.host);
    expect(zhValidation.getBody()).toMatchObject({
      success: false,
      errorCode: 'VALIDATION_ERROR',
      messageKey: 'error.VALIDATION_ERROR',
      message: '请求参数校验失败',
    });
  });

  it('invokes optional ForbiddenAuditHook on 403 without leaking auditContext or breaking on hook failure', async () => {
    const events: ForbiddenAuditEvent[] = [];
    const hook: ForbiddenAuditHook = {
      onForbidden: async (event) => {
        events.push(event);
      },
    };
    const filter = new ApiExceptionFilter(hook);

    // Non-403 does not trigger hook
    const notFoundMock = createMockHost();
    await filter.catch(new NotFoundException(), notFoundMock.host);
    expect(events).toHaveLength(0);

    // 403 triggers hook and strips auditContext from HTTP payload
    const forbiddenMock = createMockHost({ 'accept-language': 'en' });
    await filter.catch(
      new ForbiddenException({
        errorCode: 'FORBIDDEN',
        messageKey: 'error.FORBIDDEN',
        auditContext: {
          action: 'authz.permission_denied',
          requiredPermissions: ['role.manage'],
          missingPermissions: ['role.manage'],
        },
      }),
      forbiddenMock.host,
    );

    expect(forbiddenMock.getStatus()).toBe(HttpStatus.FORBIDDEN);
    const body = forbiddenMock.getBody() as Record<string, unknown>;
    expect(body).toMatchObject({
      success: false,
      errorCode: 'FORBIDDEN',
      messageKey: 'error.FORBIDDEN',
      message: 'Permission denied',
    });
    expect(body.auditContext).toBeUndefined();
    expect(events).toHaveLength(1);
    expect(events[0]?.errorCode).toBe('FORBIDDEN');
    expect(events[0]?.detail).toEqual({
      action: 'authz.permission_denied',
      requiredPermissions: ['role.manage'],
      missingPermissions: ['role.manage'],
    });

    // Failing hook is best-effort and still sends 403 response
    const brokenHook: ForbiddenAuditHook = {
      onForbidden: async () => {
        throw new Error('audit DB unavailable');
      },
    };
    const resilientFilter = new ApiExceptionFilter(brokenHook);
    const resilientMock = createMockHost({ 'accept-language': 'en' });
    const logSpy = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    try {
      await resilientFilter.catch(new ForbiddenException(), resilientMock.host);
    } finally {
      logSpy.mockRestore();
    }
    expect(resilientMock.getStatus()).toBe(HttpStatus.FORBIDDEN);
    expect(resilientMock.getBody()).toMatchObject({
      success: false,
      errorCode: 'FORBIDDEN',
    });
  });
});
