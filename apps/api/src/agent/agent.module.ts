import { Module } from '@nestjs/common';
import { DatabaseModule } from '../core/database/database.module.js';
import { IdentityModule } from '../identity/identity.module.js';
import { AuditModule } from '../system/audit/audit.module.js';
import { ConversationsController } from './conversations.controller.js';
import { ConversationsService } from './conversations.service.js';

@Module({
  imports: [DatabaseModule, IdentityModule, AuditModule],
  controllers: [ConversationsController],
  providers: [ConversationsService],
  exports: [ConversationsService],
})
export class AgentModule {}
