import { Injectable, Logger } from '@nestjs/common';

export type SecurityInvalidationEvent =
  | { readonly type: 'user_disabled'; readonly userId: string }
  | { readonly type: 'session_revoked'; readonly userId?: string; readonly sessionId?: string }
  | { readonly type: 'user_roles_changed'; readonly userId: string }
  | { readonly type: 'role_permissions_changed'; readonly roleId: string }
  | { readonly type: 'role_members_changed'; readonly roleId: string; readonly userIds: readonly string[] }
  | { readonly type: 'role_deleted'; readonly roleId: string }
  | { readonly type: 'model_grant_revoked'; readonly modelId: string; readonly roleId: string }
  | {
      readonly type: 'model_changed';
      readonly modelId: string;
      readonly providerId: string;
      readonly reason: 'disabled' | 'archived' | 'config_changed';
    }
  | {
      readonly type: 'provider_changed';
      readonly providerId: string;
      readonly reason: 'disabled' | 'archived' | 'config_changed';
    };

export type SecurityInvalidationListener = (event: SecurityInvalidationEvent) => void;

/**
 * Lightweight in-process bus for immediate re-verification notifications when
 * users, roles, model grants, models, or provider configurations change (ADR 0004 Q16/Q35).
 *
 * Listeners MUST re-verify effective eligibility against PostgreSQL rather than
 * blindly aborting (e.g. a multi-role user may still retain a valid grant via another role).
 */
@Injectable()
export class SecurityInvalidationService {
  private readonly logger = new Logger(SecurityInvalidationService.name);
  private readonly listeners = new Set<SecurityInvalidationListener>();

  subscribe(listener: SecurityInvalidationListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  emit(event: SecurityInvalidationEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (error) {
        const msg = error instanceof Error ? error.message : 'unknown listener error';
        this.logger.warn(`SecurityInvalidation listener failed for ${event.type}: ${msg}`);
      }
    }
  }
}
