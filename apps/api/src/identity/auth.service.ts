import {
  translateSharedMessage,
  type AuthMeResponse,
  type AuthSessionsResponse,
  type ChangePasswordRequest,
  type LoginRequest,
  type RevokeSessionResponse,
  type UpdateProfileRequest,
} from '@abi/shared';
import {
  BadRequestException,
  Inject,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { CLOCK, type Clock } from '../core/clock/clock.js';
import { UserEntity } from '../core/database/entities/user.entity.js';
import { PlatformDatabaseService } from '../core/database/platform-database.service.js';
import { currentLocaleOrDefault, setRequestLocale } from '../core/http/request-context.js';
import { AuditWriteService } from '../system/audit/audit-write.service.js';
import type { AuthContext } from './auth-context.js';
import { PasswordService } from './password.service.js';
import { RateLimitService } from './rate-limit.service.js';
import {
  SessionService,
  type CreatedSessionResult,
  type RequestClientMeta,
} from './session.service.js';

// Precomputed dummy scrypt hash to reduce timing disparity on unknown usernames.
const DUMMY_SCRYPT_HASH =
  'scrypt$N=16384$r=8$p=1$000102030405060708090a0b0c0d0e0f$' +
  '000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f' +
  '202122232425262728292a2b2c2d2e2f303132333435363738393a3b3c3d3e3f';

@Injectable()
export class AuthService {
  constructor(
    @Inject(PlatformDatabaseService) private readonly db: PlatformDatabaseService,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(PasswordService) private readonly passwords: PasswordService,
    @Inject(SessionService) private readonly sessions: SessionService,
    @Inject(RateLimitService) private readonly rateLimits: RateLimitService,
    @Inject(AuditWriteService) private readonly audit: AuditWriteService,
  ) {}

  async login(
    input: LoginRequest,
    meta: RequestClientMeta,
    rateLimitBucketKey?: string,
  ): Promise<CreatedSessionResult> {
    const user = await this.db
      .getRepository(UserEntity)
      .createQueryBuilder('u')
      .where('LOWER(u.username) = LOWER(:username)', { username: input.username })
      .getOne();

    if (!user) {
      await this.passwords.verifyPassword(input.password, DUMMY_SCRYPT_HASH);
      if (rateLimitBucketKey) {
        this.rateLimits.recordFailure(rateLimitBucketKey);
      }
      await this.audit.recordAccessBestEffort({
        eventType: 'auth.login',
        usernameAttempted: input.username,
        outcome: 'denied',
        reasonCode: 'INVALID_CREDENTIALS',
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
      });
      throw new UnauthorizedException({
        errorCode: 'UNAUTHORIZED',
        messageKey: 'auth.invalidCredentials',
      });
    }

    const passwordMatches = await this.passwords.verifyPassword(input.password, user.passwordHash);
    if (!passwordMatches) {
      if (rateLimitBucketKey) {
        this.rateLimits.recordFailure(rateLimitBucketKey);
      }
      await this.audit.recordAccessBestEffort({
        eventType: 'auth.login',
        userId: user.id,
        usernameAttempted: input.username,
        outcome: 'denied',
        reasonCode: 'INVALID_CREDENTIALS',
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
      });
      throw new UnauthorizedException({
        errorCode: 'UNAUTHORIZED',
        messageKey: 'auth.invalidCredentials',
      });
    }

    if (user.status !== 'active') {
      if (rateLimitBucketKey) {
        this.rateLimits.recordFailure(rateLimitBucketKey);
      }
      await this.audit.recordAccessBestEffort({
        eventType: 'auth.login',
        userId: user.id,
        usernameAttempted: user.username,
        outcome: 'denied',
        reasonCode: 'ACCOUNT_DISABLED',
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
      });
      throw new UnauthorizedException({
        errorCode: 'UNAUTHORIZED',
        messageKey: 'auth.accountDisabled',
      });
    }

    if (rateLimitBucketKey) {
      this.rateLimits.reset(rateLimitBucketKey);
    }

    return this.db.runInTransaction(async (manager) => {
      const session = await this.sessions.createSession(user, meta, manager);
      await this.audit.recordAccess(
        {
          eventType: 'auth.login',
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
  }

  async refresh(
    rawRefreshToken: string | undefined,
    meta: RequestClientMeta,
    rateLimitBucketKey?: string,
  ): Promise<CreatedSessionResult> {
    if (!rawRefreshToken || rawRefreshToken.trim().length === 0) {
      if (rateLimitBucketKey) {
        this.rateLimits.recordFailure(rateLimitBucketKey);
      }
      await this.audit.recordAccessBestEffort({
        eventType: 'auth.refresh',
        outcome: 'denied',
        reasonCode: 'MISSING_REFRESH_TOKEN',
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
      });
      throw new UnauthorizedException({
        errorCode: 'UNAUTHORIZED',
        messageKey: 'auth.invalidRefreshToken',
      });
    }

    try {
      const result = await this.sessions.refreshSession(rawRefreshToken, meta);
      if (rateLimitBucketKey) {
        this.rateLimits.reset(rateLimitBucketKey);
      }
      return result;
    } catch (error) {
      if (error instanceof UnauthorizedException && rateLimitBucketKey) {
        this.rateLimits.recordFailure(rateLimitBucketKey);
      }
      throw error;
    }
  }

  async logout(
    bearerToken: string | null,
    rawRefreshToken: string | undefined,
    meta: RequestClientMeta,
  ): Promise<void> {
    let revokedSessionId: string | null = null;
    let userId: string | null = null;

    if (bearerToken) {
      const verified = await this.sessions.verifyAccessToken(bearerToken);
      if (verified) {
        const revoked = await this.sessions.revokeSession(verified.sid, 'logout');
        if (revoked) {
          revokedSessionId = verified.sid;
          userId = verified.sub;
        }
      }
    }

    if (!revokedSessionId && rawRefreshToken && rawRefreshToken.trim().length > 0) {
      const revoked = await this.sessions.revokeSessionByRefreshToken(rawRefreshToken, 'logout');
      if (revoked) {
        revokedSessionId = revoked.sessionId;
        userId = revoked.userId;
      }
    }

    if (revokedSessionId) {
      await this.audit.recordAccessBestEffort({
        eventType: 'auth.logout',
        userId,
        sessionId: revokedSessionId,
        outcome: 'allowed',
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
      });
    }
  }

  async updateProfile(
    auth: AuthContext,
    input: UpdateProfileRequest,
    meta: RequestClientMeta,
  ): Promise<AuthMeResponse> {
    const now = this.clock.now();

    const updatedUser = await this.db.runInTransaction(async (manager) => {
      const userRepo = manager.getRepository(UserEntity);
      const user = await userRepo.findOne({ where: { id: auth.userId } });
      if (!user || user.status !== 'active') {
        throw new UnauthorizedException({
          errorCode: 'UNAUTHORIZED',
          messageKey: 'auth.accountDisabled',
        });
      }

      const changedFields: string[] = [];
      if (input.displayName !== undefined) {
        user.displayName = input.displayName;
        changedFields.push('displayName');
      }
      if (input.locale !== undefined) {
        user.locale = input.locale;
        changedFields.push('locale');
      }
      user.updatedAt = now;

      await userRepo.save(user);

      await this.audit.recordOperation(
        {
          actorUserId: user.id,
          actorUsername: user.username,
          action: 'auth.profile.update',
          resourceKind: 'user',
          resourceId: user.id,
          outcome: 'allowed',
          httpMethod: 'PATCH',
          httpPath: '/api/v1/auth/me',
          ipAddress: meta.ipAddress,
          userAgent: meta.userAgent,
          detail: {
            changedFields,
            displayName: user.displayName,
            locale: user.locale,
          },
        },
        manager,
      );

      return this.sessions.loadAuthUser(user, manager);
    });

    if (updatedUser.locale) {
      setRequestLocale(updatedUser.locale);
    }

    return {
      user: updatedUser,
      sessionId: auth.sessionId,
    };
  }

  async changePassword(
    auth: AuthContext,
    input: ChangePasswordRequest,
    meta: RequestClientMeta,
  ): Promise<CreatedSessionResult> {
    const now = this.clock.now();

    return this.db.runInTransaction(async (manager) => {
      const userRepo = manager.getRepository(UserEntity);
      const user = await userRepo
        .createQueryBuilder('u')
        .setLock('pessimistic_write')
        .where('u.id = :id', { id: auth.userId })
        .getOne();

      if (!user || user.status !== 'active') {
        throw new UnauthorizedException({
          errorCode: 'UNAUTHORIZED',
          messageKey: 'auth.accountDisabled',
        });
      }

      const currentMatches = await this.passwords.verifyPassword(
        input.currentPassword,
        user.passwordHash,
      );
      if (!currentMatches) {
        const locale = currentLocaleOrDefault();
        const message = translateSharedMessage(locale, 'auth.invalidCurrentPassword');
        throw new BadRequestException({
          errorCode: 'VALIDATION_ERROR',
          messageKey: 'auth.invalidCurrentPassword',
          errors: [
            {
              field: 'currentPassword',
              code: 'INVALID_CURRENT_PASSWORD',
              message,
            },
          ],
        });
      }

      await this.passwords.assertPasswordPolicy(input.newPassword, {
        username: user.username,
        manager,
        field: 'newPassword',
      });

      user.passwordHash = await this.passwords.hashPassword(input.newPassword);
      user.updatedAt = now;
      await userRepo.save(user);

      const revokedOtherSessionsCount = await this.sessions.revokeAllUserSessions(
        user.id,
        'password_changed',
        { exceptSessionId: auth.sessionId },
        manager,
      );

      const rotated = await this.sessions.rotateSessionInTransaction(
        auth.sessionId,
        user,
        meta,
        manager,
      );

      await this.audit.recordOperation(
        {
          actorUserId: user.id,
          actorUsername: user.username,
          action: 'auth.password.change',
          resourceKind: 'user',
          resourceId: user.id,
          outcome: 'allowed',
          httpMethod: 'POST',
          httpPath: '/api/v1/auth/password',
          ipAddress: meta.ipAddress,
          userAgent: meta.userAgent,
          detail: {
            revokedOtherSessionsCount,
            rotatedSessionId: rotated.sessionId,
          },
        },
        manager,
      );

      return rotated;
    });
  }

  async listSessions(auth: AuthContext): Promise<AuthSessionsResponse> {
    const sessions = await this.sessions.listActiveSessions(auth.userId, auth.sessionId);
    return { sessions };
  }

  async revokeOwnedSession(
    auth: AuthContext,
    targetSessionId: string,
    meta: RequestClientMeta,
  ): Promise<RevokeSessionResponse> {
    const now = this.clock.now();

    const rows = await this.db.query<{
      id: string;
      user_id: string;
      revoked_at: Date | string | null;
      expires_at: Date | string;
    }>(
      `SELECT id, user_id, revoked_at, expires_at
       FROM abi_user_session
       WHERE id = $1`,
      [targetSessionId],
    );

    const row = rows[0];
    if (!row) {
      throw new NotFoundException({
        errorCode: 'NOT_FOUND',
        messageKey: 'auth.sessionNotFound',
      });
    }

    if (row.user_id !== auth.userId) {
      await this.audit.recordAccessBestEffort({
        eventType: 'auth.session.revoke',
        userId: auth.userId,
        usernameAttempted: auth.username,
        sessionId: targetSessionId,
        outcome: 'denied',
        reasonCode: 'SESSION_NOT_OWNED',
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
      });
      throw new NotFoundException({
        errorCode: 'NOT_FOUND',
        messageKey: 'auth.sessionNotFound',
      });
    }

    if (row.revoked_at !== null || new Date(row.expires_at).getTime() <= now.getTime()) {
      throw new NotFoundException({
        errorCode: 'NOT_FOUND',
        messageKey: 'auth.sessionNotFound',
      });
    }

    const isCurrent = targetSessionId === auth.sessionId;

    await this.db.runInTransaction(async (manager) => {
      const revoked = await this.sessions.revokeSession(targetSessionId, 'user_revoked', manager);
      if (!revoked) {
        throw new NotFoundException({
          errorCode: 'NOT_FOUND',
          messageKey: 'auth.sessionNotFound',
        });
      }

      await this.audit.recordAccess(
        {
          eventType: 'auth.session.revoke',
          userId: auth.userId,
          usernameAttempted: auth.username,
          sessionId: targetSessionId,
          outcome: 'allowed',
          reasonCode: isCurrent ? 'SELF_CURRENT_SESSION' : 'SELF_OTHER_SESSION',
          ipAddress: meta.ipAddress,
          userAgent: meta.userAgent,
        },
        manager,
      );
    });

    return {
      revoked: true,
      sessionId: targetSessionId,
      isCurrent,
    };
  }
}
