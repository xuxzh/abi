import { AccessLogEntity } from './access-log.entity.js';
import { AgentConversationEntity } from './agent-conversation.entity.js';
import { AgentMessageEntity } from './agent-message.entity.js';
import { AgentTaskEventEntity } from './agent-task-event.entity.js';
import { AgentTaskEntity } from './agent-task.entity.js';
import { DataSourceApprovedColumnEntity } from './data-source-approved-column.entity.js';
import { DataSourceSchemaSnapshotEntity } from './data-source-schema-snapshot.entity.js';
import { DataSourceSecretEntity } from './data-source-secret.entity.js';
import { DataSourceEntity } from './data-source.entity.js';
import { ExplorationClarificationEntity } from './exploration-clarification.entity.js';
import { ExplorationPresentationEntity } from './exploration-presentation.entity.js';
import { ExplorationQueryResultEntity } from './exploration-query-result.entity.js';
import { InstanceMetaEntity } from './instance-meta.entity.js';
import { ModelProviderSecretEntity } from './model-provider-secret.entity.js';
import { ModelProviderEntity } from './model-provider.entity.js';
import { ModelEntity } from './model.entity.js';
import { OperationAuditLogEntity } from './operation-audit-log.entity.js';
import { ResourceGrantEntity } from './resource-grant.entity.js';
import { RoleMemberEntity } from './role-member.entity.js';
import { RolePermissionEntity } from './role-permission.entity.js';
import { RoleEntity } from './role.entity.js';
import { SemanticColumnEntity } from './semantic-column.entity.js';
import { SemanticRelationEntity } from './semantic-relation.entity.js';
import { SemanticTableEntity } from './semantic-table.entity.js';
import { SemanticTermEntity } from './semantic-term.entity.js';
import { SystemSettingEntity } from './system-setting.entity.js';
import { UserInvitationEntity } from './user-invitation.entity.js';
import { UserSessionRefreshHistoryEntity } from './user-session-refresh-history.entity.js';
import { UserSessionEntity } from './user-session.entity.js';
import { UserEntity } from './user.entity.js';

export {
  AccessLogEntity,
  AgentConversationEntity,
  AgentMessageEntity,
  AgentTaskEntity,
  AgentTaskEventEntity,
  DataSourceApprovedColumnEntity,
  DataSourceEntity,
  DataSourceSchemaSnapshotEntity,
  DataSourceSecretEntity,
  ExplorationClarificationEntity,
  ExplorationPresentationEntity,
  ExplorationQueryResultEntity,
  InstanceMetaEntity,
  ModelEntity,
  ModelProviderEntity,
  ModelProviderSecretEntity,
  OperationAuditLogEntity,
  ResourceGrantEntity,
  RoleEntity,
  RoleMemberEntity,
  RolePermissionEntity,
  SemanticColumnEntity,
  SemanticRelationEntity,
  SemanticTableEntity,
  SemanticTermEntity,
  SystemSettingEntity,
  UserEntity,
  UserInvitationEntity,
  UserSessionEntity,
  UserSessionRefreshHistoryEntity,
};

export const PLATFORM_ENTITIES = [
  InstanceMetaEntity,
  UserEntity,
  UserSessionEntity,
  UserSessionRefreshHistoryEntity,
  UserInvitationEntity,
  RoleEntity,
  RolePermissionEntity,
  RoleMemberEntity,
  ResourceGrantEntity,
  SystemSettingEntity,
  OperationAuditLogEntity,
  AccessLogEntity,
  DataSourceEntity,
  DataSourceSecretEntity,
  DataSourceSchemaSnapshotEntity,
  DataSourceApprovedColumnEntity,
  SemanticTableEntity,
  SemanticColumnEntity,
  SemanticRelationEntity,
  SemanticTermEntity,
  AgentConversationEntity,
  AgentTaskEntity,
  AgentMessageEntity,
  AgentTaskEventEntity,
  ExplorationQueryResultEntity,
  ExplorationPresentationEntity,
  ExplorationClarificationEntity,
  ModelProviderEntity,
  ModelProviderSecretEntity,
  ModelEntity,
] as const;
