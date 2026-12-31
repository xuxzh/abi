import {
  Inject,
  Injectable,
  UnauthorizedException,
  type CanActivate,
  type ExecutionContext,
} from '@nestjs/common';
import type { Request } from 'express';
import { setRequestLocale } from '../core/http/request-context.js';
import { setRequestAuth } from './auth-context.js';
import { SessionService } from './session.service.js';

export function extractBearerToken(request: Request): string | null {
  const header = request.header('authorization');
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  const token = match?.[1]?.trim();
  return token && token.length > 0 ? token : null;
}

@Injectable()
export class AuthGuard implements CanActivate {
  constructor(@Inject(SessionService) private readonly sessions: SessionService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<Request>();
    const token = extractBearerToken(request);
    if (!token) {
      throw new UnauthorizedException({
        errorCode: 'UNAUTHORIZED',
        messageKey: 'error.UNAUTHORIZED',
      });
    }

    const payload = await this.sessions.verifyAccessToken(token);
    if (!payload) {
      throw new UnauthorizedException({
        errorCode: 'UNAUTHORIZED',
        messageKey: 'error.UNAUTHORIZED',
      });
    }

    const auth = await this.sessions.validateSession(payload.sub, payload.sid);
    if (!auth) {
      throw new UnauthorizedException({
        errorCode: 'UNAUTHORIZED',
        messageKey: 'error.UNAUTHORIZED',
      });
    }

    setRequestAuth(request, auth);
    if (auth.locale) {
      setRequestLocale(auth.locale);
    }

    return true;
  }
}
