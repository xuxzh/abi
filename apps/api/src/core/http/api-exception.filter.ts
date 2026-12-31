import {
  ApiErrorCodeSchema,
  FieldErrorSchema,
  type ApiErrorCode,
  type ApiErrorEnvelope,
  type FieldError,
} from '@abi/shared';
import {
  ArgumentsHost,
  Catch,
  HttpException,
  HttpStatus,
  Logger,
  type ExceptionFilter,
} from '@nestjs/common';
import type { Response } from 'express';
import { currentTraceId } from './request-context.js';

export function redactSensitiveText(input: string): string {
  return input
    .replace(/\b(?:postgres(?:ql)?|mysql|mssql|sqlserver|dm|oracle):\/\/[^\s"'<>]+/gi, '[REDACTED_DB_URL]')
    .replace(/\bBearer\s+[A-Za-z0-9\-._~+/]+=*/gi, 'Bearer [REDACTED]')
    .replace(
      /(password|secret|token|key)\s*([:=])\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
      '$1$2[REDACTED]',
    );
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
  private readonly logger = new Logger(ApiExceptionFilter.name);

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
        const parsedCode = ApiErrorCodeSchema.safeParse(record.errorCode);
        if (parsedCode.success) {
          errorCode = parsedCode.data;
        }
        if (typeof record.message === 'string') {
          message = redactSensitiveText(record.message);
        } else if (Array.isArray(record.message)) {
          message = redactSensitiveText(record.message.join('; '));
        }
        const parsedErrors = FieldErrorSchema.array().safeParse(record.errors);
        if (parsedErrors.success) {
          errors = parsedErrors.data.map((err) => ({
            ...err,
            message: redactSensitiveText(err.message),
          }));
        }
      }
    } else if (exception instanceof Error) {
      // Never leak raw unexpected error messages (which may hold connection details) to clients.
      this.logger.error(
        `Unhandled error (traceId=${traceId ?? 'none'}): ${redactSensitiveText(exception.message)}`,
      );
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
