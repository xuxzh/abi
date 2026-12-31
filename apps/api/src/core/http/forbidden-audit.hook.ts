import type { Request } from 'express';

export const FORBIDDEN_AUDIT_HOOK = Symbol('ABI_FORBIDDEN_AUDIT_HOOK');

export interface ForbiddenAuditEvent {
  readonly request: Request;
  readonly errorCode: string;
  readonly messageKey?: string;
  readonly detail?: Record<string, unknown>;
}

export interface ForbiddenAuditHook {
  onForbidden(event: ForbiddenAuditEvent): void | Promise<void>;
}
