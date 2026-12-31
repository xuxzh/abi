import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BUILTIN_ROLE_PERMISSIONS, DEFAULT_SYSTEM_SETTINGS } from '@abi/shared';
import { RequestMethod } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppModule } from '../../src/app.module.js';
import { CLOCK, type Clock } from '../../src/core/clock/clock.js';
import { APP_CONFIG, type AppConfig } from '../../src/core/config/app-config.js';
import { AccessLogEntity } from '../../src/core/database/entities/access-log.entity.js';
import { OperationAuditLogEntity } from '../../src/core/database/entities/operation-audit-log.entity.js';
import { ResourceGrantEntity } from '../../src/core/database/entities/resource-grant.entity.js';
import { RoleEntity } from '../../src/core/database/entities/role.entity.js';
import { RolePermissionEntity } from '../../src/core/database/entities/role-permission.entity.js';
import { SystemSettingEntity } from '../../src/core/database/entities/system-setting.entity.js';
import { UserEntity } from '../../src/core/database/entities/user.entity.js';
import { applyMigrations } from '../../src/core/database/migration-runner.js';
import { PlatformDatabaseService } from '../../src/core/database/platform-database.service.js';
import { requestContextMiddleware } from '../../src/core/http/request-context.middleware.js';
import { AuditWriteService } from '../../src/system/audit/audit-write.service.js';

const { Pool } = pg;
const TEST_DB_URL = process.env.ABI_TEST_DB_URL?.trim();
if (!TEST_DB_URL) {
  throw new Error(
    'ABI_TEST_DB_URL must be explicitly set to an isolated PostgreSQL 18 test database.',
  );
}
const DB_URL: string = TEST_DB_URL;

const API_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const MIGRATIONS_DIR = resolve(API_ROOT, 'src/core/database/migrations');

