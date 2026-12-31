import {
  AccessAuditQuerySchema,
  OperationAuditQuerySchema,
  type AccessAuditListResponse,
  type AccessAuditQuery,
  type AuditRetentionPurgeResponse,
  type OperationAuditListResponse,
  type OperationAuditQuery,
} from '@abi/shared';
import {
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import { ZodValidationPipe } from '../../core/http/zod-validation.pipe.js';
import { CurrentAuth, type AuthContext } from '../../identity/auth-context.js';
import { AuthGuard } from '../../identity/auth.guard.js';
import { PermissionGuard, RequirePermissions } from '../../identity/permission.guard.js';
import { extractClientIp, extractUserAgent } from '../../identity/token.util.js';
import { AuditQueryService } from './audit-query.service.js';
import { AuditRetentionService } from './audit-retention.service.js';

@Controller('audit')
@UseGuards(AuthGuard, PermissionGuard)
export class AuditController {
  constructor(
    @Inject(AuditQueryService) private readonly queryService: AuditQueryService,
    @Inject(AuditRetentionService) private readonly retentionService: AuditRetentionService,
  ) {}

  @Get('operations')
  @RequirePermissions('audit.read')
  async listOperations(
    @Query(new ZodValidationPipe(OperationAuditQuerySchema)) query: OperationAuditQuery,
  ): Promise<OperationAuditListResponse> {
    return this.queryService.queryOperationLogs(query);
  }

  @Get('access')
  @RequirePermissions('audit.read')
  async listAccess(
    @Query(new ZodValidationPipe(AccessAuditQuerySchema)) query: AccessAuditQuery,
  ): Promise<AccessAuditListResponse> {
    return this.queryService.queryAccessLogs(query);
  }

  @Post('retention/purge')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions('system.settings.write')
  async purgeExpired(
    @CurrentAuth() auth: AuthContext,
    @Req() request: Request,
  ): Promise<AuditRetentionPurgeResponse> {
    const rawPath = request.originalUrl ?? request.url ?? request.path ?? null;
    const httpPath = rawPath ? (rawPath.split('?')[0] ?? rawPath) : null;

    return this.retentionService.purgeExpiredLogs(undefined, {
      userId: auth.userId,
      username: auth.username,
      httpMethod: request.method ?? 'POST',
      httpPath,
      ipAddress: extractClientIp(request),
      userAgent: extractUserAgent(request),
    });
  }
}
