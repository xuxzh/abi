import type {
  AssignableRolesResponse,
  AuthUserRole,
  CreateUserRequest,
  Locale,
  ResetUserPasswordResponse,
  UpdateUserRequest,
  UpdateUserStatusRequest,
  UserListQuery,
  UserListResponse,
  UserStatus,
  UserSummary,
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
import { UserEntity } from '../core/database/entities/user.entity.js';
import {
  escapeLikePattern,
  isPgUniqueViolation,
  toIsoString,
} from '../core/database/pg-helpers.js';
import { PlatformDatabaseService } from '../core/database/platform-database.service.js';
import type { MutationAuditMeta } from '../core/http/mutation-meta.js';
import { SecurityInvalidationService } from '../core/runtime/security-invalidation.service.js';
import { AuditWriteService } from '../system/audit/audit-write.service.js';
import type { AuthContext } from './auth-context.js';
import { AuthorizationService } from './authorization.service.js';
import { PasswordService } from './password.service.js';
import { SessionService } from './session.service.js';

interface UserRow {
  id: string;
  username: string;
  display_name: string;
  email: string | null;
  status: UserStatus;
  locale: Locale | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface UserRoleJoinRow {
  user_id: string;
  role_id: string;
  code: string;
  name: string;
  is_builtin: boolean;
}

interface RoleIdCodeRow {
  id: string;
  code: string;
  name: string;
  is_builtin: boolean;
}

@Injectable()
export class UsersService {
  constructor(
    @Inject(PlatformDatabaseService) private readonly db: PlatformDatabaseService,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(PasswordService) private readonly passwords: PasswordService,
    @Inject(SessionService) private readonly sessions: SessionService,
    @Inject(AuthorizationService) private readonly authz: AuthorizationService,
    @Inject(AuditWriteService) private readonly audit: AuditWriteService,
    @Optional()
    @Inject(SecurityInvalidationService)
    private readonly invalidation?: SecurityInvalidationService,
  ) {}

  async listAssignableRoles(manager?: EntityManager): Promise<AssignableRolesResponse> {
    const rows = await this.db.query<RoleIdCodeRow>(
      `SELECT id, code, name, is_builtin
       FROM abi_role
       ORDER BY
         CASE code
           WHEN 'admin' THEN 0
           WHEN 'creator' THEN 1
           WHEN 'viewer' THEN 2
           ELSE 3
         END ASC,
         code ASC`,
      [],
      manager,
    );
    return {
      items: rows.map((row) => ({
        id: row.id,
        code: row.code,
        name: row.name,
        isBuiltin: row.is_builtin,
      })),
    };
  }

  async listUsers(query: UserListQuery): Promise<UserListResponse> {
    const conditions: string[] = [];
    const params: unknown[] = [];

    if (query.keyword) {
      params.push(`%${escapeLikePattern(query.keyword)}%`);
      const idx = params.length;
      conditions.push(
        `(u.username ILIKE $${idx} ESCAPE '\\' OR u.display_name ILIKE $${idx} ESCAPE '\\' OR COALESCE(u.email, '') ILIKE $${idx} ESCAPE '\\')`,
      );
    }

    if (query.status) {
      params.push(query.status);
      conditions.push(`u.status = $${params.length}`);
    }

    if (query.roleId) {
      params.push(query.roleId);
      conditions.push(
        `EXISTS (SELECT 1 FROM abi_role_member rm WHERE rm.user_id = u.id AND rm.role_id = $${params.length})`,
      );
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const countRows = await this.db.query<{ total: number }>(
      `SELECT COUNT(*)::int AS total FROM abi_user u ${whereClause}`,
      params,
    );
    const total = Number(countRows[0]?.total ?? 0);

    const offset = (query.page - 1) * query.pageSize;
    const itemParams = [...params, query.pageSize, offset];
    const userRows = await this.db.query<UserRow>(
      `SELECT u.id, u.username, u.display_name, u.email, u.status, u.locale, u.created_at, u.updated_at
       FROM abi_user u
       ${whereClause}
       ORDER BY u.created_at DESC, u.username ASC
       LIMIT $${itemParams.length - 1} OFFSET $${itemParams.length}`,
      itemParams,
    );

    const items = await this.hydrateUserSummaries(userRows);
    return {
      items,
      total,
      page: query.page,
      pageSize: query.pageSize,
    };
  }

  async createUser(
    input: CreateUserRequest,
    actor: AuthContext,
    meta: MutationAuditMeta,
  ): Promise<UserSummary> {
    const uniqueRoleIds = [...new Set(input.roleIds)];
    await this.assertRolesExist(uniqueRoleIds);
    await this.passwords.assertPasswordPolicy(input.password, {
      username: input.username,
      field: 'password',
    });

    const passwordHash = await this.passwords.hashPassword(input.password);
    const now = this.clock.now();

    try {
      return await this.db.runInTransaction(async (manager) => {
        const existing = await this.db.query<{ id: string }>(
          `SELECT id FROM abi_user WHERE LOWER(username) = LOWER($1)`,
          [input.username],
          manager,
        );
        if (existing.length > 0) {
          throw new ConflictException({
            errorCode: 'CONFLICT',
            messageKey: 'users.usernameExists',
          });
        }

        const roles = await this.assertRolesExist(uniqueRoleIds, manager);

        const userRepo = manager.getRepository(UserEntity);
        const saved = await userRepo.save(
          userRepo.create({
            username: input.username,
            displayName: input.displayName,
            email: input.email ?? null,
            passwordHash,
            status: 'active',
            locale: null,
            createdBy: actor.userId,
            createdAt: now,
            updatedAt: now,
          }),
        );

        for (const roleId of uniqueRoleIds) {
          await this.db.query(
            `INSERT INTO abi_role_member (role_id, user_id, created_at)
             VALUES ($1, $2, $3)
             ON CONFLICT (role_id, user_id) DO NOTHING`,
            [roleId, saved.id, now],
            manager,
          );
        }

        await this.audit.recordOperation(
          {
            occurredAt: now,
            actorUserId: actor.userId,
            actorUsername: actor.username,
            action: 'user.create',
            resourceKind: 'user',
            resourceId: saved.id,
            outcome: 'allowed',
            httpMethod: meta.httpMethod,
            httpPath: meta.httpPath,
            ipAddress: meta.ipAddress,
            userAgent: meta.userAgent,
            detail: {
              username: saved.username,
              displayName: saved.displayName,
              email: saved.email,
              roleCodes: roles.map((r) => r.code),
            },
          },
          manager,
        );

        return this.loadUserSummaryOrThrow(saved.id, manager);
      });
    } catch (error) {
      if (isPgUniqueViolation(error)) {
        throw new ConflictException({
          errorCode: 'CONFLICT',
          messageKey: 'users.usernameExists',
        });
      }
      throw error;
    }
  }

  async updateUser(
    userId: string,
    input: UpdateUserRequest,
    actor: AuthContext,
    meta: MutationAuditMeta,
  ): Promise<UserSummary> {
    const now = this.clock.now();
    const uniqueRoleIds = input.roleIds ? [...new Set(input.roleIds)] : undefined;

    const rolesChanged = { value: false };
    const result = await this.db.runInTransaction(async (manager) => {
      const user = await this.lockUserOrThrow(userId, manager);
      const currentRoles = await this.loadRolesForUser(user.id, manager);
      const currentRoleIds = currentRoles.map((r) => r.id);

      let nextRoleCodes = currentRoles.map((r) => r.code);
      if (uniqueRoleIds !== undefined) {
        const nextRoles = await this.assertRolesExist(uniqueRoleIds, manager);
        nextRoleCodes = nextRoles.map((r) => r.code);

        const hadAdminRole = currentRoles.some((r) => r.code === 'admin');
        const keepsAdminRole = nextRoles.some((r) => r.code === 'admin');
        if (hadAdminRole && !keepsAdminRole) {
          await this.authz.assertNotRemovingLastActiveAdmin(
            { removeUserIds: [user.id] },
            manager,
          );
        }

        await this.db.query(
          `DELETE FROM abi_role_member WHERE user_id = $1`,
          [user.id],
          manager,
        );
        for (const roleId of uniqueRoleIds) {
          await this.db.query(
            `INSERT INTO abi_role_member (role_id, user_id, created_at)
             VALUES ($1, $2, $3)
             ON CONFLICT (role_id, user_id) DO NOTHING`,
            [roleId, user.id, now],
            manager,
          );
        }
      }

      const nextDisplayName = input.displayName ?? user.display_name;
      const nextEmail = input.email !== undefined ? input.email : user.email;

      await this.db.query(
        `UPDATE abi_user
         SET display_name = $1, email = $2, updated_at = $3
         WHERE id = $4`,
        [nextDisplayName, nextEmail, now, user.id],
        manager,
      );

      await this.audit.recordOperation(
        {
          occurredAt: now,
          actorUserId: actor.userId,
          actorUsername: actor.username,
          action: 'user.update',
          resourceKind: 'user',
          resourceId: user.id,
          outcome: 'allowed',
          httpMethod: meta.httpMethod,
          httpPath: meta.httpPath,
          ipAddress: meta.ipAddress,
          userAgent: meta.userAgent,
          detail: {
            username: user.username,
            before: {
              displayName: user.display_name,
              email: user.email,
              roleIds: currentRoleIds,
              roleCodes: currentRoles.map((r) => r.code),
            },
            after: {
              displayName: nextDisplayName,
              email: nextEmail,
              roleIds: uniqueRoleIds ?? currentRoleIds,
              roleCodes: nextRoleCodes,
            },
          },
        },
        manager,
      );

      if (uniqueRoleIds !== undefined) {
        const prevSet = new Set(currentRoleIds);
        rolesChanged.value =
          uniqueRoleIds.length !== prevSet.size || uniqueRoleIds.some((id) => !prevSet.has(id));
      }

      return this.loadUserSummaryOrThrow(user.id, manager);
    });
    if (rolesChanged.value) {
      this.invalidation?.emit({ type: 'user_roles_changed', userId: result.id });
    }
    return result;
  }

  async updateUserStatus(
    userId: string,
    input: UpdateUserStatusRequest,
    actor: AuthContext,
    meta: MutationAuditMeta,
  ): Promise<UserSummary> {
    const now = this.clock.now();

    const result = await this.db.runInTransaction(async (manager) => {
      const user = await this.lockUserOrThrow(userId, manager);
      const previousStatus = user.status;

      if (input.status === 'disabled' && previousStatus === 'active') {
        await this.authz.assertNotRemovingLastActiveAdmin(
          { disablingUserId: user.id },
          manager,
        );
      }

      let revokedSessionCount = 0;
      await this.db.query(
        `UPDATE abi_user SET status = $1, updated_at = $2 WHERE id = $3`,
        [input.status, now, user.id],
        manager,
      );

      if (input.status === 'disabled') {
        revokedSessionCount = await this.sessions.revokeAllUserSessions(
          user.id,
          'user_disabled',
          undefined,
          manager,
        );
        await this.audit.recordAccess(
          {
            occurredAt: now,
            eventType: 'user.status.disable',
            userId: user.id,
            usernameAttempted: user.username,
            outcome: 'allowed',
            reasonCode: 'USER_DISABLED',
            ipAddress: meta.ipAddress,
            userAgent: meta.userAgent,
          },
          manager,
        );
      }

      await this.audit.recordOperation(
        {
          occurredAt: now,
          actorUserId: actor.userId,
          actorUsername: actor.username,
          action: input.status === 'disabled' ? 'user.disable' : 'user.enable',
          resourceKind: 'user',
          resourceId: user.id,
          outcome: 'allowed',
          httpMethod: meta.httpMethod,
          httpPath: meta.httpPath,
          ipAddress: meta.ipAddress,
          userAgent: meta.userAgent,
          detail: {
            username: user.username,
            before: { status: previousStatus },
            after: { status: input.status },
            revokedSessionCount,
          },
        },
        manager,
      );

      return this.loadUserSummaryOrThrow(user.id, manager);
    });
    if (result.status === 'disabled') {
      this.invalidation?.emit({ type: 'user_disabled', userId: result.id });
    }
    return result;
  }

  async resetPassword(
    userId: string,
    newPassword: string,
    actor: AuthContext,
    meta: MutationAuditMeta,
  ): Promise<ResetUserPasswordResponse> {
    const existingRows = await this.db.query<{ id: string; username: string }>(
      `SELECT id, username FROM abi_user WHERE id = $1`,
      [userId],
    );
    const target = existingRows[0];
    if (!target) {
      throw new NotFoundException({
        errorCode: 'NOT_FOUND',
        messageKey: 'authz.userNotFound',
      });
    }

    await this.passwords.assertPasswordPolicy(newPassword, {
      username: target.username,
      field: 'newPassword',
    });

    const passwordHash = await this.passwords.hashPassword(newPassword);
    const now = this.clock.now();

    return this.db.runInTransaction(async (manager) => {
      const user = await this.lockUserOrThrow(userId, manager);

      await this.db.query(
        `UPDATE abi_user SET password_hash = $1, updated_at = $2 WHERE id = $3`,
        [passwordHash, now, user.id],
        manager,
      );

      const revokedSessionCount = await this.sessions.revokeAllUserSessions(
        user.id,
        'password_reset',
        undefined,
        manager,
      );

      await this.audit.recordOperation(
        {
          occurredAt: now,
          actorUserId: actor.userId,
          actorUsername: actor.username,
          action: 'user.password.reset',
          resourceKind: 'user',
          resourceId: user.id,
          outcome: 'allowed',
          httpMethod: meta.httpMethod,
          httpPath: meta.httpPath,
          ipAddress: meta.ipAddress,
          userAgent: meta.userAgent,
          detail: {
            username: user.username,
            revokedSessionCount,
          },
        },
        manager,
      );

      await this.audit.recordAccess(
        {
          occurredAt: now,
          eventType: 'user.password.reset',
          userId: user.id,
          usernameAttempted: user.username,
          outcome: 'allowed',
          reasonCode: 'PASSWORD_RESET',
          ipAddress: meta.ipAddress,
          userAgent: meta.userAgent,
        },
        manager,
      );

      return {
        reset: true,
        userId: user.id,
        revokedSessionCount,
      };
    });
  }

  private async lockUserOrThrow(userId: string, manager: EntityManager): Promise<UserRow> {
    const rows = await this.db.query<UserRow>(
      `SELECT id, username, display_name, email, status, locale, created_at, updated_at
       FROM abi_user
       WHERE id = $1
       FOR UPDATE`,
      [userId],
      manager,
    );
    const user = rows[0];
    if (!user) {
      throw new NotFoundException({
        errorCode: 'NOT_FOUND',
        messageKey: 'authz.userNotFound',
      });
    }
    return user;
  }

  private async assertRolesExist(
    roleIds: readonly string[],
    manager?: EntityManager,
  ): Promise<RoleIdCodeRow[]> {
    const unique = [...new Set(roleIds)];
    if (unique.length === 0) {
      throw new BadRequestException({
        errorCode: 'VALIDATION_ERROR',
        messageKey: 'users.invalidRoles',
      });
    }
    const rows = await this.db.query<RoleIdCodeRow>(
      `SELECT id, code, name, is_builtin FROM abi_role WHERE id = ANY($1::uuid[])`,
      [unique],
      manager,
    );
    if (rows.length !== unique.length) {
      throw new BadRequestException({
        errorCode: 'VALIDATION_ERROR',
        messageKey: 'users.invalidRoles',
      });
    }
    return rows;
  }

  private async loadRolesForUser(
    userId: string,
    manager?: EntityManager,
  ): Promise<AuthUserRole[]> {
    const rows = await this.db.query<RoleIdCodeRow>(
      `SELECT r.id, r.code, r.name, r.is_builtin
       FROM abi_role r
       INNER JOIN abi_role_member rm ON rm.role_id = r.id
       WHERE rm.user_id = $1
       ORDER BY r.is_builtin DESC, r.code ASC`,
      [userId],
      manager,
    );
    return rows.map((row) => ({
      id: row.id,
      code: row.code,
      name: row.name,
      isBuiltin: row.is_builtin,
    }));
  }

  private async loadUserSummaryOrThrow(
    userId: string,
    manager: EntityManager,
  ): Promise<UserSummary> {
    const rows = await this.db.query<UserRow>(
      `SELECT id, username, display_name, email, status, locale, created_at, updated_at
       FROM abi_user
       WHERE id = $1`,
      [userId],
      manager,
    );
    const items = await this.hydrateUserSummaries(rows, manager);
    const found = items[0];
    if (!found) {
      throw new NotFoundException({
        errorCode: 'NOT_FOUND',
        messageKey: 'authz.userNotFound',
      });
    }
    return found;
  }

  private async hydrateUserSummaries(
    userRows: readonly UserRow[],
    manager?: EntityManager,
  ): Promise<UserSummary[]> {
    if (userRows.length === 0) {
      return [];
    }
    const userIds = userRows.map((row) => row.id);
    const roleRows = await this.db.query<UserRoleJoinRow>(
      `SELECT rm.user_id, r.id AS role_id, r.code, r.name, r.is_builtin
       FROM abi_role_member rm
       INNER JOIN abi_role r ON r.id = rm.role_id
       WHERE rm.user_id = ANY($1::uuid[])
       ORDER BY r.is_builtin DESC, r.code ASC`,
      [userIds],
      manager,
    );

    const rolesByUser = new Map<string, AuthUserRole[]>();
    for (const row of roleRows) {
      const list = rolesByUser.get(row.user_id) ?? [];
      list.push({
        id: row.role_id,
        code: row.code,
        name: row.name,
        isBuiltin: row.is_builtin,
      });
      rolesByUser.set(row.user_id, list);
    }

    return userRows.map((row) => ({
      id: row.id,
      username: row.username,
      displayName: row.display_name,
      email: row.email,
      status: row.status,
      locale: row.locale,
      roles: rolesByUser.get(row.id) ?? [],
      createdAt: toIsoString(row.created_at),
      updatedAt: toIsoString(row.updated_at),
    }));
  }
}
