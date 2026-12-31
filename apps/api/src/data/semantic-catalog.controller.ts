import {
  ConfirmSemanticEntriesRequestSchema,
  CreateSemanticRelationRequestSchema,
  CreateSemanticTermRequestSchema,
  GenerateSemanticSuggestionsRequestSchema,
  UpdateSemanticRelationRequestSchema,
  UpdateSemanticTermRequestSchema,
  UpsertSemanticColumnRequestSchema,
  UpsertSemanticTableRequestSchema,
  type AvailableModelCatalogResponse,
  type ConfirmSemanticEntriesRequest,
  type ConfirmSemanticEntriesResponse,
  type ConfirmedSemanticCatalogResponse,
  type CreateSemanticRelationRequest,
  type CreateSemanticTermRequest,
  type GenerateSemanticSuggestionsRequest,
  type GenerateSemanticSuggestionsResponse,
  type SemanticCatalogManageResponse,
  type SemanticColumnEntry,
  type SemanticRelationEntry,
  type SemanticTableEntry,
  type SemanticTermEntry,
  type UpdateSemanticRelationRequest,
  type UpdateSemanticTermRequest,
  type UpsertSemanticColumnRequest,
  type UpsertSemanticTableRequest,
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
import { buildMutationMeta } from '../core/http/mutation-meta.js';
import { ZodValidationPipe } from '../core/http/zod-validation.pipe.js';
import { AuthGuard, CurrentAuth, type AuthContext } from '../identity/index.js';
import { AnyPermissionGuard, RequireAnyPermission } from './any-permission.guard.js';
import { SemanticCatalogService } from './semantic-catalog.service.js';
import { SemanticSuggestionService } from './semantic-suggestion.service.js';

const UuidParamSchema = z.string().uuid('Invalid UUID');

@Controller('data-sources/:id/semantics')
@UseGuards(AuthGuard, AnyPermissionGuard)
export class SemanticCatalogController {
  constructor(
    @Inject(SemanticCatalogService)
    private readonly semantics: SemanticCatalogService,
    @Inject(SemanticSuggestionService)
    private readonly suggestions: SemanticSuggestionService,
  ) {}

  @Get()
  @RequireAnyPermission('data_source.manage')
  async getManageCatalog(
    @Param('id', new ZodValidationPipe(UuidParamSchema)) id: string,
    @CurrentAuth() auth: AuthContext,
  ): Promise<SemanticCatalogManageResponse> {
    return this.semantics.getManageCatalog(id, auth);
  }

  @Get('catalog')
  @RequireAnyPermission('data_source.use')
  async getConfirmedCatalog(
    @Param('id', new ZodValidationPipe(UuidParamSchema)) id: string,
    @CurrentAuth() auth: AuthContext,
  ): Promise<ConfirmedSemanticCatalogResponse> {
    return this.semantics.getConfirmedCatalog(id, auth);
  }

  @Put('tables')
  @RequireAnyPermission('data_source.manage')
  async upsertTable(
    @Param('id', new ZodValidationPipe(UuidParamSchema)) id: string,
    @Body(new ZodValidationPipe(UpsertSemanticTableRequestSchema))
    body: UpsertSemanticTableRequest,
    @CurrentAuth() auth: AuthContext,
    @Req() request: Request,
  ): Promise<SemanticTableEntry> {
    return this.semantics.upsertTable(id, body, auth, buildMutationMeta(request));
  }

  @Delete('tables/:entryId')
  @HttpCode(HttpStatus.OK)
  @RequireAnyPermission('data_source.manage')
  async deleteTable(
    @Param('id', new ZodValidationPipe(UuidParamSchema)) id: string,
    @Param('entryId', new ZodValidationPipe(UuidParamSchema)) entryId: string,
    @CurrentAuth() auth: AuthContext,
    @Req() request: Request,
  ): Promise<{ id: string; deleted: true }> {
    return this.semantics.deleteTable(id, entryId, auth, buildMutationMeta(request));
  }

  @Put('columns')
  @RequireAnyPermission('data_source.manage')
  async upsertColumn(
    @Param('id', new ZodValidationPipe(UuidParamSchema)) id: string,
    @Body(new ZodValidationPipe(UpsertSemanticColumnRequestSchema))
    body: UpsertSemanticColumnRequest,
    @CurrentAuth() auth: AuthContext,
    @Req() request: Request,
  ): Promise<SemanticColumnEntry> {
    return this.semantics.upsertColumn(id, body, auth, buildMutationMeta(request));
  }

  @Delete('columns/:entryId')
  @HttpCode(HttpStatus.OK)
  @RequireAnyPermission('data_source.manage')
  async deleteColumn(
    @Param('id', new ZodValidationPipe(UuidParamSchema)) id: string,
    @Param('entryId', new ZodValidationPipe(UuidParamSchema)) entryId: string,
    @CurrentAuth() auth: AuthContext,
    @Req() request: Request,
  ): Promise<{ id: string; deleted: true }> {
    return this.semantics.deleteColumn(id, entryId, auth, buildMutationMeta(request));
  }

  @Post('relations')
  @HttpCode(HttpStatus.CREATED)
  @RequireAnyPermission('data_source.manage')
  async createRelation(
    @Param('id', new ZodValidationPipe(UuidParamSchema)) id: string,
    @Body(new ZodValidationPipe(CreateSemanticRelationRequestSchema))
    body: CreateSemanticRelationRequest,
    @CurrentAuth() auth: AuthContext,
    @Req() request: Request,
  ): Promise<SemanticRelationEntry> {
    return this.semantics.createRelation(id, body, auth, buildMutationMeta(request));
  }

  @Patch('relations/:entryId')
  @RequireAnyPermission('data_source.manage')
  async updateRelation(
    @Param('id', new ZodValidationPipe(UuidParamSchema)) id: string,
    @Param('entryId', new ZodValidationPipe(UuidParamSchema)) entryId: string,
    @Body(new ZodValidationPipe(UpdateSemanticRelationRequestSchema))
    body: UpdateSemanticRelationRequest,
    @CurrentAuth() auth: AuthContext,
    @Req() request: Request,
  ): Promise<SemanticRelationEntry> {
    return this.semantics.updateRelation(id, entryId, body, auth, buildMutationMeta(request));
  }

  @Delete('relations/:entryId')
  @HttpCode(HttpStatus.OK)
  @RequireAnyPermission('data_source.manage')
  async deleteRelation(
    @Param('id', new ZodValidationPipe(UuidParamSchema)) id: string,
    @Param('entryId', new ZodValidationPipe(UuidParamSchema)) entryId: string,
    @CurrentAuth() auth: AuthContext,
    @Req() request: Request,
  ): Promise<{ id: string; deleted: true }> {
    return this.semantics.deleteRelation(id, entryId, auth, buildMutationMeta(request));
  }

  @Post('terms')
  @HttpCode(HttpStatus.CREATED)
  @RequireAnyPermission('data_source.manage')
  async createTerm(
    @Param('id', new ZodValidationPipe(UuidParamSchema)) id: string,
    @Body(new ZodValidationPipe(CreateSemanticTermRequestSchema))
    body: CreateSemanticTermRequest,
    @CurrentAuth() auth: AuthContext,
    @Req() request: Request,
  ): Promise<SemanticTermEntry> {
    return this.semantics.createTerm(id, body, auth, buildMutationMeta(request));
  }

  @Patch('terms/:entryId')
  @RequireAnyPermission('data_source.manage')
  async updateTerm(
    @Param('id', new ZodValidationPipe(UuidParamSchema)) id: string,
    @Param('entryId', new ZodValidationPipe(UuidParamSchema)) entryId: string,
    @Body(new ZodValidationPipe(UpdateSemanticTermRequestSchema))
    body: UpdateSemanticTermRequest,
    @CurrentAuth() auth: AuthContext,
    @Req() request: Request,
  ): Promise<SemanticTermEntry> {
    return this.semantics.updateTerm(id, entryId, body, auth, buildMutationMeta(request));
  }

  @Delete('terms/:entryId')
  @HttpCode(HttpStatus.OK)
  @RequireAnyPermission('data_source.manage')
  async deleteTerm(
    @Param('id', new ZodValidationPipe(UuidParamSchema)) id: string,
    @Param('entryId', new ZodValidationPipe(UuidParamSchema)) entryId: string,
    @CurrentAuth() auth: AuthContext,
    @Req() request: Request,
  ): Promise<{ id: string; deleted: true }> {
    return this.semantics.deleteTerm(id, entryId, auth, buildMutationMeta(request));
  }

  @Post('confirm')
  @HttpCode(HttpStatus.OK)
  @RequireAnyPermission('data_source.manage')
  async confirmEntries(
    @Param('id', new ZodValidationPipe(UuidParamSchema)) id: string,
    @Body(new ZodValidationPipe(ConfirmSemanticEntriesRequestSchema))
    body: ConfirmSemanticEntriesRequest,
    @CurrentAuth() auth: AuthContext,
    @Req() request: Request,
  ): Promise<ConfirmSemanticEntriesResponse> {
    return this.semantics.confirmEntries(id, body, auth, buildMutationMeta(request));
  }

  @Get('models')
  @RequireAnyPermission('data_source.manage')
  async listSuggestionModels(
    @Param('id', new ZodValidationPipe(UuidParamSchema)) id: string,
    @CurrentAuth() auth: AuthContext,
  ): Promise<AvailableModelCatalogResponse> {
    return this.suggestions.listAuthorizedModels(id, auth);
  }

  @Post('suggestions')
  @HttpCode(HttpStatus.OK)
  @RequireAnyPermission('data_source.manage')
  async generateSuggestions(
    @Param('id', new ZodValidationPipe(UuidParamSchema)) id: string,
    @Body(new ZodValidationPipe(GenerateSemanticSuggestionsRequestSchema))
    body: GenerateSemanticSuggestionsRequest,
    @CurrentAuth() auth: AuthContext,
    @Req() request: Request,
  ): Promise<GenerateSemanticSuggestionsResponse> {
    return this.suggestions.generateSuggestions(id, body, auth, buildMutationMeta(request));
  }
}
