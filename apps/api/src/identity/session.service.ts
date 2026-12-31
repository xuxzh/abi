import { randomUUID } from 'node:crypto';
import {
  DEFAULT_SYSTEM_SETTINGS,
  FunctionPermissionSchema,
  type AuthUser,
  type AuthUserRole,
  type FunctionPermission,
  type Locale,
  type UserSessionSummary,
  type UserStatus,
} from '@abi/shared';
import { Inject, Injectable, Optional, UnauthorizedException } from '@nestjs/common';
import type { Request, Response } from 'express';
import { SignJWT, jwtVerify } from 'jose';
import type { EntityManager } from 'typeorm';
import { CLOCK, type Clock } from '../core/clock/clock.js';
import { APP_CONFIG, type AppConfig } from '../core/config/app-config.js';
import { SystemSettingEntity } from '../core/database/entities/system-setting.entity.js';
import { UserSessionEntity } from '../core/database/entities/user-session.entity.js';
import { UserEntity } from '../core/database/entities/user.entity.js';
import { unpackMutationRows } from '../core/database/pg-helpers.js';
import { PlatformDatabaseService } from '../core/database/platform-database.service.js';
import { SecurityInvalidationService } from '../core/runtime/security-invalidation.service.js';
import { AuditWriteService } from '../system/audit/audit-write.service.js';
import type { AuthContext } from './auth-context.js';
import {
  REFRESH_COOKIE_NAME,
  REFRESH_COOKIE_PATH,
  generateOpaqueToken,
  isSecureRequest,
  sha256Hex,
} from './token.util.js';

export interface RequestClientMeta {
  readonly ipAddress: string | null;
  readonly userAgent: string | null;
}

export interface CreatedSessionResult {
  readonly accessToken: string;
  readonly expiresIn: number;
  readonly sessionId: string;
  readonly tokenFamilyId: string;
  readonly refreshToken: string;
  readonly refreshExpiresAt: Date;
  readonly user: AuthUser;
}

export interface VerifiedAccessTokenPayload {
  readonly sub: string;
  readonly sid: string;
}

interface SessionLockRow {
  id: string;
  user_id: string;
  token_family_id: string;
  refresh_token_hash: string;
  previous_refresh_token_hash: string | null;
  expires_at: Date | string;
  revoked_at: Date | string | null;
  revoke_reason: string | null;
}

interface SessionRefreshHistoryRow {
  session_id: string;
  user_id: string;
  token_family_id: string;
}

interface RoleRow {
  id: string;
  code: string;
  name: string;
  is_builtin: boolean;
}

interface PermissionRow {
  permission_code: string;
}

@Injectable()
export class SessionService {
  private readonly jwtSecretKey: Uint8Array;

  constructor(
    @Inject(PlatformDatabaseService) private readonly db: PlatformDatabaseService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(AuditWriteService) private readonly audit: AuditWriteService,
    @Optional()
    @Inject(SecurityInvalidationService)
    private readonly invalidation?: SecurityInvalidationService,
  ) {
    this.jwtSecretKey = new TextEncoder().encode(config.jwtSecret);
  }

  async getSessionTtlHours(manager?: EntityManager): Promise<number> {
    const repo = manager
      ? manager.getRepository(SystemSettingEntity)
      : this.db.getRepository(SystemSettingEntity);
    const row = await repo.findOne({ where: { key: 'security.sessionTtlHours' } });
    if (
      row &&
      typeof row.value === 'number' &&
      Number.isInteger(row.value) &&
      row.value >= 1 &&
      row.value <= 720
    ) {
      return row.value;
    }
    return DEFAULT_SYSTEM_SETTINGS['security.sessionTtlHours'];
  }

  async loadUserRolesAndPermissions(
    userId: string,
    manager?: EntityManager,
  ): Promise<{ readonly roles: AuthUserRole[]; readonly permissions: FunctionPermission[] }> {
    const roleRows = await this.db.query<RoleRow>(
      `SELECT r.id, r.code, r.name, r.is_builtin
       FROM abi_role r
       INNER JOIN abi_role_member rm ON rm.role_id = r.id
       WHERE rm.user_id = $1
       ORDER BY r.is_builtin DESC, r.code ASC`,
      [userId],
      manager,
    );

    const permRows = await this.db.query<PermissionRow>(
      `SELECT DISTINCT rp.permission_code
       FROM abi_role_permission rp
       INNER JOIN abi_role_member rm ON rm.role_id = rp.role_id
       WHERE rm.user_id = $1
       ORDER BY rp.permission_code ASC`,
      [userId],
      manager,
    );

    const roles: AuthUserRole[] = roleRows.map((row) => ({
      id: row.id,
      code: row.code,
      name: row.name,
      isBuiltin: row.is_builtin,
    }));

    const permissions: FunctionPermission[] = [];
    for (const row of permRows) {
      const parsed = FunctionPermissionSchema.safeParse(row.permission_code);
      if (parsed.success) {
        permissions.push(parsed.data);
      }
    }

    return { roles, permissions };
  }

