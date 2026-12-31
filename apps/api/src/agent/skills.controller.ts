import type { SkillListResponse } from '@abi/shared';
import { Controller, Get, Inject, UseGuards } from '@nestjs/common';
import {
  AuthGuard,
  PermissionGuard,
  RequirePermissions,
} from '../identity/index.js';
import { SkillCatalogService } from './skill-catalog.service.js';

@Controller('skills')
@UseGuards(AuthGuard, PermissionGuard)
@RequirePermissions('chat.use')
export class SkillsController {
  constructor(@Inject(SkillCatalogService) private readonly skills: SkillCatalogService) {}

  @Get()
  listSkills(): SkillListResponse {
    return {
      items: this.skills.listSkills(),
    };
  }
}
