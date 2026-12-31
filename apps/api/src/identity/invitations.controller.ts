import {
  AcceptInvitationRequestSchema,
  CreateInvitationRequestSchema,
  InvitationListQuerySchema,
  type AcceptInvitationRequest,
  type AuthTokenResponse,
  type CreateInvitationRequest,
  type CreateInvitationResponse,
  type InvitationListQuery,
  type InvitationListResponse,
  type InvitationPreviewResponse,
  type InvitationSummary,
} from '@abi/shared';
import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { ZodValidationPipe } from '../core/http/zod-validation.pipe.js';
import { CurrentAuth, type AuthContext } from './auth-context.js';
import { AuthGuard } from './auth.guard.js';
import { InvitationsService } from './invitations.service.js';
import { PermissionGuard, RequirePermissions } from './permission.guard.js';
import { RateLimit, RateLimitGuard, getRequestRateLimitKey } from './rate-limit.guard.js';
import type { RoleMutationAuditMeta } from './roles.service.js';
import { SessionService } from './session.service.js';
import { extractClientIp, extractUserAgent } from './token.util.js';

const UuidParamSchema = z.string().uuid('Invalid UUID identifier');
const InviteTokenParamSchema = z.string().trim().min(1).max(256);

function buildMutationMeta(request: Request): RoleMutationAuditMeta {
  const rawPath = request.originalUrl ?? request.url ?? request.path ?? '';
  return {
    httpMethod: request.method,
    httpPath: rawPath.split('?')[0] ?? rawPath,
    ipAddress: extractClientIp(request),
    userAgent: extractUserAgent(request),
  };
}

@Controller('invitations')
@UseGuards(AuthGuard, PermissionGuard)
export class InvitationsController {
  constructor(@Inject(InvitationsService) private readonly invitations: InvitationsService) {}

  @Get()
  @RequirePermissions('user.manage')
  async listInvitations(
    @Query(new ZodValidationPipe(InvitationListQuerySchema)) query: InvitationListQuery,
  ): Promise<InvitationListResponse> {
    return this.invitations.listInvitations(query);
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions('user.manage')
  async createInvitation(
    @Body(new ZodValidationPipe(CreateInvitationRequestSchema)) body: CreateInvitationRequest,
    @CurrentAuth() auth: AuthContext,
    @Req() request: Request,
  ): Promise<CreateInvitationResponse> {
    return this.invitations.createInvitation(body, auth, buildMutationMeta(request));
  }

  @Post(':id/revoke')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions('user.manage')
  async revokeInvitation(
    @Param('id', new ZodValidationPipe(UuidParamSchema)) invitationId: string,
    @CurrentAuth() auth: AuthContext,
    @Req() request: Request,
  ): Promise<InvitationSummary> {
    return this.invitations.revokeInvitation(invitationId, auth, buildMutationMeta(request));
  }
}

@Controller('auth/invitations')
export class PublicInvitationsController {
  constructor(
    @Inject(InvitationsService) private readonly invitations: InvitationsService,
    @Inject(SessionService) private readonly sessions: SessionService,
  ) {}

  @Get(':token')
  @UseGuards(RateLimitGuard)
  @RateLimit({
    scope: 'auth.invitation.preview',
    eventType: 'auth.invitation.preview',
    keyExtractor: () => 'preview',
  })
  async previewInvitation(
    @Param('token', new ZodValidationPipe(InviteTokenParamSchema)) token: string,
    @Req() request: Request,
  ): Promise<InvitationPreviewResponse> {
    return this.invitations.previewInvitation(
      token,
      {
        ipAddress: extractClientIp(request),
        userAgent: extractUserAgent(request),
      },
      getRequestRateLimitKey(request),
    );
  }

  @Post(':token/accept')
  @HttpCode(HttpStatus.CREATED)
  @UseGuards(RateLimitGuard)
  @RateLimit({
    scope: 'auth.invitation.accept',
    eventType: 'auth.invitation.accept',
    keyExtractor: () => 'accept',
    usernameExtractor: (req) => {
      const body = req.body as Record<string, unknown> | undefined;
      return typeof body?.username === 'string' ? body.username.trim().slice(0, 128) : null;
    },
  })
  async acceptInvitation(
    @Param('token', new ZodValidationPipe(InviteTokenParamSchema)) token: string,
    @Body(new ZodValidationPipe(AcceptInvitationRequestSchema)) body: AcceptInvitationRequest,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<AuthTokenResponse> {
    const result = await this.invitations.acceptInvitation(
      token,
      body,
      buildMutationMeta(request),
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
