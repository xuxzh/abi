import type { ApiErrorCode, ApiErrorEnvelope, FieldError } from '@abi/shared';
import {
  ArgumentsHost,
  Catch,
  HttpException,
  HttpStatus,
  type ExceptionFilter,
} from '@nestjs/common';
import type { Response } from 'express';
import { currentTraceId } from './request-context.js';

export function redactSensitiveText(input: string): string {
  return input
    .replace(/postgres(?:ql)?:\/\/[^\s"'<>]+/gi, '[REDACTED_DB_URL]')
    .replace(/(password|secret|token|key)\s*[:=]\s*[^\s,;]+/gi, '$1=[REDACTED]');
}

function mapStatusToErrorCode(status: number): ApiErrorCode {
  switch (status) {
    case HttpStatus.BAD_REQUEST:
      return 'VALIDATION_ERROR';
    case HttpStatus.UNAUTHORIZED:
      return 'UNAUTHORIZED';
    case HttpStatus.FORBIDDEN:
      return 'FORBIDDEN';
    case HttpStatus.NOT_FOUND:
      return 'NOT_FOUND';
    case HttpStatus.CONFLICT:
      return 'CONFLICT';
    case HttpStatus.SERVICE_UNAVAILABLE:
      return 'SERVICE_UNAVAILABLE';
    default:
      return 'INTERNAL_ERROR';
  }
}

@Catch()
export class ApiExceptionFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost): void {
    const response = host.switchToHttp().getResponse<Response>();
    const traceId = currentTraceId();
    const timestamp = new Date().toISOString();

    let status = HttpStatus.INTERNAL_SERVER_ERROR;
    let errorCode: ApiErrorCode = 'INTERNAL_ERROR';
    let message = 'Internal server error';
    let errors: FieldError[] | undefined;

    if (exception instanceof HttpException) {
      status = exception.getStatus();
      errorCode = mapStatusToErrorCode(status);
      const body = exception.getResponse();
      if (typeof body === 'string') {
        message = redactSensitiveText(body);
      } else if (body && typeof body === 'object') {
        const record = body as Record<string, unknown>;
        if (typeof record.errorCode === 'string') {
          errorCode = record.errorCode as ApiErrorCode;
        }
        if (typeof record.message === 'string') {
          message = redactSensitiveText(record.message);
        } else if (Array.isArray(record.message)) {
          message = redactSensitiveText(record.message.join('; '));
        }
        if (Array.isArray(record.errors)) {
          errors = record.errors as FieldError[];
        }
      }
    } else if (exception instanceof Error) {
      // Never leak raw unexpected error messages (which may hold connection details) to clients.
      console.error(`[api] unhandled error (traceId=${traceId ?? 'none'}):`, redactSensitiveText(exception.message));
    }

    const payload: ApiErrorEnvelope = {
      success: false,
      errorCode,
      message,
      ...(errors ? { errors } : {}),
      ...(traceId ? { traceId } : {}),
      timestamp,
    };

    response.status(status).json(payload);
  }
}
