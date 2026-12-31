import {
  FUNCTION_PERMISSIONS,
  FunctionPermissionSchema,
  type CreateRoleRequest,
  type DeleteRoleResponse,
  type FunctionPermission,
  type ReplaceRoleMembersRequest,
  type ReplaceRolePermissionsRequest,
  type RoleAssignableUser,
  type RoleListResponse,
  type RoleMemberItem,
  type RoleMembersResponse,
  type RoleSummary,
  type UpdateRoleRequest,
  type UserStatus,
} from '@abi/shared';
import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { CLOCK, type Clock } from '../core/clock/clock.js';
import { RoleEntity } from '../core/database/entities/role.entity.js';
import { isPgUniqueViolation, toIsoString, unpackMutationRows } from '../core/database/pg-helpers.js';
import { PlatformDatabaseService } from '../core/database/platform-database.service.js';
import type { MutationAuditMeta } from '../core/http/mutation-meta.js';
import { SecurityInvalidationService } from '../core/runtime/security-invalidation.service.js';
import { AuditWriteService } from '../system/audit/audit-write.service.js';
import type { AuthContext } from './auth-context.js';
import { AuthorizationService } from './authorization.service.js';

interface RoleRow {
  id: string;
  code: string;
  name: string;
  description: string;
  is_builtin: boolean;
  created_at: Date | string;
  updated_at: Date | string;
}

interface RolePermissionRow {
  role_id: string;
  permission_code: string;
}

interface RoleMemberCountRow {
  role_id: string;
  member_count: number;
}

interface RoleMemberRow {
  user_id: string;
  username: string;
  display_name: string;
  email: string | null;
  status: UserStatus;
  assigned_at: Date | string;
}

interface AssignableUserRow {
  id: string;
  username: string;
  display_name: string;
  status: UserStatus;
}

const PERMISSION_ORDER = new Map<FunctionPermission, number>(
  FUNCTION_PERMISSIONS.map((perm, idx) => [perm, idx]),
);

function sortCanonicalPermissions(perms: Iterable<FunctionPermission>): FunctionPermission[] {
  return [...new Set(perms)].sort(
    (a, b) => (PERMISSION_ORDER.get(a) ?? 999) - (PERMISSION_ORDER.get(b) ?? 999),
  );
}

@Injectable()
export class RolesService {
  constructor(
    @Inject(PlatformDatabaseService) private readonly db: PlatformDatabaseService,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(AuthorizationService) private readonly authz: AuthorizationService,
    @Inject(AuditWriteService) private readonly audit: AuditWriteService,
    @Optional()
    @Inject(SecurityInvalidationService)
    private readonly invalidation?: SecurityInvalidationService,
  ) {}

  async listRoles(manager?: EntityManager): Promise<RoleListResponse> {
    const roles = await this.db.query<RoleRow>(
      `SELECT id, code, name, description, is_builtin, created_at, updated_at
       FROM abi_role
       ORDER BY
         CASE code
           WHEN 'admin' THEN 0
           WHEN 'creator' THEN 1
           WHEN 'viewer' THEN 2
           ELSE 3
         END ASC,
         created_at ASC,
         code ASC`,
      [],
      manager,
    );

    const permRows = await this.db.query<RolePermissionRow>(
      `SELECT role_id, permission_code FROM abi_role_permission`,
      [],
      manager,
    );

    const countRows = await this.db.query<RoleMemberCountRow>(
      `SELECT role_id, COUNT(*)::int AS member_count FROM abi_role_member GROUP BY role_id`,
      [],
      manager,
    );

    const permsByRole = new Map<string, FunctionPermission[]>();
    for (const row of permRows) {
      const parsed = FunctionPermissionSchema.safeParse(row.permission_code);
      if (!parsed.success) continue;
      const list = permsByRole.get(row.role_id) ?? [];
      list.push(parsed.data);
      permsByRole.set(row.role_id, list);
    }

    const countsByRole = new Map<string, number>();
    for (const row of countRows) {
      countsByRole.set(row.role_id, Number(row.member_count));
    }

    const items: RoleSummary[] = roles.map((row) => ({
      id: row.id,
      code: row.code,
      name: row.name,
      description: row.description,
      isBuiltin: row.is_builtin,
      permissions: sortCanonicalPermissions(permsByRole.get(row.id) ?? []),
      memberCount: countsByRole.get(row.id) ?? 0,
      createdAt: toIsoString(row.created_at),
      updatedAt: toIsoString(row.updated_at),
    }));

    return { items };
  }

