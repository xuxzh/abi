import type {
  ClearConfirmedContextResponse,
  ConfirmedContextResponse,
  ConversationExplorationSummary,
  ExplorationClarification,
  ExplorationQueryResultReadResponse,
} from '@abi/shared';
import { Controller, Delete, Get, Inject, Param, Post, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { buildMutationMeta } from '../core/http/mutation-meta.js';
import { ZodValidationPipe } from '../core/http/zod-validation.pipe.js';
import {
  AuthGuard,
  CurrentAuth,
  PermissionGuard,
  RequirePermissions,
  type AuthContext,
} from '../identity/index.js';
import { ExplorationPersistenceService } from './exploration-persistence.service.js';

const UuidParamSchema = z.string().uuid('Invalid UUID');

@Controller()
@UseGuards(AuthGuard, PermissionGuard)
@RequirePermissions('chat.use')
export class ExplorationController {
  constructor(
    @Inject(ExplorationPersistenceService)
    private readonly exploration: ExplorationPersistenceService,
  ) {}

  @Get('exploration/results/:resultId')
  async readQueryResult(
    @Param('resultId', new ZodValidationPipe(UuidParamSchema)) resultId: string,
    @CurrentAuth() auth: AuthContext,
    @Req() request: Request,
  ): Promise<ExplorationQueryResultReadResponse> {
    return this.exploration.readQueryResult(auth, resultId, buildMutationMeta(request));
  }

  @Get('conversations/:conversationId/exploration')
  async getConversationExploration(
    @Param('conversationId', new ZodValidationPipe(UuidParamSchema)) conversationId: string,
    @CurrentAuth() auth: AuthContext,
    @Req() request: Request,
  ): Promise<ConversationExplorationSummary> {
    return this.exploration.getConversationExplorationSummary(
      auth,
      conversationId,
      buildMutationMeta(request),
    );
  }

  @Get('conversations/:conversationId/exploration/confirmed-context')
  async getConfirmedContext(
    @Param('conversationId', new ZodValidationPipe(UuidParamSchema)) conversationId: string,
    @CurrentAuth() auth: AuthContext,
    @Req() request: Request,
  ): Promise<ConfirmedContextResponse> {
    return this.exploration.getConfirmedContext(auth, conversationId, buildMutationMeta(request));
  }

  @Delete('conversations/:conversationId/exploration/confirmed-context')
  async clearConfirmedContext(
    @Param('conversationId', new ZodValidationPipe(UuidParamSchema)) conversationId: string,
    @CurrentAuth() auth: AuthContext,
    @Req() request: Request,
  ): Promise<ClearConfirmedContextResponse> {
    return this.exploration.clearConfirmedContext(
      auth,
      conversationId,
      buildMutationMeta(request),
    );
  }

  @Post('conversations/:conversationId/exploration/clarifications/:clarificationId/dismiss')
  async dismissClarification(
    @Param('conversationId', new ZodValidationPipe(UuidParamSchema)) conversationId: string,
    @Param('clarificationId', new ZodValidationPipe(UuidParamSchema)) clarificationId: string,
    @CurrentAuth() auth: AuthContext,
    @Req() request: Request,
  ): Promise<ExplorationClarification> {
    return this.exploration.dismissClarification(
      auth,
      conversationId,
      clarificationId,
      buildMutationMeta(request),
    );
  }
}
