import type { DialectListResponse } from '@abi/shared';
import { Controller, Get, Inject, UseGuards } from '@nestjs/common';
import { AuthGuard } from '../identity/index.js';
import { AnyPermissionGuard, RequireAnyPermission } from './any-permission.guard.js';
import { DialectRegistryService } from './dialects/dialect-registry.service.js';

@Controller('data-sources')
@UseGuards(AuthGuard, AnyPermissionGuard)
export class DataSourcesController {
  constructor(
    @Inject(DialectRegistryService) private readonly dialectRegistry: DialectRegistryService,
  ) {}

  @Get('dialects')
  @RequireAnyPermission('data_source.use', 'data_source.manage')
  async listDialects(): Promise<DialectListResponse> {
    const dialects = await this.dialectRegistry.listCapabilities();
    return { dialects };
  }
}
