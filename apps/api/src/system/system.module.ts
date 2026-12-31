import { Module } from '@nestjs/common';
import { AuditController } from './audit/audit.controller.js';
import { AuditQueryService } from './audit/audit-query.service.js';
import { AuditRetentionService } from './audit/audit-retention.service.js';
import { SystemSettingsController } from './settings/system-settings.controller.js';
import { SystemSettingsService } from './settings/system-settings.service.js';

@Module({
  controllers: [SystemSettingsController, AuditController],
  providers: [SystemSettingsService, AuditQueryService, AuditRetentionService],
  exports: [SystemSettingsService, AuditQueryService, AuditRetentionService],
})
export class SystemModule {}
