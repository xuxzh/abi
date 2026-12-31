import type { FunctionPermission } from '@abi/shared';
import {
  ForbiddenException,
  Inject,
  Injectable,
  SetMetadata,
  UnauthorizedException,
  type CanActivate,
  type ExecutionContext,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';
import { AuthorizationService, getRequestAuth } from '../identity/index.js';

export const REQUIRED_ANY_PERMISSIONS_META_KEY = 'abi:required_any_permissions';

/**
 * Grants access when the authenticated user holds at least one listed
 * Function Permission (OR semantics), complementing M1's AND-only PermissionGuard.
 */
export function RequireAnyPermission(...permissions: FunctionPermission[]) {
  return SetMetadata(REQUIRED_ANY_PERMISSIONS_META_KEY, permissions);
}

@Injectable()
export class AnyPermissionGuard implements CanActivate {
  constructor(
    @Inject(Reflector) private readonly reflector: Reflector,
    @Inject(AuthorizationService) private readonly authz: AuthorizationService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const requiredAny = this.reflector.getAllAndOverride<FunctionPermission[] | undefined>(
      REQUIRED_ANY_PERMISSIONS_META_KEY,
      [context.getHandler(), context.getClass()],
    );

    if (!requiredAny || requiredAny.length === 0) {
      return true;
    }

    const request = context.switchToHttp().getRequest<Request>();
    const auth = getRequestAuth(request);
    if (!auth) {
      throw new UnauthorizedException({
        errorCode: 'UNAUTHORIZED',
        messageKey: 'error.UNAUTHORIZED',
      });
    }

    const effective = new Set(await this.authz.getEffectivePermissions(auth.userId));
    const allowed = requiredAny.some((permission) => effective.has(permission));
    if (!allowed) {
      throw new ForbiddenException({
        errorCode: 'FORBIDDEN',
        messageKey: 'error.FORBIDDEN',
        auditContext: {
          action: 'authz.permission_denied',
          requiredAnyPermissions: [...requiredAny],
        },
      });
    }

    return true;
  }
}
