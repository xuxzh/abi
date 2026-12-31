import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import type { PlatformDatabaseService } from '../core/database/platform-database.service.js';
import { ABI_EXECUTION_ADVISORY_LOCK_KEY, ExecutionLockService } from './execution-lock.service.js';
import type { TaskRecoveryService } from './task-recovery.service.js';

function createFakeQueryRunner(options: { locked?: boolean; heartbeatError?: Error }) {
  const client = new EventEmitter();
  const query = vi.fn(async (sql: string) => {
    if (sql.includes('pg_try_advisory_lock')) {
      return [{ locked: options.locked ?? true }];
    }
    if (sql.includes('pg_advisory_unlock')) {
      return [{ pg_advisory_unlock: true }];
    }
    if (sql === 'SELECT 1') {
      if (options.heartbeatError) {
        throw options.heartbeatError;
      }
      return [{ '?column?': 1 }];
    }
    return [];
  });
  const release = vi.fn(async () => {
    runner.isReleased = true;
  });
  const connect = vi.fn(async () => client);

  const runner = {
    isReleased: false,
    databaseConnection: client,
    connect,
    query,
    release,
  };

  const db = {
    dataSource: {
      isInitialized: true,
      createQueryRunner: vi.fn(() => runner),
    },
  } as unknown as PlatformDatabaseService;

  return { db, runner, client, query, release };
}

function createFakeRecovery(): TaskRecoveryService {
  return {
    recoverOrphanedTasks: vi.fn(async () => ({
      recoveredCount: 0,
      interruptedCount: 0,
      cancelledCount: 0,
      unknownUsageCount: 0,
      batches: 0,
    })),
  } as unknown as TaskRecoveryService;
}

describe('ExecutionLockService', () => {
  it('acquires the session advisory lock, recovers orphaned tasks, and releases lock on destroy', async () => {
    const fake = createFakeQueryRunner({ locked: true });
    const recovery = createFakeRecovery();
    const exitHandler = vi.fn();
    const service = new ExecutionLockService(fake.db, recovery, exitHandler);

    await service.acquireAndRecover();

    expect(fake.query).toHaveBeenCalledWith(
      'SELECT pg_try_advisory_lock($1) AS locked',
      [ABI_EXECUTION_ADVISORY_LOCK_KEY],
    );
    expect(recovery.recoverOrphanedTasks).toHaveBeenCalledTimes(1);
    expect(service.isLockHeld()).toBe(true);
    expect(service.isAccepting()).toBe(true);

    const order: string[] = [];
    service.registerShutdownHook(async () => {
      order.push('drain-tasks');
      expect(service.isAccepting()).toBe(false);
    });
    fake.query.mockImplementation(async (sql: string) => {
      if (sql.includes('pg_advisory_unlock')) {
        order.push('unlock');
      }
      return [];
    });

    await service.onModuleDestroy();

    expect(order).toEqual(['drain-tasks', 'unlock']);
    expect(fake.release).toHaveBeenCalledTimes(1);
    expect(service.isLockHeld()).toBe(false);
    expect(service.isAccepting()).toBe(false);
    expect(exitHandler).not.toHaveBeenCalled();
  });

  it('refuses to recover or start serving when advisory lock is already held by another process', async () => {
    const fake = createFakeQueryRunner({ locked: false });
    const recovery = createFakeRecovery();
    const exitHandler = vi.fn();
    const service = new ExecutionLockService(fake.db, recovery, exitHandler);

    await expect(service.acquireAndRecover()).rejects.toThrow(/advisory lock/i);

    expect(recovery.recoverOrphanedTasks).not.toHaveBeenCalled();
    expect(fake.release).toHaveBeenCalledTimes(1);
    expect(service.isLockHeld()).toBe(false);
    expect(service.isAccepting()).toBe(false);
  });

  it('releases the lock and rethrows if startup recovery fails', async () => {
    const fake = createFakeQueryRunner({ locked: true });
    const recovery = {
      recoverOrphanedTasks: vi.fn(async () => {
        throw new Error('recovery boom');
      }),
    } as unknown as TaskRecoveryService;
    const service = new ExecutionLockService(fake.db, recovery, vi.fn());

    await expect(service.acquireAndRecover()).rejects.toThrow('recovery boom');

    expect(fake.query).toHaveBeenCalledWith('SELECT pg_advisory_unlock($1)', [
      ABI_EXECUTION_ADVISORY_LOCK_KEY,
    ]);
    expect(fake.release).toHaveBeenCalledTimes(1);
    expect(service.isLockHeld()).toBe(false);
    expect(service.isAccepting()).toBe(false);
  });

  it('stops accepting, notifies listeners, and triggers exit handler once when lock connection is lost', async () => {
    const fake = createFakeQueryRunner({ locked: true });
    const recovery = createFakeRecovery();
    const exitHandler = vi.fn();
    const service = new ExecutionLockService(fake.db, recovery, exitHandler);

    await service.acquireAndRecover();

    const lostListener = vi.fn();
    service.onLockLost(lostListener);

    fake.client.emit('error', new Error('terminating connection due to administrator command'));
    fake.client.emit('end');

    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(service.isLockLost()).toBe(true);
    expect(service.isLockHeld()).toBe(false);
    expect(service.isAccepting()).toBe(false);
    expect(lostListener).toHaveBeenCalledTimes(1);
    expect(exitHandler).toHaveBeenCalledTimes(1);
  });
});