  async loadAuthUser(user: UserEntity, manager?: EntityManager): Promise<AuthUser> {
    const { roles, permissions } = await this.loadUserRolesAndPermissions(user.id, manager);
    return {
      id: user.id,
      username: user.username,
      displayName: user.displayName,
      email: user.email,
      status: user.status,
      locale: user.locale,
      roles,
      permissions,
    };
  }

  async signAccessToken(userId: string, sessionId: string): Promise<string> {
    const nowSec = Math.floor(this.clock.now().getTime() / 1000);
    const expSec = nowSec + this.config.accessTokenTtlSeconds;

    return new SignJWT({ sid: sessionId })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setSubject(userId)
      .setIssuedAt(nowSec)
      .setExpirationTime(expSec)
      .sign(this.jwtSecretKey);
  }

  async verifyAccessToken(token: string): Promise<VerifiedAccessTokenPayload | null> {
    try {
      const { payload } = await jwtVerify(token, this.jwtSecretKey, {
        algorithms: ['HS256'],
        currentDate: this.clock.now(),
      });
      if (typeof payload.sub !== 'string' || typeof payload.sid !== 'string') {
        return null;
      }
      return { sub: payload.sub, sid: payload.sid };
    } catch {
      return null;
    }
  }

  async createSession(
    user: UserEntity,
    meta: RequestClientMeta,
    manager?: EntityManager,
    options?: { readonly tokenFamilyId?: string; readonly previousRefreshTokenHash?: string | null },
  ): Promise<CreatedSessionResult> {
    const now = this.clock.now();
    const ttlHours = await this.getSessionTtlHours(manager);
    const refreshExpiresAt = new Date(now.getTime() + ttlHours * 3_600_000);
    const tokenFamilyId = options?.tokenFamilyId ?? randomUUID();
    const refreshToken = generateOpaqueToken(32);
    const refreshTokenHash = sha256Hex(refreshToken);

    const sessionRepo = manager
      ? manager.getRepository(UserSessionEntity)
      : this.db.getRepository(UserSessionEntity);

    const session = await sessionRepo.save(
      sessionRepo.create({
        userId: user.id,
        tokenFamilyId,
        refreshTokenHash,
        previousRefreshTokenHash: options?.previousRefreshTokenHash ?? null,
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
        lastUsedAt: now,
        expiresAt: refreshExpiresAt,
        revokedAt: null,
        revokeReason: null,
      }),
    );

    const authUser = await this.loadAuthUser(user, manager);
    const accessToken = await this.signAccessToken(user.id, session.id);

    return {
      accessToken,
      expiresIn: this.config.accessTokenTtlSeconds,
      sessionId: session.id,
      tokenFamilyId: session.tokenFamilyId,
      refreshToken,
      refreshExpiresAt,
      user: authUser,
    };
  }

  async validateSession(userId: string, sessionId: string): Promise<AuthContext | null> {
    const now = this.clock.now();
    const rows = await this.db.query<{
      session_id: string;
      token_family_id: string;
      expires_at: Date | string;
      revoked_at: Date | string | null;
      user_id: string;
      username: string;
      display_name: string;
      email: string | null;
      status: UserStatus;
      locale: Locale | null;
    }>(
      `SELECT
         s.id AS session_id,
         s.token_family_id,
         s.expires_at,
         s.revoked_at,
         u.id AS user_id,
         u.username,
         u.display_name,
         u.email,
         u.status,
         u.locale
       FROM abi_user_session s
       INNER JOIN abi_user u ON u.id = s.user_id
       WHERE s.id = $1 AND s.user_id = $2`,
      [sessionId, userId],
    );

    const row = rows[0];
    if (!row) {
      return null;
    }
    if (row.revoked_at !== null) {
      return null;
    }
    if (new Date(row.expires_at).getTime() <= now.getTime()) {
      return null;
    }
    if (row.status !== 'active') {
      return null;
    }

    const { roles, permissions } = await this.loadUserRolesAndPermissions(row.user_id);

    return {
      userId: row.user_id,
      sessionId: row.session_id,
      tokenFamilyId: row.token_family_id,
      username: row.username,
      displayName: row.display_name,
      email: row.email,
      status: row.status,
      locale: row.locale,
      roles,
      permissions,
    };
  }

