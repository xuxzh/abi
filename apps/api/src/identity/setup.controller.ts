import {
  BootstrapRequestSchema,
  type AuthTokenResponse,
  type BootstrapRequest,
  type SetupStatusResponse,
} from '@abi/shared';
import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Post,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { ZodValidationPipe } from '../core/http/zod-validation.pipe.js';
import { RateLimit, RateLimitGuard, getRequestRateLimitKey } from './rate-limit.guard.js';
import { SessionService } from './session.service.js';
import { SetupService } from './setup.service.js';
import { extractClientIp, extractUserAgent } from './token.util.js';

@Controller('setup')
export class SetupController {
  constructor(
    @Inject(SetupService) private readonly setupService: SetupService,
    @Inject(SessionService) private readonly sessions: SessionService,
  ) {}

  @Get('status')
  async status(): Promise<SetupStatusResponse> {
    return this.setupService.getStatus();
  }

  @Post('bootstrap')
  @HttpCode(HttpStatus.CREATED)
  @UseGuards(RateLimitGuard)
  @RateLimit({
    scope: 'setup.bootstrap',
    eventType: 'setup.bootstrap',
    keyExtractor: () => 'bootstrap',
    usernameExtractor: (req) => {
      const body = req.body as Record<string, unknown> | undefined;
      return typeof body?.username === 'string' ? body.username.trim().slice(0, 128) : null;
    },
  })
  async bootstrap(
    @Body(new ZodValidationPipe(BootstrapRequestSchema)) body: BootstrapRequest,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<AuthTokenResponse> {
    const result = await this.setupService.bootstrap(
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
}
