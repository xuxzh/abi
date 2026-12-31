import { Module } from '@nestjs/common';
import { DatabaseModule } from '../core/database/database.module.js';
import { IdentityModule } from '../identity/identity.module.js';
import { AuditModule } from '../system/audit/audit.module.js';
import { ConversationsController } from './conversations.controller.js';
import { ConversationsService } from './conversations.service.js';
import { TASK_DISPATCHER, TaskAdmissionService } from './task-admission.service.js';
import { TasksController } from './tasks.controller.js';

@Module({
  imports: [DatabaseModule, IdentityModule, AuditModule],
  controllers: [ConversationsController, TasksController],
  providers: [
    ConversationsService,
    TaskAdmissionService,
    {
      provide: TASK_DISPATCHER,
      useValue: undefined,
    },
  ],
  exports: [ConversationsService, TaskAdmissionService],
})
export class AgentModule {}
