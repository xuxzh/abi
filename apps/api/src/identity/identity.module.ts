import { Global, Module } from '@nestjs/common';
import { FORBIDDEN_AUDIT_HOOK } from '../core/http/forbidden-audit.hook.js';
import { AuthController } from './auth.controller.js';
import { AuthGuard } from './auth.guard.js';
import { AuthService } from './auth.service.js';
import { AuthorizationService } from './authorization.service.js';
import { ForbiddenAuditListener } from './forbidden-audit.listener.js';
import {
  InvitationsController,
  PublicInvitationsController,
} from './invitations.controller.js';
import { InvitationsService } from './invitations.service.js';
import { NavController } from './nav.controller.js';
import { PasswordService } from './password.service.js';
import { PermissionGuard } from './permission.guard.js';
import { RateLimitGuard } from './rate-limit.guard.js';
import { RateLimitService } from './rate-limit.service.js';
import { ResourceGrantsController } from './resource-grants.controller.js';
import { ResourceGrantsService } from './resource-grants.service.js';
import { RolesController } from './roles.controller.js';
import { RolesService } from './roles.service.js';
import { SessionService } from './session.service.js';
import { SetupController } from './setup.controller.js';
import { SetupService } from './setup.service.js';
import { UsersController } from './users.controller.js';
import { UsersService } from './users.service.js';

@Global()
@Module({
  controllers: [
    SetupController,
    AuthController,
    RolesController,
    ResourceGrantsController,
    NavController,
    UsersController,
    InvitationsController,
    PublicInvitationsController,
  ],
  providers: [
    PasswordService,
    RateLimitService,
    RateLimitGuard,
    SessionService,
    AuthGuard,
    AuthorizationService,
    PermissionGuard,
    ForbiddenAuditListener,
    { provide: FORBIDDEN_AUDIT_HOOK, useExisting: ForbiddenAuditListener },
    RolesService,
    ResourceGrantsService,
    UsersService,
    InvitationsService,
    SetupService,
    AuthService,
  ],
  exports: [
    PasswordService,
    RateLimitService,
    RateLimitGuard,
    SessionService,
    AuthGuard,
    AuthorizationService,
    PermissionGuard,
    FORBIDDEN_AUDIT_HOOK,
    RolesService,
    ResourceGrantsService,
    UsersService,
    InvitationsService,
    SetupService,
    AuthService,
  ],
})
export class IdentityModule {}
