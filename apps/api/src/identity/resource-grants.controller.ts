import {
  CreateResourceGrantRequestSchema,
  ResourceGrantListQuerySchema,
  RevokeResourceGrantRequestSchema,
  type CreateResourceGrantRequest,
  type ResourceGrantItem,
  type ResourceGrantListQuery,
  type ResourceGrantListResponse,
  type ResourceGrantSubjectsResponse,
  type RevokeResourceGrantRequest,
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
  UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { buildMutationMeta } from '../core/http/mutation-meta.js';
import { ZodValidationPipe } from '../core/http/zod-validation.pipe.js';
import { CurrentAuth, type AuthContext } from './auth-context.js';
import { AuthGuard } from './auth.guard.js';
import { PermissionGuard, RequirePermissions } from './permission.guard.js';
import { ResourceGrantsService } from './resource-grants.service.js';

const UuidParamSchema = z.string().uuid('Invalid UUID identifier');
const OptionalRevokeBodySchema = RevokeResourceGrantRequestSchema.optional().default({
  reason: '',
});

@Controller('resource-grants')
@UseGuards(AuthGuard, PermissionGuard)
export class ResourceGrantsController {
  constructor(
    @Inject(ResourceGrantsService) private readonly resourceGrants: ResourceGrantsService,
  ) {}

  @Get()
  @RequirePermissions('role.manage')
  async listGrants(
    @Query(new ZodValidationPipe(ResourceGrantListQuerySchema)) query: ResourceGrantListQuery,
  ): Promise<ResourceGrantListResponse> {
    return this.resourceGrants.listGrants(query);
  }

  @Get('subjects')
  @RequirePermissions('role.manage')
  async listSubjects(): Promise<ResourceGrantSubjectsResponse> {
    return this.resourceGrants.listSubjects();
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions('role.manage')
  async createGrant(
    @Body(new ZodValidationPipe(CreateResourceGrantRequestSchema))
    body: CreateResourceGrantRequest,
    @CurrentAuth() auth: AuthContext,
    @Req() request: Request,
  ): Promise<ResourceGrantItem> {
    return this.resourceGrants.createGrant(body, auth, buildMutationMeta(request));
  }

  @Post(':id/revoke')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions('role.manage')
  async revokeGrant(
    @Param('id', new ZodValidationPipe(UuidParamSchema)) grantId: string,
    @Body(new ZodValidationPipe(OptionalRevokeBodySchema)) body: RevokeResourceGrantRequest,
    @CurrentAuth() auth: AuthContext,
    @Req() request: Request,
  ): Promise<ResourceGrantItem> {
    return this.resourceGrants.revokeGrant(grantId, body, auth, buildMutationMeta(request));
  }
}
