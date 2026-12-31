import type {
  CreateResourceGrantRequest,
  ResourceGrantAction,
  ResourceGrantItem,
  ResourceGrantListQuery,
  ResourceGrantListResponse,
  ResourceGrantRoleSubject,
  ResourceGrantSubjectsResponse,
  ResourceGrantUserSubject,
  ResourceKind,
  ResourceSubjectType,
  RevokeResourceGrantRequest,
  UserStatus,
} from '@abi/shared';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { z } from 'zod';
import { CLOCK, type Clock } from '../core/clock/clock.js';
import { ResourceGrantEntity } from '../core/database/entities/resource-grant.entity.js';
import { isPgUniqueViolation, toIsoString } from '../core/database/pg-helpers.js';
import { PlatformDatabaseService } from '../core/database/platform-database.service.js';
import type { MutationAuditMeta } from '../core/http/mutation-meta.js';
import { SecurityInvalidationService } from '../core/runtime/security-invalidation.service.js';
import { AuditWriteService } from '../system/audit/audit-write.service.js';
import type { AuthContext } from './auth-context.js';
import { AuthorizationService } from './authorization.service.js';

interface ResourceGrantRow {
  id: string;
  subject_type: ResourceSubjectType;
  subject_id: string;
  subject_label: string | null;
  subject_code: string | null;
  resource_kind: ResourceKind;
  resource_id: string | null;
  action: ResourceGrantAction;
  created_by: string | null;
  created_at: Date | string;
  revoked_at: Date | string | null;
  revoked_by: string | null;
  revoke_reason: string | null;
}

interface RoleSubjectRow {
  id: string;
  code: string;
  name: string;
  is_builtin: boolean;
}

interface UserSubjectRow {
  id: string;
  username: string;
  display_name: string;
  status: UserStatus;
}

function mapGrantRow(row: ResourceGrantRow): ResourceGrantItem {
  const revokedAt = row.revoked_at ? toIsoString(row.revoked_at) : null;
  return {
    id: row.id,
    subjectType: row.subject_type,
    subjectId: row.subject_id,
    subjectLabel: row.subject_label ?? row.subject_id,
    subjectCode: row.subject_code,
    resourceKind: row.resource_kind,
    resourceId: row.resource_id,
    action: row.action,
    status: revokedAt ? 'revoked' : 'active',
    createdBy: row.created_by,
    createdAt: toIsoString(row.created_at),
    revokedAt,
    revokedBy: row.revoked_by,
    revokeReason: row.revoke_reason,
  };
}

const ENRICHED_GRANT_SELECT = `
  SELECT
    rg.id,
    rg.subject_type,
    rg.subject_id,
    CASE
      WHEN rg.subject_type = 'role' THEN r.name
      ELSE u.display_name
    END AS subject_label,
    CASE
      WHEN rg.subject_type = 'role' THEN r.code
      ELSE u.username
    END AS subject_code,
    rg.resource_kind,
    rg.resource_id,
    rg.action,
    rg.created_by,
    rg.created_at,
    rg.revoked_at,
    rg.revoked_by,
    rg.revoke_reason
  FROM abi_resource_grant rg
  LEFT JOIN abi_role r
    ON rg.subject_type = 'role' AND r.id = rg.subject_id
  LEFT JOIN abi_user u
    ON rg.subject_type = 'user' AND u.id = rg.subject_id
`;

@Injectable()
export class ResourceGrantsService {
  constructor(
    @Inject(PlatformDatabaseService) private readonly db: PlatformDatabaseService,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(AuthorizationService) private readonly authz: AuthorizationService,
    @Inject(AuditWriteService) private readonly audit: AuditWriteService,
    @Optional()
    @Inject(SecurityInvalidationService)
    private readonly invalidation?: SecurityInvalidationService,
  ) {}

