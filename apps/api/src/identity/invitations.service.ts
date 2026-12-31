import {
  deriveInvitationStatus,
  type AcceptInvitationRequest,
  type AuthUserRole,
  type CreateInvitationRequest,
  type CreateInvitationResponse,
  type InvitationListQuery,
  type InvitationListResponse,
  type InvitationPreviewResponse,
  type InvitationStatus,
  type InvitationSummary,
} from '@abi/shared';
import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { CLOCK, type Clock } from '../core/clock/clock.js';
import { UserInvitationEntity } from '../core/database/entities/user-invitation.entity.js';
import { UserEntity } from '../core/database/entities/user.entity.js';
import { PlatformDatabaseService } from '../core/database/platform-database.service.js';
import { AuditWriteService } from '../system/audit/audit-write.service.js';
import type { AuthContext } from './auth-context.js';
import { PasswordService } from './password.service.js';
import { RateLimitService } from './rate-limit.service.js';
import type { RoleMutationAuditMeta } from './roles.service.js';
import {
  SessionService,
  type CreatedSessionResult,
  type RequestClientMeta,
} from './session.service.js';
import { generateOpaqueToken, sha256Hex, unpackMutationRows } from './token.util.js';

interface InvitationRow {
  id: string;
  role_ids: string[];
  suggested_username: string | null;
  email: string | null;
  note: string | null;
  expires_at: Date | string;
  used_at: Date | string | null;
  used_by_user_id: string | null;
  used_by_username: string | null;
  revoked_at: Date | string | null;
  revoked_by: string | null;
  created_by: string | null;
  created_by_username: string | null;
  created_at: Date | string;
}

interface InvitationConsumeRow {
  id: string;
  role_ids: string[];
  suggested_username: string | null;
  email: string | null;
  note: string | null;
  expires_at: Date | string;
  used_at: Date | string | null;
  revoked_at: Date | string | null;
  created_by: string | null;
}

interface RoleRow {
  id: string;
  code: string;
  name: string;
  is_builtin: boolean;
}