  async createRole(
    input: CreateRoleRequest,
    actor: AuthContext,
    meta: MutationAuditMeta,
  ): Promise<RoleSummary> {
    const now = this.clock.now();
    const permissions = sortCanonicalPermissions(input.permissions);

    try {
      return await this.db.runInTransaction(async (manager) => {
        const existing = await this.db.query<{ id: string }>(
          `SELECT id FROM abi_role WHERE LOWER(code) = LOWER($1)`,
          [input.code],
          manager,
        );
        if (existing.length > 0) {
          throw new ConflictException({
            errorCode: 'CONFLICT',
            messageKey: 'authz.roleCodeExists',
          });
        }

        const roleRepo = manager.getRepository(RoleEntity);
        const saved = await roleRepo.save(
          roleRepo.create({
            code: input.code,
            name: input.name,
            description: input.description,
            isBuiltin: false,
            createdBy: actor.userId,
            createdAt: now,
            updatedAt: now,
          }),
        );

        for (const perm of permissions) {
          await this.db.query(
            `INSERT INTO abi_role_permission (role_id, permission_code)
             VALUES ($1, $2)
             ON CONFLICT (role_id, permission_code) DO NOTHING`,
            [saved.id, perm],
            manager,
          );
        }

        await this.audit.recordOperation(
          {
            actorUserId: actor.userId,
            actorUsername: actor.username,
            action: 'role.create',
            resourceKind: 'role',
            resourceId: saved.id,
            outcome: 'allowed',
            httpMethod: meta.httpMethod,
            httpPath: meta.httpPath,
            ipAddress: meta.ipAddress,
            userAgent: meta.userAgent,
            detail: {
              code: saved.code,
              name: saved.name,
              description: saved.description,
              permissions,
            },
          },
          manager,
        );

        return this.loadRoleSummaryOrThrow(saved.id, manager);
      });
    } catch (error) {
      if (isPgUniqueViolation(error)) {
        throw new ConflictException({
          errorCode: 'CONFLICT',
          messageKey: 'authz.roleCodeExists',
        });
      }
      throw error;
    }
  }

  async updateRole(
    roleId: string,
    input: UpdateRoleRequest,
    actor: AuthContext,
    meta: MutationAuditMeta,
  ): Promise<RoleSummary> {
    const now = this.clock.now();

    return this.db.runInTransaction(async (manager) => {
      const role = await this.lockRoleOrThrow(roleId, manager);
      if (role.is_builtin) {
        throw new ConflictException({
          errorCode: 'CONFLICT',
          messageKey: 'authz.builtinRoleImmutable',
        });
      }

      const nextName = input.name ?? role.name;
      const nextDescription = input.description ?? role.description;

      await this.db.query(
        `UPDATE abi_role
         SET name = $1, description = $2, updated_at = $3
         WHERE id = $4`,
        [nextName, nextDescription, now, role.id],
        manager,
      );

      await this.audit.recordOperation(
        {
          actorUserId: actor.userId,
          actorUsername: actor.username,
          action: 'role.update',
          resourceKind: 'role',
          resourceId: role.id,
          outcome: 'allowed',
          httpMethod: meta.httpMethod,
          httpPath: meta.httpPath,
          ipAddress: meta.ipAddress,
          userAgent: meta.userAgent,
          detail: {
            code: role.code,
            before: { name: role.name, description: role.description },
            after: { name: nextName, description: nextDescription },
          },
        },
        manager,
      );

      return this.loadRoleSummaryOrThrow(role.id, manager);
    });
  }

  async deleteRole(
    roleId: string,
    actor: AuthContext,
    meta: MutationAuditMeta,
  ): Promise<DeleteRoleResponse> {
    const now = this.clock.now();

    const result = await this.db.runInTransaction(async (manager) => {
      const role = await this.lockRoleOrThrow(roleId, manager);
      if (role.is_builtin) {
        throw new ConflictException({
          errorCode: 'CONFLICT',
          messageKey: 'authz.builtinRoleCannotDelete',
        });
      }

      // Soft-revoke any active resource grants attached to this custom role before deletion.
      const revokedGrantsRaw = await this.db.query(
        `UPDATE abi_resource_grant
         SET revoked_at = $1, revoked_by = $2, revoke_reason = 'role_deleted'
         WHERE subject_type = 'role' AND subject_id = $3 AND revoked_at IS NULL
         RETURNING id, resource_kind, resource_id, action`,
        [now, actor.userId, role.id],
        manager,
      );
      const revokedGrants = unpackMutationRows<{
        id: string;
        resource_kind: string;
        resource_id: string | null;
        action: string;
      }>(revokedGrantsRaw);

      for (const grant of revokedGrants) {
        await this.audit.recordOperation(
          {
            occurredAt: now,
            actorUserId: actor.userId,
            actorUsername: actor.username,
            action: 'resource_grant.revoke',
            resourceKind: grant.resource_kind,
            resourceId: grant.resource_id ?? '*',
            outcome: 'allowed',
            httpMethod: meta.httpMethod,
            httpPath: meta.httpPath,
            ipAddress: meta.ipAddress,
            userAgent: meta.userAgent,
            detail: {
              grantId: grant.id,
              subjectType: 'role',
              subjectId: role.id,
              resourceKind: grant.resource_kind,
              resourceId: grant.resource_id,
              action: grant.action,
              revokeReason: 'role_deleted',
            },
          },
          manager,
        );
      }

      await this.db.query(`DELETE FROM abi_role WHERE id = $1`, [role.id], manager);

      await this.audit.recordOperation(
        {
          actorUserId: actor.userId,
          actorUsername: actor.username,
          action: 'role.delete',
          resourceKind: 'role',
          resourceId: role.id,
          outcome: 'allowed',
          httpMethod: meta.httpMethod,
          httpPath: meta.httpPath,
          ipAddress: meta.ipAddress,
          userAgent: meta.userAgent,
          detail: {
            code: role.code,
            name: role.name,
            revokedGrantCount: revokedGrants.length,
          },
        },
        manager,
      );

      return { deleted: true as const, id: role.id };
    });
    this.invalidation?.emit({ type: 'role_deleted', roleId: result.id });
    return result;
  }

