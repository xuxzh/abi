import { Module } from '@nestjs/common';
import { APP_FILTER, APP_INTERCEPTOR } from '@nestjs/core';
import { ClockModule } from './core/clock/clock.module.js';
import { AppConfigModule } from './core/config/app-config.module.js';
import { DatabaseModule } from './core/database/database.module.js';
import { HealthModule } from './core/health/health.module.js';
import { ApiExceptionFilter } from './core/http/api-exception.filter.js';
import { ApiResponseInterceptor } from './core/http/api-response.interceptor.js';
import { SecurityInvalidationModule } from './core/runtime/security-invalidation.module.js';
import { AgentModule } from './agent/agent.module.js';
import { DataModule } from './data/data.module.js';
import { IdentityModule } from './identity/identity.module.js';
import { ModelsModule } from './models/models.module.js';
import { AuditModule } from './system/audit/audit.module.js';
import { SystemModule } from './system/system.module.js';

@Module({
  imports: [
    AppConfigModule,
    ClockModule,
    DatabaseModule,
    SecurityInvalidationModule,
    HealthModule,
    AuditModule,
    IdentityModule,
    SystemModule,
    DataModule,
    AgentModule,
    ModelsModule,
  ],
  providers: [
    { provide: APP_FILTER, useClass: ApiExceptionFilter },
    { provide: APP_INTERCEPTOR, useClass: ApiResponseInterceptor },
  ],
})
export class AppModule {}
