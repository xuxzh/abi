import {
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  SetMetadata,
  type CanActivate,
  type ExecutionContext,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request, Response } from 'express';
import { AuditWriteService } from '../system/audit/audit-write.service.js';
import { RateLimitService } from './rate-limit.service.js';
import { extractClientIp, extractUserAgent } from './token.util.js';

export interface RateLimitMetadata {
  readonly scope: string;
  readonly eventType?: string;
  readonly keyExtractor?: (request: Request) => string;
  readonly usernameExtractor?: (request: Request) => string | null;
}

export const RATE_LIMIT_META_KEY = Symbol('ABI_RATE_LIMIT_META');
const RATE_LIMIT_BUCKET_SYMBOL = Symbol('ABI_RATE_LIMIT_BUCKET');

interface RequestWithRateLimit extends Request {
  [RATE_LIMIT_BUCKET_SYMBOL]?: string;
}

export function RateLimit(options: RateLimitMetadata) {
  return SetMetadata(RATE_LIMIT_META_KEY, options);
}

export function getRequestRateLimitKey(request: Request): string | undefined {
  return (request as RequestWithRateLimit)[RATE_LIMIT_BUCKET_SYMBOL];
}

export function buildRateLimitBucketKey(scope: string, ipAddress: string | null, target: string): string {
  return `${scope}:${ipAddress ?? 'unknown'}:${target}`;
}

@Injectable()
export class RateLimitGuard implements CanActivate {
  constructor(
    @Inject(Reflector) private readonly reflector: Reflector,
    @Inject(RateLimitService) private readonly rateLimits: RateLimitService,
    @Inject(AuditWriteService) private readonly audit: AuditWriteService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const meta = this.reflector.getAllAndOverride<RateLimitMetadata | undefined>(
      RATE_LIMIT_META_KEY,
      [context.getHandler(), context.getClass()],
    );
    if (!meta) {
      return true;
    }

    const http = context.switchToHttp();
    const request = http.getRequest<Request>();
    const response = http.getResponse<Response>();
    const ipAddress = extractClientIp(request);
    const target = meta.keyExtractor ? meta.keyExtractor(request) : 'default';
    const bucketKey = buildRateLimitBucketKey(meta.scope, ipAddress, target);
    (request as RequestWithRateLimit)[RATE_LIMIT_BUCKET_SYMBOL] = bucketKey;

    const check = this.rateLimits.check(bucketKey);
    if (!check.allowed) {
      response.setHeader('Retry-After', String(check.retryAfterSeconds));
      await this.audit.recordAccessBestEffort({
        eventType: meta.eventType ?? meta.scope,
        usernameAttempted: meta.usernameExtractor ? meta.usernameExtractor(request) : null,
        outcome: 'denied',
        reasonCode: 'RATE_LIMITED',
        ipAddress,
        userAgent: extractUserAgent(request),
      });
      throw new HttpException(
        {
          errorCode: 'RATE_LIMITED',
          messageKey: 'auth.rateLimited',
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    return true;
  }
}