  async replaceRolePermissions(
    roleId: string,
    input: ReplaceRolePermissionsRequest,
    actor: AuthContext,
    meta: MutationAuditMeta,
  ): Promise<RoleSummary> {
    const now = this.clock.now();
    const nextPermissions = sortCanonicalPermissions(input.permissions);

    const result = await this.db.runInTransaction(async (manager) => {
      const role = await this.lockRoleOrThrow(roleId, manager);
      if (role.is_builtin) {
        throw new ConflictException({
          errorCode: 'CONFLICT',
          messageKey: 'authz.builtinRoleImmutable',
        });
      }

      const prevRows = await this.db.query<{ permission_code: string }>(
        `SELECT permission_code FROM abi_role_permission WHERE role_id = $1`,
        [role.id],
        manager,
      );
      const previousPermissions = sortCanonicalPermissions(
        prevRows
          .map((row) => FunctionPermissionSchema.safeParse(row.permission_code))
          .filter((res) => res.success)
          .map((res) => res.data),
      );

      await this.db.query(`DELETE FROM abi_role_permission WHERE role_id = $1`, [role.id], manager);

      for (const perm of nextPermissions) {
        await this.db.query(
          `INSERT INTO abi_role_permission (role_id, permission_code)
           VALUES ($1, $2)
           ON CONFLICT (role_id, permission_code) DO NOTHING`,
          [role.id, perm],
          manager,
        );
      }

      await this.db.query(
        `UPDATE abi_role SET updated_at = $1 WHERE id = $2`,
        [now, role.id],
        manager,
      );

      await this.audit.recordOperation(
        {
          actorUserId: actor.userId,
          actorUsername: actor.username,
          action: 'role.permissions.replace',
          resourceKind: 'role',
          resourceId: role.id,
          outcome: 'allowed',
          httpMethod: meta.httpMethod,
          httpPath: meta.httpPath,
          ipAddress: meta.ipAddress,
          userAgent: meta.userAgent,
          detail: {
            code: role.code,
            before: previousPermissions,
            after: nextPermissions,
          },
        },
        manager,
      );

      return this.loadRoleSummaryOrThrow(role.id, manager);
    });
    this.invalidation?.emit({ type: 'role_permissions_changed', roleId: result.id });
    return result;
  }

  async getRoleMembers(roleId: string, manager?: EntityManager): Promise<RoleMembersResponse> {
    const roles = await this.db.query<RoleRow>(
      `SELECT id, code, name, description, is_builtin, created_at, updated_at
       FROM abi_role
       WHERE id = $1`,
      [roleId],
      manager,
    );
    const role = roles[0];
    if (!role) {
      throw new NotFoundException({
        errorCode: 'NOT_FOUND',
        messageKey: 'authz.roleNotFound',
      });
    }

    const memberRows = await this.db.query<RoleMemberRow>(
      `SELECT
         u.id AS user_id,
         u.username,
         u.display_name,
         u.email,
         u.status,
         rm.created_at AS assigned_at
       FROM abi_role_member rm
       INNER JOIN abi_user u ON u.id = rm.user_id
       WHERE rm.role_id = $1
       ORDER BY u.username ASC`,
      [role.id],
      manager,
    );

    const userRows = await this.db.query<AssignableUserRow>(
      `SELECT id, username, display_name, status
       FROM abi_user
       ORDER BY username ASC`,
      [],
      manager,
    );

    const members: RoleMemberItem[] = memberRows.map((row) => ({
      userId: row.user_id,
      username: row.username,
      displayName: row.display_name,
      email: row.email,
      status: row.status,
      assignedAt: toIsoString(row.assigned_at),
    }));

    const assignableUsers: RoleAssignableUser[] = userRows.map((row) => ({
      userId: row.id,
      username: row.username,
      displayName: row.display_name,
      status: row.status,
    }));

    return {
      roleId: role.id,
      roleCode: role.code,
      isBuiltin: role.is_builtin,
      members,
      assignableUsers,
    };
  }

