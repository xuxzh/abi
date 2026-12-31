import {
  UpdateSystemSettingsRequestSchema,
  type PublicSystemInfo,
  type SystemSettingsResponse,
  type UpdateSystemSettingsRequest,
} from '@abi/shared';
import { Body, Controller, Get, Inject, Put, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { buildMutationMeta } from '../../core/http/mutation-meta.js';
import { ZodValidationPipe } from '../../core/http/zod-validation.pipe.js';
import { CurrentAuth, type AuthContext } from '../../identity/auth-context.js';
import { AuthGuard } from '../../identity/auth.guard.js';
import { PermissionGuard, RequirePermissions } from '../../identity/permission.guard.js';
import { SystemSettingsService } from './system-settings.service.js';

@Controller('system')
export class SystemSettingsController {
  constructor(
    @Inject(SystemSettingsService)
    private readonly settingsService: SystemSettingsService,
  ) {}

  @Get('public')
  async getPublicInfo(): Promise<PublicSystemInfo> {
    return this.settingsService.getPublicInfo();
  }

  @Get('settings')
  @UseGuards(AuthGuard, PermissionGuard)
  @RequirePermissions('system.settings.read')
  async getSettings(): Promise<SystemSettingsResponse> {
    return this.settingsService.getSettings();
  }

  @Put('settings')
  @UseGuards(AuthGuard, PermissionGuard)
  @RequirePermissions('system.settings.write')
  async updateSettings(
    @Body(new ZodValidationPipe(UpdateSystemSettingsRequestSchema))
    body: UpdateSystemSettingsRequest,
    @CurrentAuth() auth: AuthContext,
    @Req() request: Request,
  ): Promise<SystemSettingsResponse> {
    return this.settingsService.updateSettings(body.items, {
      userId: auth.userId,
      username: auth.username,
      ...buildMutationMeta(request),
    });
  }
}
