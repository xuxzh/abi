import type { HealthResponse } from '@abi/shared';
import { constants } from 'node:fs';
import { access, mkdir } from 'node:fs/promises';
import { Controller, Get, HttpStatus, Inject, Res, SetMetadata } from '@nestjs/common';
import type { Response } from 'express';
import { APP_CONFIG, type AppConfig } from '../config/app-config.js';
import { PlatformDatabaseService } from '../database/platform-database.service.js';
import { RAW_RESPONSE_KEY } from '../http/api-response.interceptor.js';

@Controller('health')
export class HealthController {
  constructor(
    @Inject(PlatformDatabaseService) private readonly database: PlatformDatabaseService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  @Get()
  @SetMetadata(RAW_RESPONSE_KEY, true)
  async check(@Res({ passthrough: true }) res: Response): Promise<HealthResponse> {
    const dbPing = await this.database.ping();
    const storageOk = await this.checkStorage();

    const payload: HealthResponse = {
      status: dbPing.ok && storageOk ? 'ok' : 'degraded',
      service: 'abi-api',
      checks: {
        api: { status: 'ok' },
        database: {
          status: dbPing.ok ? 'ok' : 'failed',
          type: 'postgres',
          majorVersion: dbPing.majorVersion,
        },
        storage: { status: storageOk ? 'ok' : 'failed' },
        sandbox: { status: this.config.sandboxStatus },
        model: { status: this.config.modelConfigured ? 'ok' : 'not_configured' },
      },
    };

    if (payload.status !== 'ok') {
      res.status(HttpStatus.SERVICE_UNAVAILABLE);
    }
    return payload;
  }

  private async checkStorage(): Promise<boolean> {
    try {
      await mkdir(this.config.storagePath, { recursive: true });
      await access(this.config.storagePath, constants.W_OK);
      return true;
    } catch {
      return false;
    }
  }
}
