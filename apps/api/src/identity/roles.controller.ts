import {
  CreateRoleRequestSchema,
  DEFAULT_LOCALE,
  ReplaceRoleMembersRequestSchema,
  ReplaceRolePermissionsRequestSchema,
  UpdateRoleRequestSchema,
  buildLocalizedPermissionCatalog,
  type CreateRoleRequest,
  type DeleteRoleResponse,
  type PermissionCatalogResponse,
  type ReplaceRoleMembersRequest,
  type ReplaceRolePermissionsRequest,
  type RoleListResponse,
  type RoleMembersResponse,
  type RoleSummary,
  type UpdateRoleRequest,
} from '@abi/shared';
import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Patch,
  Post,
  Put,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { currentLocale } from '../core/http/request-context.js';
import { ZodValidationPipe } from '../core/http/zod-validation.pipe.js';
import { CurrentAuth, type AuthContext } from './auth-context.js';
import { AuthGuard } from './auth.guard.js';
import { PermissionGuard, RequirePermissions } from './permission.guard.js';
import { RolesService, type RoleMutationAuditMeta } from './roles.service.js';
import { extractClientIp, extractUserAgent } from './token.util.js';

const UuidParamSchema = z.string().uuid('Invalid UUID identifier');

function buildMutationMeta(request: Request): RoleMutationAuditMeta {
  const rawPath = request.originalUrl ?? request.url ?? request.path ?? '';
  return {
    httpMethod: request.method,
    httpPath: rawPath.split('?')[0] ?? rawPath,
    ipAddress: extractClientIp(request),
    userAgent: extractUserAgent(request),
  };
}

@Controller()
@UseGuards(AuthGuard, PermissionGuard)
export class RolesController {
  constructor(@Inject(RolesService) private readonly roles: RolesService) {}

  @Get('permissions')
  @RequirePermissions('role.manage')
  listPermissions(): PermissionCatalogResponse {
    const locale = currentLocale() ?? DEFAULT_LOCALE;
    return {
      items: buildLocalizedPermissionCatalog(locale),
    };
  }

  @Get('roles')
  @RequirePermissions('role.manage')
  async listRoles(): Promise<RoleListResponse> {
    return this.roles.listRoles();
  }

  @Post('roles')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions('role.manage')
  async createRole(
    @Body(new ZodValidationPipe(CreateRoleRequestSchema)) body: CreateRoleRequest,
    @CurrentAuth() auth: AuthContext,
    @Req() request: Request,
  ): Promise<RoleSummary> {
    return this.roles.createRole(body, auth, buildMutationMeta(request));
  }

  @Patch('roles/:id')
  @RequirePermissions('role.manage')
  async updateRole(
    @Param('id', new ZodValidationPipe(UuidParamSchema)) roleId: string,
    @Body(new ZodValidationPipe(UpdateRoleRequestSchema)) body: UpdateRoleRequest,
    @CurrentAuth() auth: AuthContext,
    @Req() request: Request,
  ): Promise<RoleSummary> {
    return this.roles.updateRole(roleId, body, auth, buildMutationMeta(request));
  }

  @Delete('roles/:id')
  @RequirePermissions('role.manage')
  async deleteRole(
    @Param('id', new ZodValidationPipe(UuidParamSchema)) roleId: string,
    @CurrentAuth() auth: AuthContext,
    @Req() request: Request,
  ): Promise<DeleteRoleResponse> {
    return this.roles.deleteRole(roleId, auth, buildMutationMeta(request));
  }

  @Put('roles/:id/permissions')
  @RequirePermissions('role.manage')
  async replaceRolePermissions(
    @Param('id', new ZodValidationPipe(UuidParamSchema)) roleId: string,
    @Body(new ZodValidationPipe(ReplaceRolePermissionsRequestSchema))
    body: ReplaceRolePermissionsRequest,
    @CurrentAuth() auth: AuthContext,
    @Req() request: Request,
  ): Promise<RoleSummary> {
    return this.roles.replaceRolePermissions(roleId, body, auth, buildMutationMeta(request));
  }

  @Get('roles/:id/members')
  @RequirePermissions('role.manage')
  async getRoleMembers(
    @Param('id', new ZodValidationPipe(UuidParamSchema)) roleId: string,
  ): Promise<RoleMembersResponse> {
    return this.roles.getRoleMembers(roleId);
  }

  @Put('roles/:id/members')
  @RequirePermissions('role.manage')
  async replaceRoleMembers(
    @Param('id', new ZodValidationPipe(UuidParamSchema)) roleId: string,
    @Body(new ZodValidationPipe(ReplaceRoleMembersRequestSchema))
    body: ReplaceRoleMembersRequest,
    @CurrentAuth() auth: AuthContext,
    @Req() request: Request,
  ): Promise<RoleMembersResponse> {
    return this.roles.replaceRoleMembers(roleId, body, auth, buildMutationMeta(request));
  }
}