  async refreshSession(
    rawRefreshToken: string,
    meta: RequestClientMeta,
  ): Promise<CreatedSessionResult> {
    const now = this.clock.now();
    const tokenHash = sha256Hex(rawRefreshToken);

    type RefreshTxOutcome =
      | { readonly ok: true; readonly session: CreatedSessionResult }
      | {
          readonly ok: false;
          readonly messageKey: string;
          readonly tokenReuse?: { readonly userId: string; readonly sessionId: string };
        };

    const outcome = await this.db.runInTransaction<RefreshTxOutcome>(async (manager) => {
      const rows = await this.db.query<SessionLockRow>(
        `SELECT id, user_id, token_family_id, refresh_token_hash, previous_refresh_token_hash,
                expires_at, revoked_at, revoke_reason
         FROM abi_user_session
         WHERE refresh_token_hash = $1
         FOR UPDATE`,
        [tokenHash],
        manager,
      );

      const row = rows[0];
      if (!row) {
        const historyRows = await this.db.query<SessionRefreshHistoryRow>(
          `SELECT session_id, user_id, token_family_id
           FROM abi_user_session_refresh_history
           WHERE refresh_token_hash = $1`,
          [tokenHash],
          manager,
        );

        const historyRow = historyRows[0];
        if (historyRow) {
          await this.db.query(
            `UPDATE abi_user_session
             SET revoked_at = $1, revoke_reason = 'token_reuse'
             WHERE token_family_id = $2 AND revoked_at IS NULL`,
            [now, historyRow.token_family_id],
            manager,
          );
          await this.audit.recordAccess(
            {
              eventType: 'auth.refresh',
              userId: historyRow.user_id,
              sessionId: historyRow.session_id,
              outcome: 'denied',
              reasonCode: 'REFRESH_TOKEN_REUSED',
              ipAddress: meta.ipAddress,
              userAgent: meta.userAgent,
            },
            manager,
          );
          return {
            ok: false,
            messageKey: 'auth.refreshTokenReused',
            tokenReuse: { userId: historyRow.user_id, sessionId: historyRow.session_id },
          };
        }

        await this.audit.recordAccess(
          {
            eventType: 'auth.refresh',
            outcome: 'denied',
            reasonCode: 'INVALID_REFRESH_TOKEN',
            ipAddress: meta.ipAddress,
            userAgent: meta.userAgent,
          },
          manager,
        );
        return { ok: false, messageKey: 'auth.invalidRefreshToken' };
      }

      if (row.revoked_at !== null) {
        if (row.revoke_reason === 'rotated') {
          await this.db.query(
            `UPDATE abi_user_session
             SET revoked_at = $1, revoke_reason = 'token_reuse'
             WHERE token_family_id = $2 AND revoked_at IS NULL`,
            [now, row.token_family_id],
            manager,
          );
          await this.audit.recordAccess(
            {
              eventType: 'auth.refresh',
              userId: row.user_id,
              sessionId: row.id,
              outcome: 'denied',
              reasonCode: 'REFRESH_TOKEN_REUSED',
              ipAddress: meta.ipAddress,
              userAgent: meta.userAgent,
            },
            manager,
          );
          return {
            ok: false,
            messageKey: 'auth.refreshTokenReused',
            tokenReuse: { userId: row.user_id, sessionId: row.id },
          };
        }

        await this.audit.recordAccess(
          {
            eventType: 'auth.refresh',
            userId: row.user_id,
            sessionId: row.id,
            outcome: 'denied',
            reasonCode: 'SESSION_REVOKED',
            ipAddress: meta.ipAddress,
            userAgent: meta.userAgent,
          },
          manager,
        );
        return { ok: false, messageKey: 'auth.sessionRevoked' };
      }

      if (new Date(row.expires_at).getTime() <= now.getTime()) {
        await this.db.query(
          `UPDATE abi_user_session
           SET revoked_at = $1, revoke_reason = 'expired'
           WHERE id = $2 AND revoked_at IS NULL`,
          [now, row.id],
          manager,
        );
        await this.audit.recordAccess(
          {
            eventType: 'auth.refresh',
            userId: row.user_id,
            sessionId: row.id,
            outcome: 'denied',
            reasonCode: 'SESSION_EXPIRED',
            ipAddress: meta.ipAddress,
            userAgent: meta.userAgent,
          },
          manager,
        );
        return { ok: false, messageKey: 'auth.invalidRefreshToken' };
      }

      const user = await manager.getRepository(UserEntity).findOne({
        where: { id: row.user_id },
      });

      if (!user || user.status !== 'active') {
        await this.db.query(
          `UPDATE abi_user_session
           SET revoked_at = $1, revoke_reason = 'user_disabled'
           WHERE token_family_id = $2 AND revoked_at IS NULL`,
          [now, row.token_family_id],
          manager,
        );
        await this.audit.recordAccess(
          {
            eventType: 'auth.refresh',
            userId: row.user_id,
            usernameAttempted: user?.username ?? null,
            sessionId: row.id,
            outcome: 'denied',
            reasonCode: 'ACCOUNT_DISABLED',
            ipAddress: meta.ipAddress,
            userAgent: meta.userAgent,
          },
          manager,
        );
        return { ok: false, messageKey: 'auth.accountDisabled' };
      }

      // Q42: Keep sid (row.id) and token_family_id stable on normal refresh,
      // record rotated-out hash in history for replay detection, and rotate refresh token in place.
      const ttlHours = await this.getSessionTtlHours(manager);
      const refreshExpiresAt = new Date(now.getTime() + ttlHours * 3_600_000);
      const nextRefreshToken = generateOpaqueToken(32);
      const nextRefreshTokenHash = sha256Hex(nextRefreshToken);

      await this.db.query(
        `INSERT INTO abi_user_session_refresh_history (
           refresh_token_hash,
           session_id,
           user_id,
           token_family_id,
           rotated_at
         )
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (refresh_token_hash) DO NOTHING`,
        [row.refresh_token_hash, row.id, row.user_id, row.token_family_id, now],
        manager,
      );

      await this.db.query(
        `UPDATE abi_user_session
         SET refresh_token_hash = $1,
             previous_refresh_token_hash = $2,
             ip_address = $3,
             user_agent = $4,
             last_used_at = $5,
             expires_at = $6
         WHERE id = $7`,
        [
          nextRefreshTokenHash,
          row.refresh_token_hash,
          meta.ipAddress,
          meta.userAgent,
          now,
          refreshExpiresAt,
          row.id,
        ],
        manager,
      );

      const authUser = await this.loadAuthUser(user, manager);
      const accessToken = await this.signAccessToken(user.id, row.id);
      const nextSession: CreatedSessionResult = {
        accessToken,
        expiresIn: this.config.accessTokenTtlSeconds,
        sessionId: row.id,
        tokenFamilyId: row.token_family_id,
        refreshToken: nextRefreshToken,
        refreshExpiresAt,
        user: authUser,
      };

      await this.audit.recordAccess(
        {
          eventType: 'auth.refresh',
          userId: user.id,
          usernameAttempted: user.username,
          sessionId: nextSession.sessionId,
          outcome: 'allowed',
          ipAddress: meta.ipAddress,
          userAgent: meta.userAgent,
        },
        manager,
      );

      return { ok: true, session: nextSession };
    });

    if (!outcome.ok) {
      if (outcome.tokenReuse) {
        this.invalidation?.emit({
          type: 'session_revoked',
          userId: outcome.tokenReuse.userId,
          sessionId: outcome.tokenReuse.sessionId,
        });
      }
      throw new UnauthorizedException({
        errorCode: 'UNAUTHORIZED',
        messageKey: outcome.messageKey,
      });
    }

    return outcome.session;
  }

