import { Inject, Injectable } from '@nestjs/common';
import type {
  ForbiddenAuditEvent,
  ForbiddenAuditHook,
} from '../core/http/forbidden-audit.hook.js';
import { AuditWriteService } from '../system/audit/audit-write.service.js';
import { getRequestAuth } from './auth-context.js';
import { extractClientIp, extractUserAgent } from './token.util.js';

@Injectable()
export class ForbiddenAuditListener implements ForbiddenAuditHook {
  constructor(@Inject(AuditWriteService) private readonly audit: AuditWriteService) {}

  async onForbidden(event: ForbiddenAuditEvent): Promise<void> {
    const auth = getRequestAuth(event.request);
    const rawDetail = event.detail ?? {};
    const action =
      typeof rawDetail.action === 'string' && rawDetail.action.trim().length > 0
        ? rawDetail.action.trim()
        : 'authz.forbidden';
    const resourceKind =
      typeof rawDetail.resourceKind === 'string' && rawDetail.resourceKind.trim().length > 0
        ? rawDetail.resourceKind.trim()
        : null;
    const resourceId =
      typeof rawDetail.resourceId === 'string' && rawDetail.resourceId.trim().length > 0
        ? rawDetail.resourceId.trim()
        : null;

    const rawPath = event.request.originalUrl ?? event.request.url ?? event.request.path ?? null;
    const httpPath = rawPath ? (rawPath.split('?')[0] ?? rawPath) : null;

    await this.audit.recordOperationBestEffort({
      actorUserId: auth?.userId ?? null,
      actorUsername: auth?.username ?? null,
      action,
      resourceKind,
      resourceId,
      outcome: 'denied',
      httpMethod: event.request.method ?? null,
      httpPath,
      ipAddress: extractClientIp(event.request),
      userAgent: extractUserAgent(event.request),
      detail: {
        errorCode: event.errorCode,
        ...(event.messageKey ? { messageKey: event.messageKey } : {}),
        ...rawDetail,
      },
    });
  }
}
