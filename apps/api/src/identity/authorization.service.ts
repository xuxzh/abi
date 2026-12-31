import {
  FunctionPermissionSchema,
  projectNavigationCapabilities,
  type FunctionPermission,
  type NavigationCapabilities,
} from '@abi/shared';
import { ConflictException, Inject, Injectable } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { PlatformDatabaseService } from '../core/database/platform-database.service.js';

export interface PermissionCheckResult {
  readonly allowed: boolean;
  readonly effective: FunctionPermission[];
  readonly missing: FunctionPermission[];
}

export interface AssertLastActiveAdminOptions {
  /**
   * Proposed complete member list for the `admin` role (used when replacing `admin` role members).
   */
  readonly nextAdminMemberUserIds?: readonly string[];
  /**
   * Specific user IDs being removed from the `admin` role or disabled.
   */
  readonly removeUserIds?: readonly string[];
  /**
   * Single user ID being disabled (convenience alias for removeUserIds).
   */
  readonly disablingUserId?: string;
}

interface PermissionCodeRow {
  permission_code: string;
}

interface IdRow {
  id: string;
}

@Injectable()
export class AuthorizationService {
  constructor(
    @Inject(PlatformDatabaseService) private readonly db: PlatformDatabaseService,
  ) {}

  /**
   * Live computation of a user's effective Function Permissions as the union of all
   * assigned roles. Strictly no `admin` super-bypass.
   */
  async getEffectivePermissions(
    userId: string,
    manager?: EntityManager,
  ): Promise<FunctionPermission[]> {
    const rows = await this.db.query<PermissionCodeRow>(
      `SELECT DISTINCT rp.permission_code
       FROM abi_role_permission rp
       INNER JOIN abi_role_member rm ON rm.role_id = rp.role_id
       WHERE rm.user_id = $1
       ORDER BY rp.permission_code ASC`,
      [userId],
      manager,
    );

    const permissions: FunctionPermission[] = [];
    for (const row of rows) {
      const parsed = FunctionPermissionSchema.safeParse(row.permission_code);
      if (parsed.success) {
        permissions.push(parsed.data);
      }
    }
    return permissions;
  }

  async checkPermissions(
    userId: string,
    required: readonly FunctionPermission[],
    manager?: EntityManager,
  ): Promise<PermissionCheckResult> {
    const effective = await this.getEffectivePermissions(userId, manager);
    if (required.length === 0) {
      return { allowed: true, effective, missing: [] };
    }

    const effectiveSet = new Set<FunctionPermission>(effective);
    const missing = required.filter((perm) => !effectiveSet.has(perm));
    return {
      allowed: missing.length === 0,
      effective,
      missing,
    };
  }

  async hasPermissions(
    userId: string,
    required: readonly FunctionPermission[],
    manager?: EntityManager,
  ): Promise<boolean> {
    const result = await this.checkPermissions(userId, required, manager);
    return result.allowed;
  }

  async getNavigationCapabilities(
    userId: string,
    manager?: EntityManager,
  ): Promise<NavigationCapabilities> {
    const effective = await this.getEffectivePermissions(userId, manager);
    return projectNavigationCapabilities(effective);
  }

  /**
   * Anti-lockout guard reusable across role-member replacement (#5), user role edits (#7),
   * and user deactivation (#7). Locks the `admin` role row when run inside a transaction
   * to prevent concurrent races from removing the last two active administrators.
   */
  async assertNotRemovingLastActiveAdmin(
    options: AssertLastActiveAdminOptions,
    manager?: EntityManager,
  ): Promise<void> {
    const adminRoles = await this.db.query<IdRow>(
      `SELECT id FROM abi_role WHERE code = 'admin' FOR UPDATE`,
      [],
      manager,
    );
    const adminRoleId = adminRoles[0]?.id;
    if (!adminRoleId) {
      return;
    }

    if (options.nextAdminMemberUserIds !== undefined) {
      const uniqueNextIds = [...new Set(options.nextAdminMemberUserIds)];
      if (uniqueNextIds.length === 0) {
        throw new ConflictException({
          errorCode: 'CONFLICT',
          messageKey: 'authz.lastActiveAdmin',
        });
      }

      const activeNextRows = await this.db.query<IdRow>(
        `SELECT id FROM abi_user WHERE id = ANY($1::uuid[]) AND status = 'active'`,
        [uniqueNextIds],
        manager,
      );
      if (activeNextRows.length === 0) {
        throw new ConflictException({
          errorCode: 'CONFLICT',
          messageKey: 'authz.lastActiveAdmin',
        });
      }
      return;
    }

    const removingIds = new Set<string>(options.removeUserIds ?? []);
    if (options.disablingUserId) {
      removingIds.add(options.disablingUserId);
    }
    if (removingIds.size === 0) {
      return;
    }

    const activeAdminRows = await this.db.query<IdRow>(
      `SELECT u.id
       FROM abi_role_member rm
       INNER JOIN abi_user u ON u.id = rm.user_id
       WHERE rm.role_id = $1 AND u.status = 'active'`,
      [adminRoleId],
      manager,
    );

    const activeAdminIds = activeAdminRows.map((row) => row.id);
    const affectsActiveAdmin = activeAdminIds.some((id) => removingIds.has(id));
    if (!affectsActiveAdmin) {
      return;
    }

    const remainingActiveAdmins = activeAdminIds.filter((id) => !removingIds.has(id));
    if (remainingActiveAdmins.length === 0) {
      throw new ConflictException({
        errorCode: 'CONFLICT',
        messageKey: 'authz.lastActiveAdmin',
      });
    }
  }
}
