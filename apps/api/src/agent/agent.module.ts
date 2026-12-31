import { Module } from '@nestjs/common';
import { DatabaseModule } from '../core/database/database.module.js';
import { DataModule } from '../data/data.module.js';
import { IdentityModule } from '../identity/identity.module.js';
import { ModelsModule } from '../models/models.module.js';
import { AuditModule } from '../system/audit/audit.module.js';
import { AgentRunnerService } from './agent-runner.service.js';
import { ConversationsController } from './conversations.controller.js';
import { ConversationsService } from './conversations.service.js';
import { DataRetentionController } from './data-retention.controller.js';
import { DataRetentionService } from './data-retention.service.js';
import { EXECUTION_LOCK_EXIT_HANDLER, ExecutionLockService } from './execution-lock.service.js';
import { ExplorationController } from './exploration.controller.js';
import { ExplorationExportController } from './exploration-export.controller.js';
import { ExplorationExportService } from './exploration-export.service.js';
import { ExplorationPersistenceService } from './exploration-persistence.service.js';
import { ExplorationToolsService } from './exploration-tools.service.js';
import { SkillCatalogService } from './skill-catalog.service.js';
import { SkillsController } from './skills.controller.js';
import { TASK_DISPATCHER, TaskAdmissionService } from './task-admission.service.js';
import { TaskEventStreamService } from './task-event-stream.service.js';
import { TaskRecoveryService } from './task-recovery.service.js';
import { TasksController } from './tasks.controller.js';
import { ToolRegistry } from './tool-runtime.js';

@Module({
  imports: [DatabaseModule, IdentityModule, AuditModule, ModelsModule, DataModule],
  controllers: [
    ConversationsController,
    TasksController,
    DataRetentionController,
    SkillsController,
    ExplorationController,
    ExplorationExportController,
  ],
  providers: [
    TaskRecoveryService,
    ExecutionLockService,
    ConversationsService,
    TaskAdmissionService,
    TaskEventStreamService,
    AgentRunnerService,
    DataRetentionService,
    ExplorationPersistenceService,
    ExplorationExportService,
    ExplorationToolsService,
    SkillCatalogService,
    ToolRegistry,
    {
      provide: TASK_DISPATCHER,
      useValue: undefined,
    },
    {
      provide: EXECUTION_LOCK_EXIT_HANDLER,
      useValue: undefined,
    },
  ],
  exports: [
    ConversationsService,
    TaskAdmissionService,
    TaskEventStreamService,
    AgentRunnerService,
    DataRetentionService,
    ExplorationPersistenceService,
    ExplorationExportService,
    ExplorationToolsService,
    ExecutionLockService,
    TaskRecoveryService,
    SkillCatalogService,
    ToolRegistry,
  ],
})
export class AgentModule {}
