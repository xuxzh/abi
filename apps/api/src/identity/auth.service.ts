import type { LoginRequest } from '@abi/shared';
import { Inject, Injectable, UnauthorizedException } from '@nestjs/common';
import { UserEntity } from '../core/database/entities/user.entity.js';
import { PlatformDatabaseService } from '../core/database/platform-database.service.js';
import { AuditWriteService } from '../system/audit/audit-write.service.js';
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
  ): Promise<CreatedSessionResult> {
    if (!rawRefreshToken || rawRefreshToken.trim().length === 0) {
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

    return this.sessions.refreshSession(rawRefreshToken, meta);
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
}
