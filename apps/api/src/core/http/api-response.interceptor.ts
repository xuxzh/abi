import type { ApiSuccessEnvelope } from '@abi/shared';
import {
  Inject,
  Injectable,
  type CallHandler,
  type ExecutionContext,
  type NestInterceptor,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { map, type Observable } from 'rxjs';
import { currentTraceId } from './request-context.js';

export const RAW_RESPONSE_KEY = Symbol('RAW_RESPONSE');

@Injectable()
export class ApiResponseInterceptor implements NestInterceptor {
  constructor(@Inject(Reflector) private readonly reflector: Reflector) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const isRaw = this.reflector.getAllAndOverride<boolean>(RAW_RESPONSE_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isRaw) {
      return next.handle();
    }

    return next.handle().pipe(
      map((data: unknown): ApiSuccessEnvelope<unknown> => {
        const traceId = currentTraceId();
        return {
          success: true,
          code: 0,
          data,
          ...(traceId ? { traceId } : {}),
          timestamp: new Date().toISOString(),
        };
      }),
    );
  }
}
