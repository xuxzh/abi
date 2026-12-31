import { Global, Module } from '@nestjs/common';
import { AuditWriteService } from './audit-write.service.js';

@Global()
@Module({
  providers: [AuditWriteService],
  exports: [AuditWriteService],
})
export class AuditModule {}
