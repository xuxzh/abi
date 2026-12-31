import {
  ConversationListQuerySchema,
  CreateConversationRequestSchema,
  RenameConversationRequestSchema,
  type ConversationDetail,
  type ConversationListQuery,
  type ConversationListResponse,
  type ConversationMessagesResponse,
  type CreateConversationRequest,
  type CreateConversationResponse,
  type DeleteConversationResponse,
  type RenameConversationRequest,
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
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Request, Response } from 'express';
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
import { ConversationsService } from './conversations.service.js';

const ConversationIdParamSchema = z.string().uuid('Invalid conversation UUID');

@Controller('conversations')
@UseGuards(AuthGuard, PermissionGuard)
@RequirePermissions('chat.use')
export class ConversationsController {
  constructor(
    @Inject(ConversationsService) private readonly conversations: ConversationsService,
  ) {}

  @Post()
  async createConversation(
    @Body(new ZodValidationPipe(CreateConversationRequestSchema))
    body: CreateConversationRequest,
    @CurrentAuth() auth: AuthContext,
    @Res({ passthrough: true }) response: Response,
  ): Promise<CreateConversationResponse> {
    const result = await this.conversations.createOrGetConversation(auth, body);
    response.status(result.created ? HttpStatus.CREATED : HttpStatus.OK);
    return result;
  }

  @Get()
  async listConversations(
    @Query(new ZodValidationPipe(ConversationListQuerySchema))
    query: ConversationListQuery,
    @CurrentAuth() auth: AuthContext,
  ): Promise<ConversationListResponse> {
    return this.conversations.listConversations(auth, query);
  }

  @Get(':conversationId')
  async getConversation(
    @Param('conversationId', new ZodValidationPipe(ConversationIdParamSchema))
    conversationId: string,
    @CurrentAuth() auth: AuthContext,
    @Req() request: Request,
  ): Promise<ConversationDetail> {
    return this.conversations.getConversation(auth, conversationId, buildMutationMeta(request));
  }

  @Get(':conversationId/messages')
  async listConversationMessages(
    @Param('conversationId', new ZodValidationPipe(ConversationIdParamSchema))
    conversationId: string,
    @CurrentAuth() auth: AuthContext,
    @Req() request: Request,
  ): Promise<ConversationMessagesResponse> {
    return this.conversations.listConversationMessages(
      auth,
      conversationId,
      buildMutationMeta(request),
    );
  }

  @Patch(':conversationId')
  async renameConversation(
    @Param('conversationId', new ZodValidationPipe(ConversationIdParamSchema))
    conversationId: string,
    @Body(new ZodValidationPipe(RenameConversationRequestSchema))
    body: RenameConversationRequest,
    @CurrentAuth() auth: AuthContext,
    @Req() request: Request,
  ): Promise<ConversationDetail> {
    return this.conversations.renameConversation(
      auth,
      conversationId,
      body,
      buildMutationMeta(request),
    );
  }

  @Post(':conversationId/archive')
  @HttpCode(HttpStatus.OK)
  async archiveConversation(
    @Param('conversationId', new ZodValidationPipe(ConversationIdParamSchema))
    conversationId: string,
    @CurrentAuth() auth: AuthContext,
    @Req() request: Request,
  ): Promise<ConversationDetail> {
    return this.conversations.archiveConversation(
      auth,
      conversationId,
      buildMutationMeta(request),
    );
  }

  @Post(':conversationId/restore')
  @HttpCode(HttpStatus.OK)
  async restoreConversation(
    @Param('conversationId', new ZodValidationPipe(ConversationIdParamSchema))
    conversationId: string,
    @CurrentAuth() auth: AuthContext,
    @Req() request: Request,
  ): Promise<ConversationDetail> {
    return this.conversations.restoreConversation(
      auth,
      conversationId,
      buildMutationMeta(request),
    );
  }

  @Delete(':conversationId')
  async deleteConversation(
    @Param('conversationId', new ZodValidationPipe(ConversationIdParamSchema))
    conversationId: string,
    @CurrentAuth() auth: AuthContext,
    @Req() request: Request,
  ): Promise<DeleteConversationResponse> {
    return this.conversations.deleteConversation(
      auth,
      conversationId,
      buildMutationMeta(request),
    );
  }
}
