import type { NavigationCapabilities } from '@abi/shared';
import { Controller, Get, Inject, UseGuards } from '@nestjs/common';
import { CurrentAuth, type AuthContext } from './auth-context.js';
import { AuthGuard } from './auth.guard.js';
import { AuthorizationService } from './authorization.service.js';

@Controller('nav')
@UseGuards(AuthGuard)
export class NavController {
  constructor(
    @Inject(AuthorizationService) private readonly authz: AuthorizationService,
  ) {}

  @Get('capabilities')
  async getCapabilities(@CurrentAuth() auth: AuthContext): Promise<NavigationCapabilities> {
    return this.authz.getNavigationCapabilities(auth.userId);
  }
}
