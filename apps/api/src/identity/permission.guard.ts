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
import { getRequestAuth } from './auth-context.js';
import { AuthorizationService } from './authorization.service.js';

export const REQUIRED_PERMISSIONS_META_KEY = 'abi:required_permissions';

export function RequirePermissions(...permissions: FunctionPermission[]) {
  return SetMetadata(REQUIRED_PERMISSIONS_META_KEY, permissions);
}

@Injectable()
export class PermissionGuard implements CanActivate {
  constructor(
    @Inject(Reflector) private readonly reflector: Reflector,
    @Inject(AuthorizationService) private readonly authz: AuthorizationService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const required = this.reflector.getAllAndOverride<FunctionPermission[] | undefined>(
      REQUIRED_PERMISSIONS_META_KEY,
      [context.getHandler(), context.getClass()],
    );

    if (!required || required.length === 0) {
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

    const result = await this.authz.checkPermissions(auth.userId, required);
    if (!result.allowed) {
      throw new ForbiddenException({
        errorCode: 'FORBIDDEN',
        messageKey: 'error.FORBIDDEN',
        auditContext: {
          action: 'authz.permission_denied',
          requiredPermissions: [...required],
          missingPermissions: result.missing,
        },
      });
    }

    return true;
  }
}
