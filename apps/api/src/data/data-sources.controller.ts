import {
  CreateDataSourceRequestSchema,
  DataSourceListQuerySchema,
  TestDataSourceConnectionRequestSchema,
  UpdateDataSourceRequestSchema,
  type CreateDataSourceRequest,
  type DataSourceListQuery,
  type DataSourceListResponse,
  type DataSourceSummary,
  type DialectListResponse,
  type TestDataSourceConnectionRequest,
  type TestDataSourceConnectionResponse,
  type UpdateDataSourceRequest,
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
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { buildMutationMeta } from '../core/http/mutation-meta.js';
import { ZodValidationPipe } from '../core/http/zod-validation.pipe.js';
import { AuthGuard, CurrentAuth, type AuthContext } from '../identity/index.js';
import { AnyPermissionGuard, RequireAnyPermission } from './any-permission.guard.js';
import {
  DataSourceRateLimitException,
  DataSourcesService,
  type DeleteDataSourceResponse,
} from './data-sources.service.js';
import { DialectRegistryService } from './dialects/dialect-registry.service.js';

const UuidParamSchema = z.string().uuid('Invalid data source UUID');

@Controller('data-sources')
@UseGuards(AuthGuard, AnyPermissionGuard)
export class DataSourcesController {
  constructor(
    @Inject(DialectRegistryService) private readonly dialectRegistry: DialectRegistryService,
    @Inject(DataSourcesService) private readonly dataSources: DataSourcesService,
  ) {}

  @Get('dialects')
  @RequireAnyPermission('data_source.use', 'data_source.manage')
  async listDialects(): Promise<DialectListResponse> {
    const dialects = await this.dialectRegistry.listCapabilities();
    return { dialects };
  }

  @Post('test-connection')
  @HttpCode(HttpStatus.OK)
  @RequireAnyPermission('data_source.manage')
  async testConnection(
    @Body(new ZodValidationPipe(TestDataSourceConnectionRequestSchema))
    body: TestDataSourceConnectionRequest,
    @CurrentAuth() auth: AuthContext,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<TestDataSourceConnectionResponse> {
    const abortController = new AbortController();
    const onClose = () => {
      if (!response.writableEnded) {
        abortController.abort();
      }
    };
    request.on('aborted', onClose);
    response.on('close', onClose);
    try {
      return await this.dataSources.testConnection(
        body,
        auth,
        buildMutationMeta(request),
        abortController.signal,
      );
    } catch (error) {
      if (error instanceof DataSourceRateLimitException) {
        response.setHeader('Retry-After', String(error.retryAfterSeconds));
      }
      throw error;
    } finally {
      request.off('aborted', onClose);
      response.off('close', onClose);
    }
  }

  @Get()
  @RequireAnyPermission('data_source.use', 'data_source.manage')
  async list(
    @Query(new ZodValidationPipe(DataSourceListQuerySchema)) query: DataSourceListQuery,
    @CurrentAuth() auth: AuthContext,
  ): Promise<DataSourceListResponse> {
    return this.dataSources.list(query, auth);
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequireAnyPermission('data_source.manage')
  async create(
    @Body(new ZodValidationPipe(CreateDataSourceRequestSchema)) body: CreateDataSourceRequest,
    @CurrentAuth() auth: AuthContext,
    @Req() request: Request,
  ): Promise<DataSourceSummary> {
    return this.dataSources.create(body, auth, buildMutationMeta(request));
  }

  @Get(':id')
  @RequireAnyPermission('data_source.use', 'data_source.manage')
  async getById(
    @Param('id', new ZodValidationPipe(UuidParamSchema)) id: string,
    @CurrentAuth() auth: AuthContext,
  ): Promise<DataSourceSummary> {
    return this.dataSources.getById(id, auth);
  }

  @Patch(':id')
  @RequireAnyPermission('data_source.manage')
  async update(
    @Param('id', new ZodValidationPipe(UuidParamSchema)) id: string,
    @Body(new ZodValidationPipe(UpdateDataSourceRequestSchema)) body: UpdateDataSourceRequest,
    @CurrentAuth() auth: AuthContext,
    @Req() request: Request,
  ): Promise<DataSourceSummary> {
    return this.dataSources.update(id, body, auth, buildMutationMeta(request));
  }

  @Post(':id/enable')
  @HttpCode(HttpStatus.OK)
  @RequireAnyPermission('data_source.manage')
  async enable(
    @Param('id', new ZodValidationPipe(UuidParamSchema)) id: string,
    @CurrentAuth() auth: AuthContext,
    @Req() request: Request,
  ): Promise<DataSourceSummary> {
    return this.dataSources.setStatus(id, 'active', auth, buildMutationMeta(request));
  }

  @Post(':id/disable')
  @HttpCode(HttpStatus.OK)
  @RequireAnyPermission('data_source.manage')
  async disable(
    @Param('id', new ZodValidationPipe(UuidParamSchema)) id: string,
    @CurrentAuth() auth: AuthContext,
    @Req() request: Request,
  ): Promise<DataSourceSummary> {
    return this.dataSources.setStatus(id, 'disabled', auth, buildMutationMeta(request));
  }

  @Delete(':id')
  @HttpCode(HttpStatus.OK)
  @RequireAnyPermission('data_source.manage')
  async delete(
    @Param('id', new ZodValidationPipe(UuidParamSchema)) id: string,
    @CurrentAuth() auth: AuthContext,
    @Req() request: Request,
  ): Promise<DeleteDataSourceResponse> {
    return this.dataSources.delete(id, auth, buildMutationMeta(request));
  }
}
