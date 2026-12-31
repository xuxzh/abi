import type { BootstrapRequest, SetupStatusResponse } from '@abi/shared';
import {
  ConflictException,
  Inject,
  Injectable,
  InternalServerErrorException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { CLOCK, type Clock } from '../core/clock/clock.js';
import { APP_CONFIG, type AppConfig } from '../core/config/app-config.js';
import { InstanceMetaEntity } from '../core/database/entities/instance-meta.entity.js';
import { RoleMemberEntity } from '../core/database/entities/role-member.entity.js';
import { RoleEntity } from '../core/database/entities/role.entity.js';
import { UserEntity } from '../core/database/entities/user.entity.js';
import { unpackMutationRows } from '../core/database/pg-helpers.js';
import { PlatformDatabaseService } from '../core/database/platform-database.service.js';
import { AuditWriteService } from '../system/audit/audit-write.service.js';
import { PasswordService } from './password.service.js';
import { RateLimitService } from './rate-limit.service.js';
import {
  SessionService,
  type CreatedSessionResult,
  type RequestClientMeta,
} from './session.service.js';
import { constantTimeEqualSha256, sha256Hex } from './token.util.js';

@Injectable()
export class SetupService {
  constructor(
    @Inject(PlatformDatabaseService) private readonly db: PlatformDatabaseService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(PasswordService) private readonly passwords: PasswordService,
    @Inject(SessionService) private readonly sessions: SessionService,
    @Inject(RateLimitService) private readonly rateLimits: RateLimitService,
    @Inject(AuditWriteService) private readonly audit: AuditWriteService,
  ) {}

  async getStatus(): Promise<SetupStatusResponse> {
    const meta = await this.db.getRepository(InstanceMetaEntity).findOne({
      where: { id: 1 },
    });
    return {
      initialized: Boolean(meta?.bootstrappedAt),
    };
  }

  async bootstrap(
    input: BootstrapRequest,
    meta: RequestClientMeta,
    rateLimitBucketKey?: string,
  ): Promise<CreatedSessionResult> {
    const currentStatus = await this.getStatus();
    if (currentStatus.initialized) {
      throw new ConflictException({
        errorCode: 'CONFLICT',
        messageKey: 'auth.alreadyBootstrapped',
      });
    }

    const configuredToken = this.config.bootstrapAdminToken;
    if (!configuredToken) {
      if (rateLimitBucketKey) {
        this.rateLimits.recordFailure(rateLimitBucketKey);
      }
      await this.audit.recordAccessBestEffort({
        eventType: 'setup.bootstrap',
        usernameAttempted: input.username,
        outcome: 'denied',
        reasonCode: 'BOOTSTRAP_NOT_CONFIGURED',
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
      });
      throw new ServiceUnavailableException({
        errorCode: 'SERVICE_UNAVAILABLE',
        messageKey: 'auth.bootstrapNotConfigured',
      });
    }

    if (!constantTimeEqualSha256(input.bootstrapToken, configuredToken)) {
      if (rateLimitBucketKey) {
        this.rateLimits.recordFailure(rateLimitBucketKey);
      }
      await this.audit.recordAccessBestEffort({
        eventType: 'setup.bootstrap',
        usernameAttempted: input.username,
        outcome: 'denied',
        reasonCode: 'INVALID_BOOTSTRAP_TOKEN',
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
      });
      throw new UnauthorizedException({
        errorCode: 'UNAUTHORIZED',
        messageKey: 'auth.invalidBootstrapToken',
      });
    }

    await this.passwords.assertPasswordPolicy(input.password, {
      username: input.username,
      field: 'password',
    });

    const passwordHash = await this.passwords.hashPassword(input.password);
    const tokenHash = sha256Hex(configuredToken);
    const now = this.clock.now();

    const createdSession = await this.db.runInTransaction(async (manager) => {
      const lockRows = await this.db.query<{ id: number; bootstrapped_at: Date | null }>(
        `SELECT id, bootstrapped_at FROM abi_instance_meta WHERE id = 1 FOR UPDATE`,
        [],
        manager,
      );
      const instanceMeta = lockRows[0];
      if (!instanceMeta || instanceMeta.bootstrapped_at !== null) {
        throw new ConflictException({
          errorCode: 'CONFLICT',
          messageKey: 'auth.alreadyBootstrapped',
        });
      }

      const adminRole = await manager.getRepository(RoleEntity).findOne({
        where: { code: 'admin', isBuiltin: true },
      });
      if (!adminRole) {
        throw new InternalServerErrorException('Built-in admin role is missing');
      }

      const userRepo = manager.getRepository(UserEntity);
      const adminUser = await userRepo.save(
        userRepo.create({
          username: input.username,
          displayName: input.displayName,
          email: input.email,
          passwordHash,
          status: 'active',
          locale: null,
          createdBy: null,
        }),
      );

      const memberRepo = manager.getRepository(RoleMemberEntity);
      await memberRepo.save(
        memberRepo.create({
          roleId: adminRole.id,
          userId: adminUser.id,
        }),
      );

      const updatedRaw = await this.db.query(
        `UPDATE abi_instance_meta
         SET bootstrapped_at = $1,
             bootstrapped_by_user_id = $2,
             bootstrap_token_hash = $3
         WHERE id = 1 AND bootstrapped_at IS NULL
         RETURNING id`,
        [now, adminUser.id, tokenHash],
        manager,
      );
      const updated = unpackMutationRows<{ id: number }>(updatedRaw);
      if (updated.length !== 1) {
        throw new ConflictException({
          errorCode: 'CONFLICT',
          messageKey: 'auth.alreadyBootstrapped',
        });
      }

      const session = await this.sessions.createSession(adminUser, meta, manager);

      await this.audit.recordOperation(
        {
          occurredAt: now,
          actorUserId: adminUser.id,
          actorUsername: adminUser.username,
          action: 'setup.bootstrap',
          resourceKind: 'instance',
          resourceId: '1',
          outcome: 'allowed',
          httpMethod: 'POST',
          httpPath: '/api/v1/setup/bootstrap',
          ipAddress: meta.ipAddress,
          userAgent: meta.userAgent,
          detail: {
            username: adminUser.username,
            roleCode: 'admin',
          },
        },
        manager,
      );

      await this.audit.recordAccess(
        {
          occurredAt: now,
          eventType: 'setup.bootstrap',
          userId: adminUser.id,
          usernameAttempted: adminUser.username,
          sessionId: session.sessionId,
          outcome: 'allowed',
          ipAddress: meta.ipAddress,
          userAgent: meta.userAgent,
        },
        manager,
      );

      return session;
    });

    if (rateLimitBucketKey) {
      this.rateLimits.reset(rateLimitBucketKey);
    }

    return createdSession;
  }
}
