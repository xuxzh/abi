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
import { SkillCatalogService } from './skill-catalog.service.js';
import { SkillsController } from './skills.controller.js';
import { TASK_DISPATCHER, TaskAdmissionService } from './task-admission.service.js';
import { TasksController } from './tasks.controller.js';
import { ToolRegistry } from './tool-runtime.js';

@Module({
  imports: [DatabaseModule, IdentityModule, AuditModule, ModelsModule],
  controllers: [ConversationsController, TasksController, DataRetentionController, SkillsController],
  providers: [
    ConversationsService,
    TaskAdmissionService,
    AgentRunnerService,
    DataRetentionService,
    SkillCatalogService,
    ToolRegistry,
    {
      provide: TASK_DISPATCHER,
      useValue: undefined,
    },
  ],
  exports: [
    ConversationsService,
    TaskAdmissionService,
    AgentRunnerService,
    DataRetentionService,
    SkillCatalogService,
    ToolRegistry,
  ],
})
export class AgentModule {}