  async rotateSessionInTransaction(
    sessionId: string,
    user: UserEntity,
    meta: RequestClientMeta,
    manager: EntityManager,
  ): Promise<CreatedSessionResult> {
    const now = this.clock.now();
    const rows = await this.db.query<SessionLockRow>(
      `SELECT id, user_id, token_family_id, refresh_token_hash, previous_refresh_token_hash,
              expires_at, revoked_at, revoke_reason
       FROM abi_user_session
       WHERE id = $1 AND user_id = $2
       FOR UPDATE`,
      [sessionId, user.id],
      manager,
    );

    const row = rows[0];
    if (!row || row.revoked_at !== null || new Date(row.expires_at).getTime() <= now.getTime()) {
      throw new UnauthorizedException({
        errorCode: 'UNAUTHORIZED',
        messageKey: 'auth.sessionRevoked',
      });
    }

    await this.db.query(
      `INSERT INTO abi_user_session_refresh_history (
         refresh_token_hash,
         session_id,
         user_id,
         token_family_id,
         rotated_at
       )
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (refresh_token_hash) DO NOTHING`,
      [row.refresh_token_hash, row.id, row.user_id, row.token_family_id, now],
      manager,
    );

    await this.db.query(
      `UPDATE abi_user_session
       SET revoked_at = $1, revoke_reason = 'rotated', last_used_at = $1
       WHERE id = $2`,
      [now, row.id],
      manager,
    );

    return this.createSession(user, meta, manager, {
      tokenFamilyId: row.token_family_id,
      previousRefreshTokenHash: row.refresh_token_hash,
    });
  }

