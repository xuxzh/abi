import {
  CreateModelProviderRequestSchema,
  CreateModelRequestSchema,
  ModelListQuerySchema,
  RunModelCapabilityProbeRequestSchema,
  TestModelProviderConnectionRequestSchema,
  UpdateModelProviderRequestSchema,
  UpdateModelRequestSchema,
  type ArchiveModelProviderResponse,
  type CreateModelProviderRequest,
  type CreateModelRequest,
  type ModelListQuery,
  type ModelListResponse,
  type ModelProviderListResponse,
  type ModelProviderSummary,
  type ModelSummary,
  type RunModelCapabilityProbeRequest,
  type RunModelCapabilityProbeResponse,
  type TestModelProviderConnectionRequest,
  type TestModelProviderConnectionResponse,
  type UpdateModelProviderRequest,
  type UpdateModelRequest,
} from '@abi/shared';
import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import { buildMutationMeta } from '../core/http/mutation-meta.js';
import { ZodValidationPipe } from '../core/http/zod-validation.pipe.js';
import { CurrentAuth, type AuthContext } from '../identity/auth-context.js';
import { AuthGuard } from '../identity/auth.guard.js';
import { PermissionGuard, RequirePermissions } from '../identity/permission.guard.js';
import { ModelCapabilityProbeService } from './model-capability-probe.service.js';
import { ModelProvidersService } from './model-providers.service.js';

@Controller()
@UseGuards(AuthGuard, PermissionGuard)
@RequirePermissions('model.manage')
export class ModelProvidersController {
  constructor(
    @Inject(ModelProvidersService) private readonly service: ModelProvidersService,
    @Inject(ModelCapabilityProbeService)
    private readonly capabilityProbeService: ModelCapabilityProbeService,
  ) {}

  @Get('model-providers')
  listProviders(
    @Query(new ZodValidationPipe(ModelListQuerySchema)) query: ModelListQuery,
  ): Promise<ModelProviderListResponse> {
    return this.service.listProviders(query.includeArchived);
  }

  @Get('model-providers/:id')
  getProvider(@Param('id', new ParseUUIDPipe()) id: string): Promise<ModelProviderSummary> {
    return this.service.getProvider(id);
  }

  @Post('model-providers')
  createProvider(
    @CurrentAuth() auth: AuthContext,
    @Body(new ZodValidationPipe(CreateModelProviderRequestSchema)) body: CreateModelProviderRequest,
    @Req() request: Request,
  ): Promise<ModelProviderSummary> {
    return this.service.createProvider(auth.userId, body, buildMutationMeta(request));
  }

  @Patch('model-providers/:id')
  updateProvider(
    @CurrentAuth() auth: AuthContext,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body(new ZodValidationPipe(UpdateModelProviderRequestSchema)) body: UpdateModelProviderRequest,
    @Req() request: Request,
  ): Promise<ModelProviderSummary> {
    return this.service.updateProvider(auth.userId, id, body, buildMutationMeta(request));
  }

  @Post('model-providers/:id/test')
  @HttpCode(200)
  testProviderConnection(
    @CurrentAuth() auth: AuthContext,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body(new ZodValidationPipe(TestModelProviderConnectionRequestSchema))
    body: TestModelProviderConnectionRequest,
    @Req() request: Request,
  ): Promise<TestModelProviderConnectionResponse> {
    return this.service.testProviderConnection(auth.userId, id, body, buildMutationMeta(request));
  }

  @Post('model-providers/:id/disable')
  @HttpCode(200)
  disableProvider(
    @CurrentAuth() auth: AuthContext,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() request: Request,
  ): Promise<ModelProviderSummary> {
    return this.service.setProviderStatus(auth.userId, id, 'disabled', buildMutationMeta(request));
  }

  @Post('model-providers/:id/enable')
  @HttpCode(200)
  enableProvider(
    @CurrentAuth() auth: AuthContext,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() request: Request,
  ): Promise<ModelProviderSummary> {
    return this.service.setProviderStatus(auth.userId, id, 'active', buildMutationMeta(request));
  }

  @Post('model-providers/:id/archive')
  @HttpCode(200)
  archiveProvider(
    @CurrentAuth() auth: AuthContext,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() request: Request,
  ): Promise<ArchiveModelProviderResponse> {
    return this.service.archiveProvider(auth.userId, id, buildMutationMeta(request));
  }

  @Get('model-providers/:providerId/models')
  listProviderModels(
    @Param('providerId', new ParseUUIDPipe()) providerId: string,
    @Query(new ZodValidationPipe(ModelListQuerySchema)) query: ModelListQuery,
  ): Promise<ModelListResponse> {
    return this.service.listModels(query.includeArchived, providerId);
  }

  @Post('model-providers/:providerId/models')
  createModel(
    @CurrentAuth() auth: AuthContext,
    @Param('providerId', new ParseUUIDPipe()) providerId: string,
    @Body(new ZodValidationPipe(CreateModelRequestSchema)) body: CreateModelRequest,
    @Req() request: Request,
  ): Promise<ModelSummary> {
    return this.service.createModel(auth.userId, providerId, body, buildMutationMeta(request));
  }

  @Get('models')
  listModels(
    @Query(new ZodValidationPipe(ModelListQuerySchema)) query: ModelListQuery,
  ): Promise<ModelListResponse> {
    return this.service.listModels(query.includeArchived);
  }

  @Get('models/:id')
  getModel(@Param('id', new ParseUUIDPipe()) id: string): Promise<ModelSummary> {
    return this.service.getModel(id);
  }

  @Patch('models/:id')
  updateModel(
    @CurrentAuth() auth: AuthContext,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body(new ZodValidationPipe(UpdateModelRequestSchema)) body: UpdateModelRequest,
    @Req() request: Request,
  ): Promise<ModelSummary> {
    return this.service.updateModel(auth.userId, id, body, buildMutationMeta(request));
  }

  @Post('models/:id/disable')
  @HttpCode(200)
  disableModel(
    @CurrentAuth() auth: AuthContext,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() request: Request,
  ): Promise<ModelSummary> {
    return this.service.setModelStatus(auth.userId, id, 'disabled', buildMutationMeta(request));
  }

  @Post('models/:id/enable')
  @HttpCode(200)
  enableModel(
    @CurrentAuth() auth: AuthContext,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() request: Request,
  ): Promise<ModelSummary> {
    return this.service.setModelStatus(auth.userId, id, 'active', buildMutationMeta(request));
  }

  @Post('models/:id/archive')
  @HttpCode(200)
  archiveModel(
    @CurrentAuth() auth: AuthContext,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() request: Request,
  ): Promise<ModelSummary> {
    return this.service.archiveModel(auth.userId, id, buildMutationMeta(request));
  }

  @Post('models/:id/probe')
  @HttpCode(200)
  probeModel(
    @CurrentAuth() auth: AuthContext,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body(new ZodValidationPipe(RunModelCapabilityProbeRequestSchema))
    body: RunModelCapabilityProbeRequest,
    @Req() request: Request,
  ): Promise<RunModelCapabilityProbeResponse> {
    return this.capabilityProbeService.runProbe(auth.userId, id, body, buildMutationMeta(request));
  }
}