function toIsoString(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function isPgUniqueViolation(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { code?: unknown; driverError?: { code?: unknown } };
  return candidate.code === '23505' || candidate.driverError?.code === '23505';
}

function statusConflictException(status: InvitationStatus): ConflictException {
  switch (status) {
    case 'used':
      return new ConflictException({
        errorCode: 'CONFLICT',
        messageKey: 'invitation.used',
      });
    case 'revoked':
      return new ConflictException({
        errorCode: 'CONFLICT',
        messageKey: 'invitation.revoked',
      });
    case 'expired':
    default:
      return new ConflictException({
        errorCode: 'CONFLICT',
        messageKey: 'invitation.expired',
      });
  }
}

@Injectable()
export class InvitationsService {
  constructor(
    @Inject(PlatformDatabaseService) private readonly db: PlatformDatabaseService,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(PasswordService) private readonly passwords: PasswordService,
    @Inject(SessionService) private readonly sessions: SessionService,
    @Inject(RateLimitService) private readonly rateLimits: RateLimitService,
    @Inject(AuditWriteService) private readonly audit: AuditWriteService,
  ) {}

  async listInvitations(query: InvitationListQuery): Promise<InvitationListResponse> {
    const now = this.clock.now();
    const params: unknown[] = [];
    let whereClause = '';

    if (query.status) {
      if (query.status === 'revoked') {
        whereClause = 'WHERE inv.revoked_at IS NOT NULL';
      } else if (query.status === 'used') {
        whereClause = 'WHERE inv.revoked_at IS NULL AND inv.used_at IS NOT NULL';
      } else if (query.status === 'expired') {
        params.push(now);
        whereClause = `WHERE inv.revoked_at IS NULL AND inv.used_at IS NULL AND inv.expires_at <= $${params.length}`;
      } else {
        params.push(now);
        whereClause = `WHERE inv.revoked_at IS NULL AND inv.used_at IS NULL AND inv.expires_at > $${params.length}`;
      }
    }

    const countRows = await this.db.query<{ total: number }>(
      `SELECT COUNT(*)::int AS total FROM abi_user_invitation inv ${whereClause}`,
      params,
    );
    const total = Number(countRows[0]?.total ?? 0);

    const offset = (query.page - 1) * query.pageSize;
    const itemParams = [...params, query.pageSize, offset];
    const rows = await this.db.query<InvitationRow>(
      `SELECT
         inv.id,
         inv.role_ids,
         inv.suggested_username,
         inv.email,
         inv.note,
         inv.expires_at,
         inv.used_at,
         inv.used_by_user_id,
         used_u.username AS used_by_username,
         inv.revoked_at,
         inv.revoked_by,
         inv.created_by,
         creator_u.username AS created_by_username,
         inv.created_at
       FROM abi_user_invitation inv
       LEFT JOIN abi_user used_u ON used_u.id = inv.used_by_user_id
       LEFT JOIN abi_user creator_u ON creator_u.id = inv.created_by
       ${whereClause}
       ORDER BY inv.created_at DESC
       LIMIT $${itemParams.length - 1} OFFSET $${itemParams.length}`,
      itemParams,
    );

    const items = await this.hydrateInvitationSummaries(rows, now);
    return {
      items,
      total,
      page: query.page,
      pageSize: query.pageSize,
    };
  }

  async createInvitation(
    input: CreateInvitationRequest,
    actor: AuthContext,
    meta: RoleMutationAuditMeta,
  ): Promise<CreateInvitationResponse> {
    const uniqueRoleIds = [...new Set(input.roleIds)];
    const now = this.clock.now();
    const expiresAt = new Date(now.getTime() + input.expiresInHours * 3_600_000);
    const rawToken = generateOpaqueToken(32);
    const tokenHash = sha256Hex(rawToken);

    const invitation = await this.db.runInTransaction(async (manager) => {
      const roles = await this.db.query<RoleRow>(
        `SELECT id, code, name, is_builtin FROM abi_role WHERE id = ANY($1::uuid[])`,
        [uniqueRoleIds],
        manager,
      );
      if (roles.length !== uniqueRoleIds.length) {
        throw new BadRequestException({
          errorCode: 'VALIDATION_ERROR',
          messageKey: 'users.invalidRoles',
        });
      }

      const repo = manager.getRepository(UserInvitationEntity);
      const saved = await repo.save(
        repo.create({
          tokenHash,
          roleIds: uniqueRoleIds,
          suggestedUsername: input.suggestedUsername ?? null,
          email: input.email ?? null,
          note: input.note ?? null,
          expiresAt,
          usedAt: null,
          usedByUserId: null,
          revokedAt: null,
          revokedBy: null,
          createdBy: actor.userId,
          createdAt: now,
        }),
      );

      await this.audit.recordOperation(
        {
          occurredAt: now,
          actorUserId: actor.userId,
          actorUsername: actor.username,
          action: 'invitation.create',
          resourceKind: 'invitation',
          resourceId: saved.id,
          outcome: 'allowed',
          httpMethod: meta.httpMethod,
          httpPath: meta.httpPath,
          ipAddress: meta.ipAddress,
          userAgent: meta.userAgent,
          detail: {
            roleCodes: roles.map((r) => r.code),
            expiresInHours: input.expiresInHours,
            expiresAt: expiresAt.toISOString(),
            suggestedUsername: saved.suggestedUsername,
            email: saved.email,
            note: saved.note,
          },
        },
        manager,
      );

      return this.loadInvitationSummaryOrThrow(saved.id, now, manager);
    });

    return {
      invitation,
      inviteToken: rawToken,
      inviteUrl: `/invite/${rawToken}`,
    };
  }

  async revokeInvitation(
    invitationId: string,
    actor: AuthContext,
    meta: RoleMutationAuditMeta,
  ): Promise<InvitationSummary> {
    const now = this.clock.now();

    return this.db.runInTransaction(async (manager) => {
      const updatedRaw = await this.db.query(
        `UPDATE abi_user_invitation
         SET revoked_at = $1, revoked_by = $2
         WHERE id = $3 AND used_at IS NULL AND revoked_at IS NULL AND expires_at > $1
         RETURNING id`,
        [now, actor.userId, invitationId],
        manager,
      );
      const updated = unpackMutationRows<{ id: string }>(updatedRaw);

      if (updated.length === 0) {
        const currentRows = await this.db.query<{
          id: string;
          used_at: Date | string | null;
          revoked_at: Date | string | null;
          expires_at: Date | string;
        }>(
          `SELECT id, used_at, revoked_at, expires_at FROM abi_user_invitation WHERE id = $1`,
          [invitationId],
          manager,
        );
        const current = currentRows[0];
        if (!current) {
          throw new NotFoundException({
            errorCode: 'NOT_FOUND',
            messageKey: 'invitation.notFound',
          });
        }
        const status = deriveInvitationStatus(
          {
            usedAt: current.used_at,
            revokedAt: current.revoked_at,
            expiresAt: current.expires_at,
          },
          now,
        );
        throw statusConflictException(status);
      }

      await this.audit.recordOperation(
        {
          occurredAt: now,
          actorUserId: actor.userId,
          actorUsername: actor.username,
          action: 'invitation.revoke',
          resourceKind: 'invitation',
          resourceId: invitationId,
          outcome: 'allowed',
          httpMethod: meta.httpMethod,
          httpPath: meta.httpPath,
          ipAddress: meta.ipAddress,
          userAgent: meta.userAgent,
          detail: {
            revokedAt: now.toISOString(),
          },
        },
        manager,
      );

      return this.loadInvitationSummaryOrThrow(invitationId, now, manager);
    });
  }

  async previewInvitation(
    rawToken: string,
    meta: RequestClientMeta,
    rateLimitBucketKey?: string,
  ): Promise<InvitationPreviewResponse> {
    const tokenHash = sha256Hex(rawToken);
    const now = this.clock.now();

    const rows = await this.db.query<InvitationConsumeRow>(
      `SELECT id, role_ids, suggested_username, email, note, expires_at, used_at, revoked_at, created_by
       FROM abi_user_invitation
       WHERE token_hash = $1`,
      [tokenHash],
    );
    const row = rows[0];
    if (!row) {
      if (rateLimitBucketKey) {
        this.rateLimits.recordFailure(rateLimitBucketKey);
      }
      await this.audit.recordAccessBestEffort({
        eventType: 'auth.invitation.preview',
        outcome: 'denied',
        reasonCode: 'INVITATION_NOT_FOUND',
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
      });
      throw new NotFoundException({
        errorCode: 'NOT_FOUND',
        messageKey: 'invitation.notFound',
      });
    }

    const status = deriveInvitationStatus(
      {
        usedAt: row.used_at,
        revokedAt: row.revoked_at,
        expiresAt: row.expires_at,
      },
      now,
    );

    if (status !== 'pending') {
      return {
        valid: false,
        status,
        suggestedUsername: null,
        email: null,
        note: null,
        roles: [],
        expiresAt: toIsoString(row.expires_at),
      };
    }

    const roles = await this.loadRolesByIds(row.role_ids);
    return {
      valid: roles.length > 0,
      status: 'pending',
      suggestedUsername: row.suggested_username,
      email: row.email,
      note: row.note,
      roles,
      expiresAt: toIsoString(row.expires_at),
    };
  }

  async acceptInvitation(
    rawToken: string,
    input: AcceptInvitationRequest,
    meta: RoleMutationAuditMeta,
    rateLimitBucketKey?: string,
  ): Promise<CreatedSessionResult> {
    const tokenHash = sha256Hex(rawToken);
    const now = this.clock.now();

    // Read-only pre-check to fail fast on bogus/used/revoked/expired tokens before scrypt work
    const preRows = await this.db.query<InvitationConsumeRow>(
      `SELECT id, role_ids, suggested_username, email, note, expires_at, used_at, revoked_at, created_by
       FROM abi_user_invitation
       WHERE token_hash = $1`,
      [tokenHash],
    );
    const preRow = preRows[0];
    if (!preRow) {
      if (rateLimitBucketKey) {
        this.rateLimits.recordFailure(rateLimitBucketKey);
      }
      await this.audit.recordAccessBestEffort({
        eventType: 'auth.invitation.accept',
        usernameAttempted: input.username,
        outcome: 'denied',
        reasonCode: 'INVITATION_NOT_FOUND',
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
      });
      throw new NotFoundException({
        errorCode: 'NOT_FOUND',
        messageKey: 'invitation.notFound',
      });
    }

    const preStatus = deriveInvitationStatus(
      {
        usedAt: preRow.used_at,
        revokedAt: preRow.revoked_at,
        expiresAt: preRow.expires_at,
      },
      now,
    );
    if (preStatus !== 'pending') {
      if (rateLimitBucketKey) {
        this.rateLimits.recordFailure(rateLimitBucketKey);
      }
      await this.audit.recordAccessBestEffort({
        eventType: 'auth.invitation.accept',
        usernameAttempted: input.username,
        outcome: 'denied',
        reasonCode: `INVITATION_${preStatus.toUpperCase()}`,
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
      });
      throw statusConflictException(preStatus);
    }

    await this.passwords.assertPasswordPolicy(input.password, {
      username: input.username,
      field: 'password',
    });

    const passwordHash = await this.passwords.hashPassword(input.password);

    let sessionResult: CreatedSessionResult;
    try {
      sessionResult = await this.db.runInTransaction(async (manager) => {
        // Atomic conditional consume prevents concurrent double-use races.
        const consumeRaw = await this.db.query(
          `UPDATE abi_user_invitation
           SET used_at = $1
           WHERE token_hash = $2 AND used_at IS NULL AND revoked_at IS NULL AND expires_at > $1
           RETURNING id, role_ids, suggested_username, email, note, expires_at, used_at, revoked_at, created_by`,
          [now, tokenHash],
          manager,
        );
        const consumed = unpackMutationRows<InvitationConsumeRow>(consumeRaw)[0];
        if (!consumed) {
          const checkRows = await this.db.query<InvitationConsumeRow>(
            `SELECT id, role_ids, suggested_username, email, note, expires_at, used_at, revoked_at, created_by
             FROM abi_user_invitation
             WHERE token_hash = $1`,
            [tokenHash],
            manager,
          );
          const current = checkRows[0];
          if (!current) {
            throw new NotFoundException({
              errorCode: 'NOT_FOUND',
              messageKey: 'invitation.notFound',
            });
          }
          const currentStatus = deriveInvitationStatus(
            {
              usedAt: current.used_at,
              revokedAt: current.revoked_at,
              expiresAt: current.expires_at,
            },
            now,
          );
          throw statusConflictException(currentStatus);
        }

        const existingUser = await this.db.query<{ id: string }>(
          `SELECT id FROM abi_user WHERE LOWER(username) = LOWER($1)`,
          [input.username],
          manager,
        );
        if (existingUser.length > 0) {
          throw new ConflictException({
            errorCode: 'CONFLICT',
            messageKey: 'users.usernameExists',
          });
        }

        const roles = await this.loadRolesByIds(consumed.role_ids, manager);
        if (roles.length === 0) {
          throw new ConflictException({
            errorCode: 'CONFLICT',
            messageKey: 'invitation.noValidRoles',
          });
        }

        const userRepo = manager.getRepository(UserEntity);
        const user = await userRepo.save(
          userRepo.create({
            username: input.username,
            displayName: input.displayName,
            email: consumed.email,
            passwordHash,
            status: 'active',
            locale: null,
            createdBy: consumed.created_by,
            createdAt: now,
            updatedAt: now,
          }),
        );

        for (const role of roles) {
          await this.db.query(
            `INSERT INTO abi_role_member (role_id, user_id, created_at)
             VALUES ($1, $2, $3)
             ON CONFLICT (role_id, user_id) DO NOTHING`,
            [role.id, user.id, now],
            manager,
          );
        }

        await this.db.query(
          `UPDATE abi_user_invitation SET used_by_user_id = $1 WHERE id = $2`,
          [user.id, consumed.id],
          manager,
        );

        const session = await this.sessions.createSession(user, meta, manager);

        await this.audit.recordOperation(
          {
            occurredAt: now,
            actorUserId: user.id,
            actorUsername: user.username,
            action: 'invitation.accept',
            resourceKind: 'invitation',
            resourceId: consumed.id,
            outcome: 'allowed',
            httpMethod: meta.httpMethod,
            httpPath: '/api/v1/auth/invitations/:token/accept',
            ipAddress: meta.ipAddress,
            userAgent: meta.userAgent,
            detail: {
              userId: user.id,
              username: user.username,
              roleCodes: roles.map((r) => r.code),
            },
          },
          manager,
        );

        await this.audit.recordAccess(
          {
            occurredAt: now,
            eventType: 'auth.invitation.accept',
            userId: user.id,
            usernameAttempted: user.username,
            sessionId: session.sessionId,
            outcome: 'allowed',
            ipAddress: meta.ipAddress,
            userAgent: meta.userAgent,
          },
          manager,
        );

        return session;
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

    if (rateLimitBucketKey) {
      this.rateLimits.reset(rateLimitBucketKey);
    }

    return sessionResult;
  }

  private async loadRolesByIds(
    roleIds: readonly string[],
    manager?: EntityManager,
  ): Promise<AuthUserRole[]> {
    const unique = [...new Set(roleIds)];
    if (unique.length === 0) {
      return [];
    }
    const rows = await this.db.query<RoleRow>(
      `SELECT id, code, name, is_builtin
       FROM abi_role
       WHERE id = ANY($1::uuid[])
       ORDER BY is_builtin DESC, code ASC`,
      [unique],
      manager,
    );
    return rows.map((row) => ({
      id: row.id,
      code: row.code,
      name: row.name,
      isBuiltin: row.is_builtin,
    }));
  }

  private async loadInvitationSummaryOrThrow(
    invitationId: string,
    now: Date,
    manager: EntityManager,
  ): Promise<InvitationSummary> {
    const rows = await this.db.query<InvitationRow>(
      `SELECT
         inv.id,
         inv.role_ids,
         inv.suggested_username,
         inv.email,
         inv.note,
         inv.expires_at,
         inv.used_at,
         inv.used_by_user_id,
         used_u.username AS used_by_username,
         inv.revoked_at,
         inv.revoked_by,
         inv.created_by,
         creator_u.username AS created_by_username,
         inv.created_at
       FROM abi_user_invitation inv
       LEFT JOIN abi_user used_u ON used_u.id = inv.used_by_user_id
       LEFT JOIN abi_user creator_u ON creator_u.id = inv.created_by
       WHERE inv.id = $1`,
      [invitationId],
      manager,
    );
    const items = await this.hydrateInvitationSummaries(rows, now, manager);
    const found = items[0];
    if (!found) {
      throw new NotFoundException({
        errorCode: 'NOT_FOUND',
        messageKey: 'invitation.notFound',
      });
    }
    return found;
  }

  private async hydrateInvitationSummaries(
    rows: readonly InvitationRow[],
    now: Date,
    manager?: EntityManager,
  ): Promise<InvitationSummary[]> {
    if (rows.length === 0) {
      return [];
    }

    const allRoleIds = [...new Set(rows.flatMap((row) => row.role_ids))];
    const roleMap = new Map<string, AuthUserRole>();
    if (allRoleIds.length > 0) {
      const roles = await this.loadRolesByIds(allRoleIds, manager);
      for (const role of roles) {
        roleMap.set(role.id, role);
      }
    }

    return rows.map((row) => {
      const roles: AuthUserRole[] = [];
      for (const id of row.role_ids) {
        const ref = roleMap.get(id);
        if (ref) roles.push(ref);
      }
      roles.sort((a, b) => {
        if (a.isBuiltin !== b.isBuiltin) return a.isBuiltin ? -1 : 1;
        return a.code.localeCompare(b.code);
      });

      return {
        id: row.id,
        status: deriveInvitationStatus(
          {
            usedAt: row.used_at,
            revokedAt: row.revoked_at,
            expiresAt: row.expires_at,
          },
          now,
        ),
        roles,
        suggestedUsername: row.suggested_username,
        email: row.email,
        note: row.note,
        expiresAt: toIsoString(row.expires_at),
        usedAt: row.used_at ? toIsoString(row.used_at) : null,
        usedByUserId: row.used_by_user_id,
        usedByUsername: row.used_by_username,
        revokedAt: row.revoked_at ? toIsoString(row.revoked_at) : null,
        revokedBy: row.revoked_by,
        createdBy: row.created_by,
        createdByUsername: row.created_by_username,
        createdAt: toIsoString(row.created_at),
      };
    });
  }
}