  async listActiveSessions(
    userId: string,
    currentSessionId: string,
  ): Promise<UserSessionSummary[]> {
    const now = this.clock.now();
    const rows = await this.db.query<{
      id: string;
      ip_address: string | null;
      user_agent: string | null;
      created_at: Date | string;
      last_used_at: Date | string;
      expires_at: Date | string;
    }>(
      `SELECT id, ip_address, user_agent, created_at, last_used_at, expires_at
       FROM abi_user_session
       WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > $2
       ORDER BY CASE WHEN id = $3 THEN 0 ELSE 1 END, last_used_at DESC, created_at DESC`,
      [userId, now, currentSessionId],
    );

    return rows.map((row) => ({
      id: row.id,
      isCurrent: row.id === currentSessionId,
      ipAddress: row.ip_address,
      userAgent: row.user_agent,
      createdAt: new Date(row.created_at).toISOString(),
      lastUsedAt: new Date(row.last_used_at).toISOString(),
      expiresAt: new Date(row.expires_at).toISOString(),
    }));
  }

  async revokeSession(
    sessionId: string,
    reason: string,
    manager?: EntityManager,
  ): Promise<boolean> {
    const now = this.clock.now();
    const raw = await this.db.query(
      `UPDATE abi_user_session
       SET revoked_at = $1, revoke_reason = $2
       WHERE id = $3 AND revoked_at IS NULL
       RETURNING id`,
      [now, reason.slice(0, 64), sessionId],
      manager,
    );
    const revoked = unpackMutationRows<{ id: string }>(raw).length > 0;
    if (revoked) {
      this.invalidation?.emit({ type: 'session_revoked', sessionId });
    }
    return revoked;
  }

  async revokeSessionByRefreshToken(
    rawRefreshToken: string,
    reason: string,
    manager?: EntityManager,
  ): Promise<{ readonly sessionId: string; readonly userId: string } | null> {
    const now = this.clock.now();
    const tokenHash = sha256Hex(rawRefreshToken);
    const raw = await this.db.query(
      `UPDATE abi_user_session
       SET revoked_at = $1, revoke_reason = $2
       WHERE refresh_token_hash = $3 AND revoked_at IS NULL
       RETURNING id, user_id`,
      [now, reason.slice(0, 64), tokenHash],
      manager,
    );
    const row = unpackMutationRows<{ id: string; user_id: string }>(raw)[0];
    if (row) {
      this.invalidation?.emit({
        type: 'session_revoked',
        sessionId: row.id,
        userId: row.user_id,
      });
      return { sessionId: row.id, userId: row.user_id };
    }
    return null;
  }

  async revokeAllUserSessions(
    userId: string,
    reason: string,
    options?: { readonly exceptSessionId?: string; readonly exceptFamilyId?: string },
    manager?: EntityManager,
  ): Promise<number> {
    const now = this.clock.now();
    const params: unknown[] = [now, reason.slice(0, 64), userId];
    let sql = `UPDATE abi_user_session
               SET revoked_at = $1, revoke_reason = $2
               WHERE user_id = $3 AND revoked_at IS NULL`;

    if (options?.exceptSessionId) {
      params.push(options.exceptSessionId);
      sql += ` AND id <> $${params.length}`;
    }
    if (options?.exceptFamilyId) {
      params.push(options.exceptFamilyId);
      sql += ` AND token_family_id <> $${params.length}`;
    }

    sql += ' RETURNING id';
    const raw = await this.db.query(sql, params, manager);
    const count = unpackMutationRows<{ id: string }>(raw).length;
    if (count > 0) {
      this.invalidation?.emit({ type: 'session_revoked', userId });
    }
    return count;
  }

  setRefreshCookie(
    response: Response,
    request: Request,
    refreshToken: string,
    expiresAt: Date,
  ): void {
    response.cookie(REFRESH_COOKIE_NAME, refreshToken, {
      httpOnly: true,
      sameSite: 'lax',
      path: REFRESH_COOKIE_PATH,
      secure: isSecureRequest(request),
      expires: expiresAt,
    });
  }

  clearRefreshCookie(response: Response, request: Request): void {
    response.clearCookie(REFRESH_COOKIE_NAME, {
      httpOnly: true,
      sameSite: 'lax',
      path: REFRESH_COOKIE_PATH,
      secure: isSecureRequest(request),
    });
  }
}
