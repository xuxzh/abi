import {
  ApiErrorCodeSchema,
  FieldErrorSchema,
  SqlErrorLocationSchema,
  getDefaultErrorMessage,
  resolveLocale,
  translateSharedMessage,
  type ApiErrorCode,
  type ApiErrorEnvelope,
  type FieldError,
  type Locale,
  type SqlErrorLocation,
} from '@abi/shared';
import {
  ArgumentsHost,
  Catch,
  HttpException,
  HttpStatus,
  Inject,
  Logger,
  Optional,
  type ExceptionFilter,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { redactSensitiveText } from '../security/redact.js';
import { resolveInstanceDefaultLocale } from './default-locale.hook.js';
import {
  FORBIDDEN_AUDIT_HOOK,
  type ForbiddenAuditEvent,
  type ForbiddenAuditHook,
} from './forbidden-audit.hook.js';
import { currentLocale, currentTraceId } from './request-context.js';

const DEFAULT_NEST_MESSAGES = new Set([
  'Bad Request',
  'Unauthorized',
  'Forbidden',
  'Not Found',
  'Conflict',
  'Too Many Requests',
  'Internal Server Error',
  'Service Unavailable',
]);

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
    case HttpStatus.TOO_MANY_REQUESTS:
      return 'RATE_LIMITED';
    case HttpStatus.SERVICE_UNAVAILABLE:
      return 'SERVICE_UNAVAILABLE';
    default:
      return 'INTERNAL_ERROR';
  }
}

function resolveRequestLocale(request: Request | undefined): Locale {
  const ctxLocale = currentLocale();
  if (ctxLocale) {
    return ctxLocale;
  }
  const acceptLanguage =
    typeof request?.header === 'function'
      ? request.header('accept-language')
      : typeof request?.headers?.['accept-language'] === 'string'
        ? request.headers['accept-language']
        : undefined;
  return resolveLocale({
    acceptLanguage,
    instanceDefaultLocale: resolveInstanceDefaultLocale(),
  });
}

function isDefaultNestRouteNotFound(status: number, message: string): boolean {
  return status === HttpStatus.NOT_FOUND && message.startsWith('Cannot ');
}

@Catch()
export class ApiExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(ApiExceptionFilter.name);

  constructor(
    @Optional()
    @Inject(FORBIDDEN_AUDIT_HOOK)
    private readonly forbiddenAuditHook?: ForbiddenAuditHook,
  ) {}

  catch(exception: unknown, host: ArgumentsHost): void | Promise<void> {
    const http = host.switchToHttp();
    const request = typeof http.getRequest === 'function' ? http.getRequest<Request>() : undefined;
    const response = http.getResponse<Response>();
    const traceId = currentTraceId();
    const locale = resolveRequestLocale(request);
    const timestamp = new Date().toISOString();

    let status = HttpStatus.INTERNAL_SERVER_ERROR;
    let errorCode: ApiErrorCode = 'INTERNAL_ERROR';
    let messageKey: string | undefined = 'error.INTERNAL_ERROR';
    let message = getDefaultErrorMessage(locale, 'INTERNAL_ERROR');
    let errors: FieldError[] | undefined;
    let sqlLocation: SqlErrorLocation | undefined;
    let auditDetail: Record<string, unknown> | undefined;
    let retryAfterSeconds: number | undefined;

    if (exception instanceof HttpException) {
      status = exception.getStatus();
      errorCode = mapStatusToErrorCode(status);
      const defaultKey = `error.${errorCode}`;
      const defaultMessage = getDefaultErrorMessage(locale, errorCode);
      messageKey = undefined;
      message = defaultMessage;

      const body = exception.getResponse();
      if (typeof body === 'string') {
        if (DEFAULT_NEST_MESSAGES.has(body) || isDefaultNestRouteNotFound(status, body)) {
          messageKey = defaultKey;
          message = defaultMessage;
        } else {
          message = redactSensitiveText(body);
        }
      } else if (body && typeof body === 'object') {
        const record = body as Record<string, unknown>;
        const parsedCode = ApiErrorCodeSchema.safeParse(record.errorCode);
        if (parsedCode.success) {
          errorCode = parsedCode.data;
        }

        const effectiveDefaultKey = `error.${errorCode}`;
        const effectiveDefaultMessage = getDefaultErrorMessage(locale, errorCode);

        const explicitKey =
          typeof record.messageKey === 'string' && record.messageKey.trim().length > 0
            ? record.messageKey.trim()
            : undefined;

        const rawMessage =
          typeof record.message === 'string'
            ? record.message
            : Array.isArray(record.message)
              ? record.message.join('; ')
              : undefined;

        const isDefaultNestMessage =
          rawMessage !== undefined &&
          (DEFAULT_NEST_MESSAGES.has(rawMessage) || isDefaultNestRouteNotFound(status, rawMessage));

        if (explicitKey) {
          messageKey = explicitKey;
          if (rawMessage && !isDefaultNestMessage) {
            message = redactSensitiveText(rawMessage);
          } else {
            message = translateSharedMessage(locale, explicitKey, effectiveDefaultMessage);
          }
        } else if (!rawMessage || isDefaultNestMessage) {
          messageKey = effectiveDefaultKey;
          message = effectiveDefaultMessage;
        } else {
          message = redactSensitiveText(rawMessage);
        }

        const parsedErrors = FieldErrorSchema.array().safeParse(record.errors);
        if (parsedErrors.success) {
          errors = parsedErrors.data.map((err) => ({
            ...err,
            message: redactSensitiveText(err.message),
          }));
        }

        const parsedSqlLocation = SqlErrorLocationSchema.safeParse(record.sqlLocation);
        if (parsedSqlLocation.success) {
          sqlLocation = parsedSqlLocation.data;
        }

        if (
          record.auditContext &&
          typeof record.auditContext === 'object' &&
          !Array.isArray(record.auditContext)
        ) {
          auditDetail = record.auditContext as Record<string, unknown>;
        }

        if (
          status === HttpStatus.TOO_MANY_REQUESTS &&
          typeof record.retryAfterSeconds === 'number' &&
          Number.isFinite(record.retryAfterSeconds) &&
          record.retryAfterSeconds > 0
        ) {
          retryAfterSeconds = Math.ceil(record.retryAfterSeconds);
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
      ...(messageKey ? { messageKey } : {}),
      message,
      ...(errors ? { errors } : {}),
      ...(sqlLocation ? { sqlLocation } : {}),
      ...(traceId ? { traceId } : {}),
      timestamp,
    };

    if (status === HttpStatus.FORBIDDEN && request && this.forbiddenAuditHook) {
      const event: ForbiddenAuditEvent = {
        request,
        errorCode,
        ...(messageKey ? { messageKey } : {}),
        ...(auditDetail ? { detail: auditDetail } : {}),
      };
      return this.dispatchForbiddenHookAndReply(event, response, status, payload);
    }

    if (retryAfterSeconds !== undefined) {
      response.setHeader('Retry-After', String(retryAfterSeconds));
    }

    response.status(status).json(payload);
  }

  private async dispatchForbiddenHookAndReply(
    event: ForbiddenAuditEvent,
    response: Response,
    status: number,
    payload: ApiErrorEnvelope,
  ): Promise<void> {
    try {
      await this.forbiddenAuditHook?.onForbidden(event);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown forbidden audit hook error';
      this.logger.error(`Forbidden audit hook failed: ${redactSensitiveText(message)}`);
    }
    response.status(status).json(payload);
  }
}
