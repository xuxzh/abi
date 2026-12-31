import { describe, expect, it, vi } from 'vitest';
import type { EntityManager, Repository } from 'typeorm';
import type { Clock } from '../../core/clock/clock.js';
import type { AccessLogEntity } from '../../core/database/entities/access-log.entity.js';
import type { OperationAuditLogEntity } from '../../core/database/entities/operation-audit-log.entity.js';
import type { PlatformDatabaseService } from '../../core/database/platform-database.service.js';
import { runWithTraceId } from '../../core/http/request-context.js';
import { AuditWriteService } from './audit-write.service.js';

function createFakeRepo<T>() {
  const saved: T[] = [];
  const repo = {
    create: vi.fn((input: T) => ({ ...input })),
    save: vi.fn(async (entity: T) => {
      saved.push(entity);
      return entity;
    }),
  } as unknown as Repository<T & object>;
  return { repo, saved };
}

describe('AuditWriteService (unit)', () => {
  const fixedDate = new Date('2026-12-31T10:15:00.000Z');
  const clock: Clock = { now: () => new Date(fixedDate.getTime()) };

  it('stamps clock time, traceId, and deeply redacts credentials on operation audit writes', async () => {
    const opRepo = createFakeRepo<OperationAuditLogEntity>();
    const accessRepo = createFakeRepo<AccessLogEntity>();
    const db = {
      getRepository: vi.fn((entity: { name: string }) =>
        entity.name === 'OperationAuditLogEntity' ? opRepo.repo : accessRepo.repo,
      ),
    } as unknown as PlatformDatabaseService;

    const service = new AuditWriteService(db, clock);

    await runWithTraceId('trace-audit-1', async () => {
      await service.recordOperation({
        action: 'user.create',
        outcome: 'allowed',
        actorUsername: 'admin',
        httpPath: '/api/v1/users?token=raw-url-token',
        detail: {
          password: 'PlainPassword123!',
          nested: {
            token: 'secret-token',
            secret: 'secret-value',
            authorization: 'Bearer raw.jwt.token',
            cookie: 'abi_refresh_token=raw-cookie',
          },
          username: 'alice',
        },
      });
    });

    expect(opRepo.saved).toHaveLength(1);
    const entry = opRepo.saved[0]!;
    expect(entry.occurredAt).toEqual(fixedDate);
    expect(entry.traceId).toBe('trace-audit-1');
    expect(entry.httpPath).not.toContain('raw-url-token');
    const serialized = JSON.stringify(entry.detail);
    expect(serialized).not.toContain('PlainPassword123!');
    expect(serialized).not.toContain('secret-token');
    expect(serialized).not.toContain('secret-value');
    expect(serialized).not.toContain('raw.jwt.token');
    expect(serialized).not.toContain('raw-cookie');
    expect(entry.detail).toMatchObject({
      password: '[REDACTED]',
      username: 'alice',
      nested: {
        token: '[REDACTED]',
        secret: '[REDACTED]',
        authorization: '[REDACTED]',
        cookie: '[REDACTED]',
      },
    });
  });

  it('uses provided EntityManager for transactional writes and swallows errors in best-effort mode', async () => {
    const txOpRepo = createFakeRepo<OperationAuditLogEntity>();
    const failingRepo = {
      create: vi.fn((input: unknown) => input),
      save: vi.fn(async () => {
        throw new Error('db write failed password=supersecret');
      }),
    };
    const db = {
      getRepository: vi.fn(() => failingRepo),
    } as unknown as PlatformDatabaseService;
    const manager = {
      getRepository: vi.fn(() => txOpRepo.repo),
    } as unknown as EntityManager;

    const service = new AuditWriteService(db, clock);

    await service.recordOperation({ action: 'role.create', outcome: 'allowed' }, manager);
    expect(txOpRepo.saved).toHaveLength(1);

    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      await expect(
        service.recordOperationBestEffort({ action: 'authz.denied', outcome: 'denied' }),
      ).resolves.toBeUndefined();
      await expect(
        service.recordAccessBestEffort({ eventType: 'auth.login', outcome: 'denied' }),
      ).resolves.toBeUndefined();

      const logged = stderrSpy.mock.calls.map((c) => String(c[0])).join('');
      expect(logged).not.toContain('supersecret');
    } finally {
      stderrSpy.mockRestore();
    }
  });
});
