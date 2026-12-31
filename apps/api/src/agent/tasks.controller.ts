import {
  SubmitTaskRequestSchema,
  type CancelTaskResponse,
  type SealRequestResponse,
  type SubmitTaskRequest,
  type SubmitTaskResponse,
  type TaskReceipt,
  type TaskSnapshotResponse,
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
  SetMetadata,
  UseGuards,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { decodeJwt } from 'jose';
import { z } from 'zod';
import { RAW_RESPONSE_KEY } from '../core/http/api-response.interceptor.js';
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
import { TaskEventStreamService } from './task-event-stream.service.js';

const UuidParamSchema = z.string().uuid('Invalid UUID parameter');

function extractBearerExpMs(req: Request): number | null {
  const header = req.headers.authorization;
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) {
    return null;
  }
  try {
    const payload = decodeJwt(header.slice(7).trim());
    return typeof payload.exp === 'number' ? payload.exp * 1000 : null;
  } catch {
    return null;
  }
}

@Controller('conversations/:conversationId')
@UseGuards(AuthGuard, PermissionGuard)
@RequirePermissions('chat.use')
export class TasksController {
  constructor(
    @Inject(TaskAdmissionService) private readonly tasks: TaskAdmissionService,
    @Inject(TaskEventStreamService) private readonly streams: TaskEventStreamService,
  ) {}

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

  @Get('tasks/:taskId/snapshot')
  async getTaskSnapshot(
    @Param('conversationId', new ZodValidationPipe(UuidParamSchema))
    conversationId: string,
    @Param('taskId', new ZodValidationPipe(UuidParamSchema))
    taskId: string,
    @CurrentAuth() auth: AuthContext,
    @Req() request: Request,
  ): Promise<TaskSnapshotResponse> {
    return this.streams.getTaskSnapshot({
      auth,
      conversationId,
      taskId,
      meta: buildMutationMeta(request),
    });
  }

  @Get('tasks/:taskId/events')
  @SetMetadata(RAW_RESPONSE_KEY, true)
  async streamTaskEvents(
    @Param('conversationId', new ZodValidationPipe(UuidParamSchema))
    conversationId: string,
    @Param('taskId', new ZodValidationPipe(UuidParamSchema))
    taskId: string,
    @CurrentAuth() auth: AuthContext,
    @Req() request: Request,
    @Res() response: Response,
  ): Promise<void> {
    await this.streams.openStream({
      auth,
      conversationId,
      taskId,
      accessTokenExpMs: extractBearerExpMs(request),
      meta: buildMutationMeta(request),
      req: request,
      res: response,
    });
  }
}