  async replaceRoleMembers(
    roleId: string,
    input: ReplaceRoleMembersRequest,
    actor: AuthContext,
    meta: MutationAuditMeta,
  ): Promise<RoleMembersResponse> {
    const now = this.clock.now();
    const uniqueUserIds = [...new Set(input.userIds)];
    let affectedUserIds: string[] = [];

    const result = await this.db.runInTransaction(async (manager) => {
      const role = await this.lockRoleOrThrow(roleId, manager);

      if (uniqueUserIds.length > 0) {
        const existingUsers = await this.db.query<{ id: string }>(
          `SELECT id FROM abi_user WHERE id = ANY($1::uuid[])`,
          [uniqueUserIds],
          manager,
        );
        if (existingUsers.length !== uniqueUserIds.length) {
          throw new BadRequestException({
            errorCode: 'VALIDATION_ERROR',
            messageKey: 'authz.userNotFound',
          });
        }
      }

      if (role.code === 'admin') {
        await this.authz.assertNotRemovingLastActiveAdmin(
          { nextAdminMemberUserIds: uniqueUserIds },
          manager,
        );
      }

      const currentRows = await this.db.query<{ user_id: string }>(
        `SELECT user_id FROM abi_role_member WHERE role_id = $1`,
        [role.id],
        manager,
      );
      const currentSet = new Set(currentRows.map((row) => row.user_id));
      const nextSet = new Set(uniqueUserIds);

      const addedUserIds = uniqueUserIds.filter((id) => !currentSet.has(id));
      const removedUserIds = [...currentSet].filter((id) => !nextSet.has(id));

      if (removedUserIds.length > 0) {
        await this.db.query(
          `DELETE FROM abi_role_member
           WHERE role_id = $1 AND user_id = ANY($2::uuid[])`,
          [role.id, removedUserIds],
          manager,
        );
      }

      for (const userId of addedUserIds) {
        await this.db.query(
          `INSERT INTO abi_role_member (role_id, user_id, created_at)
           VALUES ($1, $2, $3)
           ON CONFLICT (role_id, user_id) DO NOTHING`,
          [role.id, userId, now],
          manager,
        );
      }

      await this.db.query(
        `UPDATE abi_role SET updated_at = $1 WHERE id = $2`,
        [now, role.id],
        manager,
      );

      await this.audit.recordOperation(
        {
          actorUserId: actor.userId,
          actorUsername: actor.username,
          action: 'role.members.replace',
          resourceKind: 'role',
          resourceId: role.id,
          outcome: 'allowed',
          httpMethod: meta.httpMethod,
          httpPath: meta.httpPath,
          ipAddress: meta.ipAddress,
          userAgent: meta.userAgent,
          detail: {
            code: role.code,
            addedUserIds,
            removedUserIds,
            memberCount: uniqueUserIds.length,
          },
        },
        manager,
      );

      affectedUserIds = [...removedUserIds];
      return this.getRoleMembers(role.id, manager);
    });
    if (affectedUserIds.length > 0) {
      this.invalidation?.emit({
        type: 'role_members_changed',
        roleId,
        userIds: affectedUserIds,
      });
    }
    return result;
  }

  private async lockRoleOrThrow(roleId: string, manager: EntityManager): Promise<RoleRow> {
    const rows = await this.db.query<RoleRow>(
      `SELECT id, code, name, description, is_builtin, created_at, updated_at
       FROM abi_role
       WHERE id = $1
       FOR UPDATE`,
      [roleId],
      manager,
    );
    const role = rows[0];
    if (!role) {
      throw new NotFoundException({
        errorCode: 'NOT_FOUND',
        messageKey: 'authz.roleNotFound',
      });
    }
    return role;
  }

  private async loadRoleSummaryOrThrow(
    roleId: string,
    manager: EntityManager,
  ): Promise<RoleSummary> {
    const { items } = await this.listRoles(manager);
    const found = items.find((item) => item.id === roleId);
    if (!found) {
      throw new NotFoundException({
        errorCode: 'NOT_FOUND',
        messageKey: 'authz.roleNotFound',
      });
    }
    return found;
  }
}
