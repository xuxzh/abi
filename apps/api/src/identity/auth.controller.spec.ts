import { UnauthorizedException } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants.js';
import type { Request, Response } from 'express';
import { describe, expect, it, vi } from 'vitest';
import { AuthController } from './auth.controller.js';
import type { AuthService } from './auth.service.js';
import { InvitationsController, PublicInvitationsController } from './invitations.controller.js';
import type { InvitationsService } from './invitations.service.js';
import { RATE_LIMIT_META_KEY, RateLimitGuard, type RateLimitMetadata } from './rate-limit.guard.js';
import type { SessionService } from './session.service.js';

function createMockRequest(overrides: Partial<Request> = {}): Request {
  return {
    method: 'POST',
    originalUrl: '/api/v1/auth/refresh',
    url: '/api/v1/auth/refresh',
    path: '/api/v1/auth/refresh',
    ip: '127.0.0.1',
    cookies: { abi_refresh_token: 'raw-refresh-cookie' },
    header: (name: string) => (name.toLowerCase() === 'user-agent' ? 'Vitest' : undefined),
    ...overrides,
  } as unknown as Request;
}

function createMockResponse(): Response {
  return {
    setHeader: vi.fn(),
  } as unknown as Response;
}

describe('AuthController refresh handling', () => {
  it('attaches RateLimitGuard metadata on POST /auth/refresh', () => {
    const guards = Reflect.getMetadata(GUARDS_METADATA, AuthController.prototype.refresh) as
      | unknown[]
      | undefined;
    const rateLimitMeta = Reflect.getMetadata(
      RATE_LIMIT_META_KEY,
      AuthController.prototype.refresh,
    ) as RateLimitMetadata | undefined;

    expect(guards).toContain(RateLimitGuard);
    expect(rateLimitMeta?.scope).toBe('auth.refresh');
  });

  it('clears refresh cookie on UnauthorizedException', async () => {
    const authService = {
      refresh: vi.fn().mockRejectedValue(
        new UnauthorizedException({
          errorCode: 'UNAUTHORIZED',
          messageKey: 'auth.invalidRefreshToken',
        }),
      ),
    } as unknown as AuthService;
    const clearRefreshCookie = vi.fn();
    const sessions = {
      clearRefreshCookie,
      setRefreshCookie: vi.fn(),
    } as unknown as SessionService;

    const controller = new AuthController(authService, sessions);
    const req = createMockRequest();
    const res = createMockResponse();

    await expect(controller.refresh(req, res)).rejects.toThrow(UnauthorizedException);
    expect(clearRefreshCookie).toHaveBeenCalledTimes(1);
  });

  it('does NOT clear refresh cookie on unexpected transient errors', async () => {
    const authService = {
      refresh: vi.fn().mockRejectedValue(new Error('PG connection reset')),
    } as unknown as AuthService;
    const clearRefreshCookie = vi.fn();
    const sessions = {
      clearRefreshCookie,
      setRefreshCookie: vi.fn(),
    } as unknown as SessionService;

    const controller = new AuthController(authService, sessions);
    const req = createMockRequest();
    const res = createMockResponse();

    await expect(controller.refresh(req, res)).rejects.toThrow('PG connection reset');
    expect(clearRefreshCookie).not.toHaveBeenCalled();
  });
});

describe('PublicInvitationsController audit path sanitization', () => {
  it('redacts raw invite token from httpPath passed to acceptInvitation', async () => {
    const rawToken = 'inv-super-secret-token-value-123456';
    const acceptInvitation = vi.fn().mockResolvedValue({
      accessToken: 'jwt',
      expiresIn: 900,
      sessionId: '11111111-1111-4111-8111-111111111111',
      refreshToken: 'ref',
      refreshExpiresAt: new Date(),
      user: {
        id: '22222222-2222-4222-8222-222222222222',
        username: 'alice',
        displayName: 'Alice',
        email: null,
        status: 'active',
        locale: null,
        roles: [],
        permissions: [],
      },
    });
    const invitations = { acceptInvitation } as unknown as InvitationsService;
    const sessions = { setRefreshCookie: vi.fn() } as unknown as SessionService;

    const controller = new PublicInvitationsController(invitations, sessions);
    const req = createMockRequest({
      originalUrl: `/api/v1/auth/invitations/${rawToken}/accept?foo=bar`,
      url: `/api/v1/auth/invitations/${rawToken}/accept?foo=bar`,
      path: `/api/v1/auth/invitations/${rawToken}/accept`,
    });
    const res = createMockResponse();

    await controller.acceptInvitation(
      rawToken,
      { username: 'alice', displayName: 'Alice', password: 'StrongPassword1!' },
      req,
      res,
    );

    expect(acceptInvitation).toHaveBeenCalledTimes(1);
    const passedMeta = acceptInvitation.mock.calls[0]?.[2] as { httpPath: string };
    expect(passedMeta.httpPath).toBe('/api/v1/auth/invitations/:token/accept');
    expect(passedMeta.httpPath).not.toContain(rawToken);
    expect(InvitationsController).toBeDefined();
  });
});
