import { Module } from '@nestjs/common';
import { IdentityModule } from '../identity/identity.module.js';
import { AuditModule } from '../system/audit/audit.module.js';
import { SystemModule } from '../system/system.module.js';
import { ModelCatalogController } from './model-catalog.controller.js';
import { ModelOutboundGuardService } from './model-outbound-guard.service.js';
import { ModelProvidersController } from './model-providers.controller.js';
import { ModelProvidersService } from './model-providers.service.js';
import { ModelSecretService } from './model-secret.service.js';

@Module({
  imports: [IdentityModule, AuditModule, SystemModule],
  controllers: [ModelCatalogController, ModelProvidersController],
  providers: [ModelSecretService, ModelOutboundGuardService, ModelProvidersService],
  exports: [ModelSecretService, ModelOutboundGuardService, ModelProvidersService],
})
export class ModelsModule {}
