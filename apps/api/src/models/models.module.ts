import { Module } from '@nestjs/common';
import { IdentityModule } from '../identity/identity.module.js';
import { AuditModule } from '../system/audit/audit.module.js';
import { SystemModule } from '../system/system.module.js';
import { ModelCapabilityProbeService } from './model-capability-probe.service.js';
import { ModelCatalogController } from './model-catalog.controller.js';
import { ModelOutboundGuardService } from './model-outbound-guard.service.js';
import { ModelProbeRateLimiterService } from './model-probe-rate-limiter.service.js';
import { ModelProvidersController } from './model-providers.controller.js';
import { ModelProvidersService } from './model-providers.service.js';
import { ModelSecretService } from './model-secret.service.js';
import { ModelUsageService } from './model-usage.service.js';
import { PiAiClientService } from './pi-ai-client.service.js';

@Module({
  imports: [IdentityModule, AuditModule, SystemModule],
  controllers: [ModelCatalogController, ModelProvidersController],
  providers: [
    ModelSecretService,
    ModelOutboundGuardService,
    ModelProvidersService,
    PiAiClientService,
    ModelProbeRateLimiterService,
    ModelUsageService,
    ModelCapabilityProbeService,
  ],
  exports: [
    ModelSecretService,
    ModelOutboundGuardService,
    ModelProvidersService,
    PiAiClientService,
    ModelProbeRateLimiterService,
    ModelUsageService,
    ModelCapabilityProbeService,
  ],
})
export class ModelsModule {}
