import { Module } from '@nestjs/common';
import { DatabaseModule } from '../core/database/database.module.js';
import { IdentityModule } from '../identity/identity.module.js';
import { ModelsModule } from '../models/models.module.js';
import { AuditModule } from '../system/audit/audit.module.js';
import { AgentRunnerService } from './agent-runner.service.js';
import { ConversationsController } from './conversations.controller.js';
import { ConversationsService } from './conversations.service.js';
import { DataRetentionController } from './data-retention.controller.js';
import { DataRetentionService } from './data-retention.service.js';
import { TASK_DISPATCHER, TaskAdmissionService } from './task-admission.service.js';
import { TaskEventStreamService } from './task-event-stream.service.js';
import { TasksController } from './tasks.controller.js';

@Module({
  imports: [DatabaseModule, IdentityModule, AuditModule, ModelsModule],
  controllers: [ConversationsController, TasksController, DataRetentionController],
  providers: [
    ConversationsService,
    TaskAdmissionService,
    TaskEventStreamService,
    AgentRunnerService,
    DataRetentionService,
    {
      provide: TASK_DISPATCHER,
      useValue: undefined,
    },
  ],
  exports: [
    ConversationsService,
    TaskAdmissionService,
    TaskEventStreamService,
    AgentRunnerService,
    DataRetentionService,
  ],
})
export class AgentModule {}