  async listSubjects(manager?: EntityManager): Promise<ResourceGrantSubjectsResponse> {
    const roleRows = await this.db.query<RoleSubjectRow>(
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

    const userRows = await this.db.query<UserSubjectRow>(
      `SELECT id, username, display_name, status
       FROM abi_user
       ORDER BY username ASC`,
      [],
      manager,
    );

    const roles: ResourceGrantRoleSubject[] = roleRows.map((row) => ({
      id: row.id,
      code: row.code,
      name: row.name,
      isBuiltin: row.is_builtin,
    }));

    const users: ResourceGrantUserSubject[] = userRows.map((row) => ({
      id: row.id,
      username: row.username,
      displayName: row.display_name,
      status: row.status,
    }));

    return { roles, users };
  }

  async listGrants(
    query: ResourceGrantListQuery,
    manager?: EntityManager,
  ): Promise<ResourceGrantListResponse> {
    const conditions: string[] = [];
    const params: unknown[] = [];

    if (query.subjectType) {
      params.push(query.subjectType);
      conditions.push(`rg.subject_type = $${params.length}`);
    }
    if (query.subjectId) {
      params.push(query.subjectId);
      conditions.push(`rg.subject_id = $${params.length}`);
    }
    if (query.resourceKind) {
      params.push(query.resourceKind);
      conditions.push(`rg.resource_kind = $${params.length}`);
    }
    if (query.resourceId) {
      params.push(query.resourceId);
      conditions.push(`rg.resource_id = $${params.length}`);
    }
    if (query.status === 'active') {
      conditions.push('rg.revoked_at IS NULL');
    } else if (query.status === 'revoked') {
      conditions.push('rg.revoked_at IS NOT NULL');
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const countRows = await this.db.query<{ total: number }>(
      `SELECT COUNT(*)::int AS total FROM abi_resource_grant rg ${whereClause}`,
      params,
      manager,
    );
    const total = Number(countRows[0]?.total ?? 0);

    const offset = (query.page - 1) * query.pageSize;
    const dataParams = [...params, query.pageSize, offset];
    const rows = await this.db.query<ResourceGrantRow>(
      `${ENRICHED_GRANT_SELECT}
       ${whereClause}
       ORDER BY rg.created_at DESC, rg.id DESC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      dataParams,
      manager,
    );

    return {
      items: rows.map(mapGrantRow),
      total,
      page: query.page,
      pageSize: query.pageSize,
    };
  }

  async createGrant(
    input: CreateResourceGrantRequest,
    actor: AuthContext,
    meta: MutationAuditMeta,
  ): Promise<ResourceGrantItem> {
    const now = this.clock.now();
    const resourceId = input.resourceId ?? null;

    return this.db.runInTransaction(async (manager) => {
      if (input.resourceKind === 'model') {
        await this.assertModelGrantPermissions(actor.userId, manager);
        if (input.subjectType !== 'role') {
          throw new BadRequestException({
            errorCode: 'VALIDATION_ERROR',
            messageKey: 'authz.modelGrantRoleOnly',
          });
        }
        if (input.action !== 'use') {
          throw new BadRequestException({
            errorCode: 'VALIDATION_ERROR',
            messageKey: 'authz.modelGrantActionInvalid',
          });
        }
        if (!resourceId || !z.string().uuid().safeParse(resourceId).success) {
          throw new BadRequestException({
            errorCode: 'VALIDATION_ERROR',
            messageKey: 'authz.modelGrantConcreteIdRequired',
          });
        }
        await this.assertActiveModelTargetExists(resourceId, manager);
      }

      const subjectCode = await this.assertSubjectExists(
        input.subjectType,
        input.subjectId,
        manager,
      );

      const existing = await this.db.query<{ id: string }>(
        `SELECT id
         FROM abi_resource_grant
         WHERE revoked_at IS NULL
           AND subject_type = $1
           AND subject_id = $2
           AND resource_kind = $3
           AND resource_id IS NOT DISTINCT FROM $4
           AND action = $5
         LIMIT 1`,
        [input.subjectType, input.subjectId, input.resourceKind, resourceId, input.action],
        manager,
      );
      if (existing.length > 0) {
        throw new ConflictException({
          errorCode: 'CONFLICT',
          messageKey: 'authz.resourceGrantExists',
        });
      }

      let savedId: string;
      try {
        const repo = manager.getRepository(ResourceGrantEntity);
        const saved = await repo.save(
          repo.create({
            subjectType: input.subjectType,
            subjectId: input.subjectId,
            resourceKind: input.resourceKind,
            resourceId,
            action: input.action,
            createdBy: actor.userId,
            createdAt: now,
            revokedAt: null,
            revokedBy: null,
            revokeReason: null,
          }),
        );
        savedId = saved.id;
      } catch (error) {
        if (isPgUniqueViolation(error)) {
          throw new ConflictException({
            errorCode: 'CONFLICT',
            messageKey: 'authz.resourceGrantExists',
          });
        }
        throw error;
      }

      await this.audit.recordOperation(
        {
          actorUserId: actor.userId,
          actorUsername: actor.username,
          action: 'resource_grant.create',
          resourceKind: input.resourceKind,
          resourceId: resourceId ?? '*',
          outcome: 'allowed',
          httpMethod: meta.httpMethod,
          httpPath: meta.httpPath,
          ipAddress: meta.ipAddress,
          userAgent: meta.userAgent,
          detail: {
            grantId: savedId,
            subjectType: input.subjectType,
            subjectId: input.subjectId,
            subjectCode,
            resourceKind: input.resourceKind,
            resourceId,
            action: input.action,
          },
        },
        manager,
      );

      return this.loadGrantOrThrow(savedId, manager);
    });
  }

  async revokeGrant(
    grantId: string,
    input: RevokeResourceGrantRequest,
    actor: AuthContext,
    meta: MutationAuditMeta,
  ): Promise<ResourceGrantItem> {
    const now = this.clock.now();
    const revokeReason = input.reason && input.reason.length > 0 ? input.reason : null;

    const result = await this.db.runInTransaction(async (manager) => {
      const rows = await this.db.query<{
        id: string;
        subject_type: ResourceSubjectType;
        subject_id: string;
        resource_kind: ResourceKind;
        resource_id: string | null;
        action: ResourceGrantAction;
        revoked_at: Date | string | null;
      }>(
        `SELECT id, subject_type, subject_id, resource_kind, resource_id, action, revoked_at
         FROM abi_resource_grant
         WHERE id = $1
         FOR UPDATE`,
        [grantId],
        manager,
      );
      const grant = rows[0];
      if (!grant) {
        throw new NotFoundException({
          errorCode: 'NOT_FOUND',
          messageKey: 'authz.resourceGrantNotFound',
        });
      }
      if (grant.revoked_at !== null) {
        throw new ConflictException({
          errorCode: 'CONFLICT',
          messageKey: 'authz.resourceGrantAlreadyRevoked',
        });
      }

      if (grant.resource_kind === 'model') {
        await this.assertModelGrantPermissions(actor.userId, manager);
      }

      await this.db.query(
        `UPDATE abi_resource_grant
         SET revoked_at = $1, revoked_by = $2, revoke_reason = $3
         WHERE id = $4`,
        [now, actor.userId, revokeReason, grant.id],
        manager,
      );

      await this.audit.recordOperation(
        {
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
            subjectType: grant.subject_type,
            subjectId: grant.subject_id,
            resourceKind: grant.resource_kind,
            resourceId: grant.resource_id,
            action: grant.action,
            revokeReason,
          },
        },
        manager,
      );

      return this.loadGrantOrThrow(grant.id, manager);
    });
    if (result.resourceKind === 'model' && result.resourceId) {
      this.invalidation?.emit({
        type: 'model_grant_revoked',
        modelId: result.resourceId,
        roleId: result.subjectId,
      });
    }
    return result;
  }

  private async assertModelGrantPermissions(
    actorUserId: string,
    manager: EntityManager,
  ): Promise<void> {
    const check = await this.authz.checkPermissions(
      actorUserId,
      ['model.manage', 'role.manage'],
      manager,
    );
    if (!check.allowed) {
      throw new ForbiddenException({
        errorCode: 'FORBIDDEN',
        messageKey: 'error.FORBIDDEN',
      });
    }
  }

  private async assertActiveModelTargetExists(
    modelId: string,
    manager: EntityManager,
  ): Promise<void> {
    const rows = await this.db.query<{ id: string; status: string; provider_status: string }>(
      `SELECT m.id, m.status, p.status AS provider_status
       FROM abi_model m
       INNER JOIN abi_model_provider p ON p.id = m.provider_id
       WHERE m.id = $1
       FOR SHARE`,
      [modelId],
      manager,
    );
    const model = rows[0];
    if (!model) {
      throw new NotFoundException({
        errorCode: 'NOT_FOUND',
        messageKey: 'model.notFound',
      });
    }
    if (model.status === 'archived') {
      throw new ConflictException({
        errorCode: 'CONFLICT',
        messageKey: 'model.archived',
      });
    }
    if (model.provider_status === 'archived') {
      throw new ConflictException({
        errorCode: 'CONFLICT',
        messageKey: 'model.providerArchived',
      });
    }
  }

  private async assertSubjectExists(
    subjectType: ResourceSubjectType,
    subjectId: string,
    manager: EntityManager,
  ): Promise<string> {
    if (subjectType === 'role') {
      const rows = await this.db.query<{ code: string }>(
        `SELECT code FROM abi_role WHERE id = $1 FOR SHARE`,
        [subjectId],
        manager,
      );
      const role = rows[0];
      if (!role) {
        throw new NotFoundException({
          errorCode: 'NOT_FOUND',
          messageKey: 'authz.roleNotFound',
        });
      }
      return role.code;
    }

    const rows = await this.db.query<{ username: string }>(
      `SELECT username FROM abi_user WHERE id = $1 FOR SHARE`,
      [subjectId],
      manager,
    );
    const user = rows[0];
    if (!user) {
      throw new NotFoundException({
        errorCode: 'NOT_FOUND',
        messageKey: 'authz.userNotFound',
      });
    }
    return user.username;
  }

  private async loadGrantOrThrow(
    grantId: string,
    manager: EntityManager,
  ): Promise<ResourceGrantItem> {
    const rows = await this.db.query<ResourceGrantRow>(
      `${ENRICHED_GRANT_SELECT} WHERE rg.id = $1`,
      [grantId],
      manager,
    );
    const row = rows[0];
    if (!row) {
      throw new NotFoundException({
        errorCode: 'NOT_FOUND',
        messageKey: 'authz.resourceGrantNotFound',
      });
    }
    return mapGrantRow(row);
  }
}
