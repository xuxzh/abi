import { Global, Module } from '@nestjs/common';
import { SecurityInvalidationService } from './security-invalidation.service.js';

@Global()
@Module({
  providers: [SecurityInvalidationService],
  exports: [SecurityInvalidationService],
})
export class SecurityInvalidationModule {}
