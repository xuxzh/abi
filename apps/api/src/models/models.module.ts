import { Module } from '@nestjs/common';
import { IdentityModule } from '../identity/identity.module.js';
import { AuditModule } from '../system/audit/audit.module.js';
import { ModelOutboundGuardService } from './model-outbound-guard.service.js';
import { ModelProvidersController } from './model-providers.controller.js';
import { ModelProvidersService } from './model-providers.service.js';
import { ModelSecretService } from './model-secret.service.js';

@Module({
  imports: [IdentityModule, AuditModule],
  controllers: [ModelProvidersController],
  providers: [ModelSecretService, ModelOutboundGuardService, ModelProvidersService],
  exports: [ModelSecretService, ModelOutboundGuardService, ModelProvidersService],
})
export class ModelsModule {}
