import {
  ChangePasswordRequestSchema,
  LoginRequestSchema,
  UpdateProfileRequestSchema,
  type AuthMeResponse,
  type AuthSessionsResponse,
  type AuthTokenResponse,
  type ChangePasswordRequest,
  type LoginRequest,
  type LogoutResponse,
  type RevokeSessionResponse,
  type UpdateProfileRequest,
} from '@abi/shared';
import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Patch,
  Post,
  Req,
  Res,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { ZodValidationPipe } from '../core/http/zod-validation.pipe.js';
import { CurrentAuth, authContextToUser, type AuthContext } from './auth-context.js';
import { AuthGuard, extractBearerToken } from './auth.guard.js';
import { AuthService } from './auth.service.js';
import { RateLimit, RateLimitGuard, getRequestRateLimitKey } from './rate-limit.guard.js';
import { SessionService } from './session.service.js';
import { REFRESH_COOKIE_NAME, extractClientIp, extractUserAgent } from './token.util.js';

function readRefreshCookie(request: Request): string | undefined {
  const cookies = request.cookies as Record<string, unknown> | undefined;
  const raw = cookies?.[REFRESH_COOKIE_NAME];
  return typeof raw === 'string' ? raw : undefined;
}

@Controller('auth')
export class AuthController {
  constructor(
    @Inject(AuthService) private readonly authService: AuthService,
    @Inject(SessionService) private readonly sessions: SessionService,
  ) {}

  @Post('login')
  @HttpCode(HttpStatus.OK)
  @UseGuards(RateLimitGuard)
  @RateLimit({
    scope: 'auth.login',
    eventType: 'auth.login',
    keyExtractor: (req) => {
      const body = req.body as Record<string, unknown> | undefined;
      return typeof body?.username === 'string' && body.username.trim().length > 0
        ? body.username.trim().toLowerCase()
        : 'unknown';
    },
    usernameExtractor: (req) => {
      const body = req.body as Record<string, unknown> | undefined;
      return typeof body?.username === 'string' ? body.username.trim().slice(0, 128) : null;
    },
  })
  async login(
    @Body(new ZodValidationPipe(LoginRequestSchema)) body: LoginRequest,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<AuthTokenResponse> {
    const result = await this.authService.login(
      body,
      {
        ipAddress: extractClientIp(request),
        userAgent: extractUserAgent(request),
      },
      getRequestRateLimitKey(request),
    );

    this.sessions.setRefreshCookie(response, request, result.refreshToken, result.refreshExpiresAt);

    return {
      accessToken: result.accessToken,
      expiresIn: result.expiresIn,
      sessionId: result.sessionId,
      user: result.user,
    };
  }

  @Post('refresh')
  @HttpCode(HttpStatus.OK)
  @UseGuards(RateLimitGuard)
  @RateLimit({
    scope: 'auth.refresh',
    eventType: 'auth.refresh',
    keyExtractor: () => 'refresh',
  })
  async refresh(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<AuthTokenResponse> {
    try {
      const result = await this.authService.refresh(
        readRefreshCookie(request),
        {
          ipAddress: extractClientIp(request),
          userAgent: extractUserAgent(request),
        },
        getRequestRateLimitKey(request),
      );

      this.sessions.setRefreshCookie(
        response,
        request,
        result.refreshToken,
        result.refreshExpiresAt,
      );

      return {
        accessToken: result.accessToken,
        expiresIn: result.expiresIn,
        sessionId: result.sessionId,
        user: result.user,
      };
    } catch (error) {
      if (error instanceof UnauthorizedException) {
        this.sessions.clearRefreshCookie(response, request);
      }
      throw error;
    }
  }

  @Post('logout')
  @HttpCode(HttpStatus.OK)
  async logout(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<LogoutResponse> {
    await this.authService.logout(extractBearerToken(request), readRefreshCookie(request), {
      ipAddress: extractClientIp(request),
      userAgent: extractUserAgent(request),
    });

    this.sessions.clearRefreshCookie(response, request);
    return { loggedOut: true };
  }

  @Get('me')
  @UseGuards(AuthGuard)
  me(@CurrentAuth() auth: AuthContext): AuthMeResponse {
    return {
      user: authContextToUser(auth),
      sessionId: auth.sessionId,
    };
  }

  @Patch('me')
  @UseGuards(AuthGuard)
  async updateMe(
    @CurrentAuth() auth: AuthContext,
    @Body(new ZodValidationPipe(UpdateProfileRequestSchema)) body: UpdateProfileRequest,
    @Req() request: Request,
  ): Promise<AuthMeResponse> {
    return this.authService.updateProfile(auth, body, {
      ipAddress: extractClientIp(request),
      userAgent: extractUserAgent(request),
    });
  }

  @Post('password')
  @HttpCode(HttpStatus.OK)
  @UseGuards(AuthGuard)
  async changePassword(
    @CurrentAuth() auth: AuthContext,
    @Body(new ZodValidationPipe(ChangePasswordRequestSchema)) body: ChangePasswordRequest,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<AuthTokenResponse> {
    const result = await this.authService.changePassword(auth, body, {
      ipAddress: extractClientIp(request),
      userAgent: extractUserAgent(request),
    });

    this.sessions.setRefreshCookie(response, request, result.refreshToken, result.refreshExpiresAt);

    return {
      accessToken: result.accessToken,
      expiresIn: result.expiresIn,
      sessionId: result.sessionId,
      user: result.user,
    };
  }

  @Get('sessions')
  @UseGuards(AuthGuard)
  async listSessions(@CurrentAuth() auth: AuthContext): Promise<AuthSessionsResponse> {
    return this.authService.listSessions(auth);
  }

  @Delete('sessions/:id')
  @UseGuards(AuthGuard)
  async revokeSession(
    @CurrentAuth() auth: AuthContext,
    @Param('id', new ZodValidationPipe(z.string().uuid())) sessionId: string,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<RevokeSessionResponse> {
    const result = await this.authService.revokeOwnedSession(auth, sessionId, {
      ipAddress: extractClientIp(request),
      userAgent: extractUserAgent(request),
    });

    if (result.isCurrent) {
      this.sessions.clearRefreshCookie(response, request);
    }

    return result;
  }
}
