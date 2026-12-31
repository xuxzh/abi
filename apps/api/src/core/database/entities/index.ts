import { AccessLogEntity } from './access-log.entity.js';
import { InstanceMetaEntity } from './instance-meta.entity.js';
import { OperationAuditLogEntity } from './operation-audit-log.entity.js';
import { ResourceGrantEntity } from './resource-grant.entity.js';
import { RoleMemberEntity } from './role-member.entity.js';
import { RolePermissionEntity } from './role-permission.entity.js';
import { RoleEntity } from './role.entity.js';
import { SystemSettingEntity } from './system-setting.entity.js';
import { UserInvitationEntity } from './user-invitation.entity.js';
import { UserSessionEntity } from './user-session.entity.js';
import { UserEntity } from './user.entity.js';

export {
  AccessLogEntity,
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
};

export const PLATFORM_ENTITIES = [
  InstanceMetaEntity,
  UserEntity,
  UserSessionEntity,
  UserInvitationEntity,
  RoleEntity,
  RolePermissionEntity,
  RoleMemberEntity,
  ResourceGrantEntity,
  SystemSettingEntity,
  OperationAuditLogEntity,
  AccessLogEntity,
] as const;
