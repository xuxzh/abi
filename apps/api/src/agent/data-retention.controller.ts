import type { DataRetentionPurgeResponse } from '@abi/shared';
import { Controller, HttpCode, HttpStatus, Inject, Post, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { buildMutationMeta } from '../core/http/mutation-meta.js';
import {
  AuthGuard,
  CurrentAuth,
  PermissionGuard,
  RequirePermissions,
  type AuthContext,
} from '../identity/index.js';
import { DataRetentionService } from './data-retention.service.js';

@Controller('system/retention')
@UseGuards(AuthGuard, PermissionGuard)
export class DataRetentionController {
  constructor(
    @Inject(DataRetentionService) private readonly retention: DataRetentionService,
  ) {}

  @Post('purge')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions('system.settings.write')
  async purgeExpired(
    @CurrentAuth() auth: AuthContext,
    @Req() request: Request,
  ): Promise<DataRetentionPurgeResponse> {
    return this.retention.purgeExpiredData({
      actor: {
        userId: auth.userId,
        username: auth.username,
        ...buildMutationMeta(request),
      },
    });
  }
}
