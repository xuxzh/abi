import { AccessLogEntity } from './access-log.entity.js';
import { AgentConversationEntity } from './agent-conversation.entity.js';
import { DataSourceApprovedColumnEntity } from './data-source-approved-column.entity.js';
import { DataSourceSchemaSnapshotEntity } from './data-source-schema-snapshot.entity.js';
import { DataSourceSecretEntity } from './data-source-secret.entity.js';
import { DataSourceEntity } from './data-source.entity.js';
import { InstanceMetaEntity } from './instance-meta.entity.js';
import { OperationAuditLogEntity } from './operation-audit-log.entity.js';
import { ResourceGrantEntity } from './resource-grant.entity.js';
import { RoleMemberEntity } from './role-member.entity.js';
import { RolePermissionEntity } from './role-permission.entity.js';
import { RoleEntity } from './role.entity.js';
import { SystemSettingEntity } from './system-setting.entity.js';
import { UserInvitationEntity } from './user-invitation.entity.js';
import { UserSessionRefreshHistoryEntity } from './user-session-refresh-history.entity.js';
import { UserSessionEntity } from './user-session.entity.js';
import { UserEntity } from './user.entity.js';

export {
  AccessLogEntity,
  AgentConversationEntity,
  DataSourceApprovedColumnEntity,
  DataSourceEntity,
  DataSourceSchemaSnapshotEntity,
  DataSourceSecretEntity,
  InstanceMetaEntity,
  OperationAuditLogEntity,
  ResourceGrantEntity,
  RoleEntity,
  RoleMemberEntity,
  RolePermissionEntity,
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
  AgentConversationEntity,
] as const;