describe('M1-1 Foundation (real PostgreSQL 18)', () => {
  let adminPool: pg.Pool;
  let storageDir: string;

  beforeAll(async () => {
    adminPool = new Pool({ connectionString: DB_URL, max: 4 });
    storageDir = mkdtempSync(join(tmpdir(), 'abi-m1-foundation-'));
    await applyMigrations(adminPool, MIGRATIONS_DIR);
  });

  afterAll(async () => {
    await adminPool.end();
    rmSync(storageDir, { recursive: true, force: true });
  });

  function makeConfig(): AppConfig {
    return {
      nodeEnv: 'test',
      port: 0,
      host: '127.0.0.1',
      platformDbUrl: DB_URL,
      platformDbPoolMax: 4,
      jwtSecret: 'm1-test-jwt-secret-must-be-32-chars!!',
      dataSourceSecretKey: Buffer.alloc(32, 3).toString('base64'),
      bootstrapAdminToken: null,
      accessTokenTtlSeconds: 900,
      authRateLimitEnabled: true,
      authRateLimitWindowSeconds: 300,
      authRateLimitMaxAttempts: 10,
      storagePath: storageDir,
      sandboxStatus: 'placeholder',
      modelConfigured: false,
    };
  }

  it('seeds immutable builtin roles with canonical permissions and 5 default system settings idempotently', async () => {
    const rerun = await applyMigrations(adminPool, MIGRATIONS_DIR);
    expect(rerun.appliedNow).toEqual([]);

    const db = new PlatformDatabaseService(makeConfig());
    await db.onModuleInit();
    try {
      expect(db.dataSource.options.synchronize).toBe(false);
      expect(db.dataSource.options.migrationsRun).toBe(false);

      const roles = await db.getRepository(RoleEntity).find({ order: { code: 'ASC' } });
      const builtinRoles = roles.filter((r) => r.isBuiltin);
      expect(builtinRoles.map((r) => r.code)).toEqual(['admin', 'creator', 'viewer']);

      for (const role of builtinRoles) {
        const perms = await db.getRepository(RolePermissionEntity).find({
          where: { roleId: role.id },
        });
        const actual = perms.map((p) => p.permissionCode).sort();
        const expected = [
          ...BUILTIN_ROLE_PERMISSIONS[role.code as keyof typeof BUILTIN_ROLE_PERMISSIONS],
        ].sort();
        expect(actual).toEqual(expected);
      }

      const settings = await db.getRepository(SystemSettingEntity).find({ order: { key: 'ASC' } });
      expect(settings).toHaveLength(Object.keys(DEFAULT_SYSTEM_SETTINGS).length);
      const settingsMap = Object.fromEntries(settings.map((s) => [s.key, s.value]));
      expect(settingsMap).toEqual(DEFAULT_SYSTEM_SETTINGS);
      for (const setting of settings) {
        expect(setting.version).toBe(1);
      }

      // Verify PG 18 NULLS NOT DISTINCT partial unique index on abi_resource_grant
      const adminRole = builtinRoles.find((r) => r.code === 'admin')!;
      const grantRepo = db.getRepository(ResourceGrantEntity);
      const firstGrant = await grantRepo.save(
        grantRepo.create({
          subjectType: 'role',
          subjectId: adminRole.id,
          resourceKind: 'data_source',
          resourceId: null,
          action: 'use',
          createdBy: null,
          revokedAt: null,
          revokedBy: null,
          revokeReason: null,
        }),
      );
      try {
        await expect(
          grantRepo.save(
            grantRepo.create({
              subjectType: 'role',
              subjectId: adminRole.id,
              resourceKind: 'data_source',
              resourceId: null,
              action: 'use',
              createdBy: null,
              revokedAt: null,
              revokedBy: null,
              revokeReason: null,
            }),
          ),
        ).rejects.toThrow();
      } finally {
        await grantRepo.delete({ id: firstGrant.id });
      }
    } finally {
      await db.onModuleDestroy();
    }
  });

  it('shares a single PG pool between health ping and TypeORM entities, and rolls back cross-table transactions atomically', async () => {
    const db = new PlatformDatabaseService(makeConfig());
    await db.onModuleInit();
    const fixedClock: Clock = { now: () => new Date('2026-12-31T12:00:00.000Z') };
    const audit = new AuditWriteService(db, fixedClock);
    const username = `rollback_probe_${Date.now()}`;

    try {
      const ping = await db.ping();
      expect(ping).toEqual({ ok: true, majorVersion: 18 });

      const queryRows = await db.query<{ one: number }>('SELECT 1::int AS one');
      expect(queryRows[0]?.one).toBe(1);

      await expect(
        db.runInTransaction(async (manager) => {
          const user = manager.getRepository(UserEntity).create({
            username,
            displayName: 'Rollback Probe',
            email: null,
            passwordHash: 'scrypt:placeholder',
            status: 'active',
            locale: null,
            createdBy: null,
          });
          const savedUser = await manager.getRepository(UserEntity).save(user);

          await audit.recordOperation(
            {
              action: 'user.create',
              outcome: 'allowed',
              actorUserId: savedUser.id,
              actorUsername: username,
              resourceKind: 'user',
              resourceId: savedUser.id,
              detail: { note: 'should roll back' },
            },
            manager,
          );

          throw new Error('simulated mid-transaction failure');
        }),
      ).rejects.toThrow('simulated mid-transaction failure');

      const persistedUser = await db
        .getRepository(UserEntity)
        .findOne({ where: { username } });
      expect(persistedUser).toBeNull();

      const persistedAudit = await db
        .getRepository(OperationAuditLogEntity)
        .findOne({ where: { actorUsername: username } });
      expect(persistedAudit).toBeNull();
    } finally {
      await db.onModuleDestroy();
    }
  });

  it('persists operation and access audit rows inside and outside transactions without storing plaintext secrets', async () => {
    const db = new PlatformDatabaseService(makeConfig());
    await db.onModuleInit();
    const fixedTime = new Date('2026-12-31T15:30:00.000Z');
    const fixedClock: Clock = { now: () => new Date(fixedTime.getTime()) };
    const audit = new AuditWriteService(db, fixedClock);
    const traceTag = `trace-int-${Date.now()}`;

    try {
      const txOp = await db.runInTransaction(async (manager) => {
        return audit.recordOperation(
          {
            traceId: traceTag,
            action: 'user.password.reset',
            outcome: 'allowed',
            actorUsername: 'admin',
            httpMethod: 'POST',
            httpPath: '/api/v1/users/1/reset-password?token=leaked-query-token',
            detail: {
              password: 'TopSecretPassword99!',
              token: 'raw-token-abc',
              secret: 'raw-secret-xyz',
              authorization: 'Bearer raw.jwt.secret',
              cookie: 'abi_refresh_token=raw-cookie-val',
              safeField: 'kept',
            },
          },
          manager,
        );
      });

      const standaloneAccess = await audit.recordAccess({
        traceId: traceTag,
        eventType: 'auth.login',
        usernameAttempted: 'alice',
        outcome: 'denied',
        reasonCode: 'INVALID_CREDENTIALS',
        ipAddress: '127.0.0.1',
        userAgent: 'vitest password=ua-secret',
      });

      const rawOpRows = await db.query<{
        id: string;
        occurred_at: Date;
        http_path: string;
        detail: Record<string, unknown>;
      }>('SELECT id, occurred_at, http_path, detail FROM abi_operation_audit_log WHERE id = $1', [
        txOp.id,
      ]);
      expect(rawOpRows).toHaveLength(1);
      const rawOp = rawOpRows[0]!;
      expect(new Date(rawOp.occurred_at).toISOString()).toBe(fixedTime.toISOString());
      expect(rawOp.http_path).not.toContain('leaked-query-token');

      const detailJson = JSON.stringify(rawOp.detail);
      expect(detailJson).not.toContain('TopSecretPassword99!');
      expect(detailJson).not.toContain('raw-token-abc');
      expect(detailJson).not.toContain('raw-secret-xyz');
      expect(detailJson).not.toContain('raw.jwt.secret');
      expect(detailJson).not.toContain('raw-cookie-val');
      expect(rawOp.detail).toMatchObject({
        password: '[REDACTED]',
        token: '[REDACTED]',
        secret: '[REDACTED]',
        authorization: '[REDACTED]',
        cookie: '[REDACTED]',
        safeField: 'kept',
      });

      const rawAccess = await db
        .getRepository(AccessLogEntity)
        .findOneByOrFail({ id: standaloneAccess.id });
      expect(rawAccess.eventType).toBe('auth.login');
      expect(rawAccess.outcome).toBe('denied');
      expect(rawAccess.userAgent).not.toContain('ua-secret');
      expect(rawAccess.occurredAt.toISOString()).toBe(fixedTime.toISOString());

      // Cleanup test audit records
      await db.getRepository(OperationAuditLogEntity).delete({ id: txOp.id });
      await db.getRepository(AccessLogEntity).delete({ id: standaloneAccess.id });
    } finally {
      await db.onModuleDestroy();
    }
  });

  it('serves localized error responses with errorCode and messageKey through real NestJS AppModule', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(APP_CONFIG)
      .useValue(makeConfig())
      .overrideProvider(CLOCK)
      .useValue({ now: () => new Date('2026-12-31T00:00:00.000Z') })
      .compile();

    const app = moduleRef.createNestApplication();
    app.use(requestContextMiddleware);
    app.setGlobalPrefix('api/v1', {
      exclude: [{ path: 'health', method: RequestMethod.GET }],
    });
    await app.listen(0, '127.0.0.1');

    try {
      const baseUrl = await app.getUrl();

      const healthRes = await fetch(`${baseUrl}/health`);
      expect(healthRes.status).toBe(200);
      const healthBody = (await healthRes.json()) as {
        status: string;
        checks: { database: { status: string; majorVersion: number } };
      };
      expect(healthBody.status).toBe('ok');
      expect(healthBody.checks.database.majorVersion).toBe(18);

      const enRes = await fetch(`${baseUrl}/api/v1/does-not-exist`, {
        headers: { 'Accept-Language': 'en-US,en;q=0.9' },
      });
      expect(enRes.status).toBe(404);
      const enBody = (await enRes.json()) as Record<string, unknown>;
      expect(enBody).toMatchObject({
        success: false,
        errorCode: 'NOT_FOUND',
        messageKey: 'error.NOT_FOUND',
        message: 'Resource not found',
      });

      const zhRes = await fetch(`${baseUrl}/api/v1/does-not-exist`, {
        headers: { 'Accept-Language': 'zh-CN' },
      });
      expect(zhRes.status).toBe(404);
      const zhBody = (await zhRes.json()) as Record<string, unknown>;
      expect(zhBody).toMatchObject({
        success: false,
        errorCode: 'NOT_FOUND',
        messageKey: 'error.NOT_FOUND',
        message: '请求的资源不存在',
      });

      const defaultRes = await fetch(`${baseUrl}/api/v1/does-not-exist`);
      expect(defaultRes.status).toBe(404);
      const defaultBody = (await defaultRes.json()) as Record<string, unknown>;
      expect(defaultBody).toMatchObject({
        success: false,
        errorCode: 'NOT_FOUND',
        messageKey: 'error.NOT_FOUND',
        message: '请求的资源不存在',
      });
    } finally {
      await app.close();
    }
  });
});
