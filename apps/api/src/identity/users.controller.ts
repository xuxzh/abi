import {
  CreateUserRequestSchema,
  ResetUserPasswordRequestSchema,
  UpdateUserRequestSchema,
  UpdateUserStatusRequestSchema,
  UserListQuerySchema,
  type AssignableRolesResponse,
  type CreateUserRequest,
  type ResetUserPasswordRequest,
  type ResetUserPasswordResponse,
  type UpdateUserRequest,
  type UpdateUserStatusRequest,
  type UserListQuery,
  type UserListResponse,
  type UserSummary,
} from '@abi/shared';
import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Inject,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { ZodValidationPipe } from '../core/http/zod-validation.pipe.js';
import { CurrentAuth, type AuthContext } from './auth-context.js';
import { AuthGuard } from './auth.guard.js';
import { PermissionGuard, RequirePermissions } from './permission.guard.js';
import type { RoleMutationAuditMeta } from './roles.service.js';
import { extractClientIp, extractUserAgent } from './token.util.js';
import { UsersService } from './users.service.js';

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

@Controller('users')
@UseGuards(AuthGuard, PermissionGuard)
export class UsersController {
  constructor(@Inject(UsersService) private readonly users: UsersService) {}

  @Get('assignable-roles')
  @RequirePermissions('user.manage')
  async listAssignableRoles(): Promise<AssignableRolesResponse> {
    return this.users.listAssignableRoles();
  }

  @Get()
  @RequirePermissions('user.manage')
  async listUsers(
    @Query(new ZodValidationPipe(UserListQuerySchema)) query: UserListQuery,
  ): Promise<UserListResponse> {
    return this.users.listUsers(query);
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions('user.manage')
  async createUser(
    @Body(new ZodValidationPipe(CreateUserRequestSchema)) body: CreateUserRequest,
    @CurrentAuth() auth: AuthContext,
    @Req() request: Request,
  ): Promise<UserSummary> {
    return this.users.createUser(body, auth, buildMutationMeta(request));
  }

  @Patch(':id')
  @RequirePermissions('user.manage')
  async updateUser(
    @Param('id', new ZodValidationPipe(UuidParamSchema)) userId: string,
    @Body(new ZodValidationPipe(UpdateUserRequestSchema)) body: UpdateUserRequest,
    @CurrentAuth() auth: AuthContext,
    @Req() request: Request,
  ): Promise<UserSummary> {
    return this.users.updateUser(userId, body, auth, buildMutationMeta(request));
  }

  @Patch(':id/status')
  @RequirePermissions('user.manage')
  async updateUserStatus(
    @Param('id', new ZodValidationPipe(UuidParamSchema)) userId: string,
    @Body(new ZodValidationPipe(UpdateUserStatusRequestSchema)) body: UpdateUserStatusRequest,
    @CurrentAuth() auth: AuthContext,
    @Req() request: Request,
  ): Promise<UserSummary> {
    return this.users.updateUserStatus(userId, body, auth, buildMutationMeta(request));
  }

  @Post(':id/reset-password')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions('user.manage')
  async resetPassword(
    @Param('id', new ZodValidationPipe(UuidParamSchema)) userId: string,
    @Body(new ZodValidationPipe(ResetUserPasswordRequestSchema)) body: ResetUserPasswordRequest,
    @CurrentAuth() auth: AuthContext,
    @Req() request: Request,
  ): Promise<ResetUserPasswordResponse> {
    return this.users.resetPassword(userId, body.newPassword, auth, buildMutationMeta(request));
  }
}
