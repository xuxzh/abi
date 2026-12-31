import {
  CreateModelRoleGrantRequestSchema,
  RevokeResourceGrantRequestSchema,
  UpdateDefaultModelRequestSchema,
  type AvailableModelCatalogResponse,
  type CreateModelRoleGrantRequest,
  type DefaultModelSettingResponse,
  type ResourceGrantItem,
  type ResourceGrantListResponse,
  type RevokeResourceGrantRequest,
  type UpdateDefaultModelRequest,
} from '@abi/shared';
import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import { buildMutationMeta } from '../core/http/mutation-meta.js';
import { ZodValidationPipe } from '../core/http/zod-validation.pipe.js';
import { CurrentAuth, type AuthContext } from '../identity/auth-context.js';
import { AuthGuard } from '../identity/auth.guard.js';
import { PermissionGuard, RequirePermissions } from '../identity/permission.guard.js';
import { ResourceGrantsService } from '../identity/resource-grants.service.js';
import { SystemSettingsService } from '../system/settings/system-settings.service.js';
import { ModelProvidersService } from './model-providers.service.js';

const OptionalRevokeBodySchema = RevokeResourceGrantRequestSchema.optional().default({
  reason: '',
});

/**
 * Registered before ModelProvidersController so `/models/available` and `/models/default`
 * match before `/models/:id`.
 */
@Controller('models')
@UseGuards(AuthGuard, PermissionGuard)
export class ModelCatalogController {
  constructor(
    @Inject(ModelProvidersService) private readonly modelsService: ModelProvidersService,
    @Inject(ResourceGrantsService) private readonly resourceGrants: ResourceGrantsService,
    @Inject(SystemSettingsService) private readonly systemSettings: SystemSettingsService,
  ) {}

  @Get('available')
  @RequirePermissions('chat.use')
  listAvailableModels(@CurrentAuth() auth: AuthContext): Promise<AvailableModelCatalogResponse> {
    return this.modelsService.listAvailableModelsForUser(auth.userId);
  }

  @Get('default')
  @RequirePermissions('model.manage')
  getDefaultModel(): Promise<DefaultModelSettingResponse> {
    return this.systemSettings.getDefaultModelSetting();
  }

  @Put('default')
  @RequirePermissions('model.manage')
  updateDefaultModel(
    @Body(new ZodValidationPipe(UpdateDefaultModelRequestSchema))
    body: UpdateDefaultModelRequest,
    @CurrentAuth() auth: AuthContext,
    @Req() request: Request,
  ): Promise<DefaultModelSettingResponse> {
    return this.systemSettings.updateDefaultModelSetting(body.modelId, body.version, {
      userId: auth.userId,
      username: auth.username,
      ...buildMutationMeta(request),
    });
  }

  @Get(':id/grants')
  @RequirePermissions('model.manage', 'role.manage')
  async listModelGrants(
    @Param('id', new ParseUUIDPipe()) modelId: string,
  ): Promise<ResourceGrantListResponse> {
    // Ensure model exists first
    await this.modelsService.getModel(modelId);
    return this.resourceGrants.listGrants({
      resourceKind: 'model',
      resourceId: modelId,
      status: 'active',
      page: 1,
      pageSize: 200,
    });
  }

  @Post(':id/grants')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions('model.manage', 'role.manage')
  createModelGrant(
    @Param('id', new ParseUUIDPipe()) modelId: string,
    @Body(new ZodValidationPipe(CreateModelRoleGrantRequestSchema))
    body: CreateModelRoleGrantRequest,
    @CurrentAuth() auth: AuthContext,
    @Req() request: Request,
  ): Promise<ResourceGrantItem> {
    return this.resourceGrants.createGrant(
      {
        subjectType: 'role',
        subjectId: body.roleId,
        resourceKind: 'model',
        resourceId: modelId,
        action: 'use',
      },
      auth,
      buildMutationMeta(request),
    );
  }

  @Post(':id/grants/:grantId/revoke')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions('model.manage', 'role.manage')
  async revokeModelGrant(
    @Param('id', new ParseUUIDPipe()) modelId: string,
    @Param('grantId', new ParseUUIDPipe()) grantId: string,
    @Body(new ZodValidationPipe(OptionalRevokeBodySchema)) body: RevokeResourceGrantRequest,
    @CurrentAuth() auth: AuthContext,
    @Req() request: Request,
  ): Promise<ResourceGrantItem> {
    const existing = await this.resourceGrants.listGrants({
      resourceKind: 'model',
      resourceId: modelId,
      status: 'all',
      page: 1,
      pageSize: 200,
    });
    if (!existing.items.some((item) => item.id === grantId)) {
      throw new NotFoundException({
        errorCode: 'NOT_FOUND',
        messageKey: 'authz.resourceGrantNotFound',
      });
    }
    return this.resourceGrants.revokeGrant(grantId, body, auth, buildMutationMeta(request));
  }
}
