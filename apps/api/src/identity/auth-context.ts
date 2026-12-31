import type { AuthUser, AuthUserRole, FunctionPermission, Locale, UserStatus } from '@abi/shared';
import { createParamDecorator, type ExecutionContext } from '@nestjs/common';
import type { Request } from 'express';

export interface AuthContext {
  readonly userId: string;
  readonly sessionId: string;
  readonly tokenFamilyId: string;
  readonly username: string;
  readonly displayName: string;
  readonly email: string | null;
  readonly status: UserStatus;
  readonly locale: Locale | null;
  readonly roles: readonly AuthUserRole[];
  readonly permissions: readonly FunctionPermission[];
}

export function authContextToUser(auth: AuthContext): AuthUser {
  return {
    id: auth.userId,
    username: auth.username,
    displayName: auth.displayName,
    email: auth.email,
    status: auth.status,
    locale: auth.locale,
    roles: [...auth.roles],
    permissions: [...auth.permissions],
  };
}

const AUTH_CONTEXT_SYMBOL = Symbol('ABI_AUTH_CONTEXT');

interface RequestWithAuth extends Request {
  [AUTH_CONTEXT_SYMBOL]?: AuthContext;
}

export function setRequestAuth(request: Request, auth: AuthContext): void {
  (request as RequestWithAuth)[AUTH_CONTEXT_SYMBOL] = auth;
}

export function getRequestAuth(request: Request): AuthContext | undefined {
  return (request as RequestWithAuth)[AUTH_CONTEXT_SYMBOL];
}

export const CurrentAuth = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): AuthContext => {
    const request = ctx.switchToHttp().getRequest<Request>();
    const auth = getRequestAuth(request);
    if (!auth) {
      throw new Error('CurrentAuth decorator used without AuthGuard');
    }
    return auth;
  },
);
