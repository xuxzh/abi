import {
  SubmitTaskRequestSchema,
  type CancelTaskResponse,
  type SealRequestResponse,
  type SubmitTaskRequest,
  type SubmitTaskResponse,
  type TaskReceipt,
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
import { TaskAdmissionService } from './task-admission.service.js';

const UuidParamSchema = z.string().uuid('Invalid UUID parameter');

@Controller('conversations/:conversationId')
@UseGuards(AuthGuard, PermissionGuard)
@RequirePermissions('chat.use')
export class TasksController {
  constructor(@Inject(TaskAdmissionService) private readonly tasks: TaskAdmissionService) {}

  @Post('tasks')
  async submitTask(
    @Param('conversationId', new ZodValidationPipe(UuidParamSchema))
    conversationId: string,
    @Body(new ZodValidationPipe(SubmitTaskRequestSchema))
    body: SubmitTaskRequest,
    @CurrentAuth() auth: AuthContext,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<SubmitTaskResponse> {
    const result = await this.tasks.submitTask(
      auth,
      conversationId,
      body,
      buildMutationMeta(request),
    );
    response.status(result.replayed ? HttpStatus.OK : HttpStatus.CREATED);
    return result;
  }

  @Get('receipts/:clientRequestId')
  async getReceipt(
    @Param('conversationId', new ZodValidationPipe(UuidParamSchema))
    conversationId: string,
    @Param('clientRequestId', new ZodValidationPipe(UuidParamSchema))
    clientRequestId: string,
    @CurrentAuth() auth: AuthContext,
    @Req() request: Request,
  ): Promise<TaskReceipt> {
    return this.tasks.getReceipt(
      auth,
      conversationId,
      clientRequestId,
      buildMutationMeta(request),
    );
  }

  @Post('requests/:clientRequestId/seal')
  @HttpCode(HttpStatus.OK)
  async sealRequest(
    @Param('conversationId', new ZodValidationPipe(UuidParamSchema))
    conversationId: string,
    @Param('clientRequestId', new ZodValidationPipe(UuidParamSchema))
    clientRequestId: string,
    @CurrentAuth() auth: AuthContext,
    @Req() request: Request,
  ): Promise<SealRequestResponse> {
    return this.tasks.sealRequest(
      auth,
      conversationId,
      clientRequestId,
      buildMutationMeta(request),
    );
  }

  @Post('tasks/:taskId/cancel')
  @HttpCode(HttpStatus.OK)
  async cancelTask(
    @Param('conversationId', new ZodValidationPipe(UuidParamSchema))
    conversationId: string,
    @Param('taskId', new ZodValidationPipe(UuidParamSchema))
    taskId: string,
    @CurrentAuth() auth: AuthContext,
    @Req() request: Request,
  ): Promise<CancelTaskResponse> {
    return this.tasks.cancelTask(
      auth,
      conversationId,
      taskId,
      buildMutationMeta(request),
    );
  }
}
