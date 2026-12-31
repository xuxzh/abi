import {
  ExplorationExportRequestSchema,
  type ExplorationExportRequest,
} from '@abi/shared';
import {
  Body,
  Controller,
  HttpStatus,
  Inject,
  Post,
  Req,
  Res,
  SetMetadata,
  UseGuards,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { RAW_RESPONSE_KEY } from '../core/http/api-response.interceptor.js';
import { buildMutationMeta } from '../core/http/mutation-meta.js';
import { ZodValidationPipe } from '../core/http/zod-validation.pipe.js';
import { AuthGuard, CurrentAuth, type AuthContext } from '../identity/index.js';
import { ExplorationExportService } from './exploration-export.service.js';

@Controller('exploration')
@UseGuards(AuthGuard)
export class ExplorationExportController {
  constructor(
    @Inject(ExplorationExportService)
    private readonly exports: ExplorationExportService,
  ) {}

  @Post('exports')
  @SetMetadata(RAW_RESPONSE_KEY, true)
  async exportResult(
    @Body(new ZodValidationPipe(ExplorationExportRequestSchema))
    body: ExplorationExportRequest,
    @CurrentAuth() auth: AuthContext,
    @Req() request: Request,
    @Res() response: Response,
  ): Promise<void> {
    const artifact = await this.exports.exportExploration(
      auth,
      body,
      buildMutationMeta(request),
    );

    response.status(HttpStatus.OK);
    response.setHeader('Content-Type', artifact.contentType);
    response.setHeader('Content-Disposition', artifact.contentDisposition);
    response.setHeader('Content-Length', String(artifact.byteSize));
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-ABI-Export-Format', artifact.format);
    response.setHeader('X-ABI-Export-Row-Count', String(artifact.rowCount));
    response.setHeader('X-ABI-Export-Byte-Size', String(artifact.byteSize));
    response.setHeader('X-ABI-Export-Truncated', artifact.truncated ? 'true' : 'false');
    response.setHeader(
      'X-ABI-Export-Formula-Guard-Count',
      String(artifact.formulaGuardAppliedCount),
    );
    response.end(artifact.body);
  }
}
