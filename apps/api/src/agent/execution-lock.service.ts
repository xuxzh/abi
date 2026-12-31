import {
  Inject,
  Injectable,
  Logger,
  Optional,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import type { QueryRunner } from 'typeorm';
import { PlatformDatabaseService } from '../core/database/platform-database.service.js';
import { redactSensitiveText } from '../core/security/redact.js';
import { TaskRecoveryService } from './task-recovery.service.js';

/** Session-level PG advisory lock key ('ABI4') ensuring a single active API execution process per platform DB. */
export const ABI_EXECUTION_ADVISORY_LOCK_KEY = 0x41424934;

/** Complete graceful shutdown budget in milliseconds (ADR 0004 Q26, Q43). */
export const EXECUTION_SHUTDOWN_BUDGET_MS = 10_000;

const DEFAULT_HEARTBEAT_INTERVAL_MS = 5_000;

export const EXECUTION_LOCK_EXIT_HANDLER = Symbol('EXECUTION_LOCK_EXIT_HANDLER');
export type ExecutionLockExitHandler = (reason: string) => void;

export type ShutdownHook = (remainingMs: number) => Promise<void>;

interface EventSourceClient {
  on?: (event: string, listener: (...args: unknown[]) => void) => void;
  off?: (event: string, listener: (...args: unknown[]) => void) => void;
  removeListener?: (event: string, listener: (...args: unknown[]) => void) => void;
}

/**
 * Holds a PostgreSQL session-level advisory lock on a dedicated TypeORM QueryRunner
 * from the single platform database pool (ADR 0004 Q6, Q26, Q27).
 *
 * Lifecycle:
 * 1. `onModuleInit`: acquire lock -> run batched startup recovery -> open acceptance.
 *    If lock is already held by another process, fail immediately without recovering or serving.
 * 2. Runtime: monitor lock connection via client events + periodic heartbeat.
 *    On lock loss, stop accepting, notify listeners to abort in-flight tasks immediately, and exit.
 * 3. `onModuleDestroy` (runs before `PlatformDatabaseService.onModuleDestroy`):
 *    stop accepting -> run shutdown hooks (drain tasks + close subscriptions within 10s) -> release lock.
 */
@Injectable()
export class ExecutionLockService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ExecutionLockService.name);
  private readonly exitHandler: ExecutionLockExitHandler;
  private readonly lockLostListeners = new Set<() => void>();
  private readonly shutdownHooks: ShutdownHook[] = [];

  private queryRunner: QueryRunner | null = null;
  private client: EventSourceClient | null = null;
  private heartbeatTimer: NodeJS.Timeout | undefined;
  private heartbeatInFlight = false;
  private held = false;
  private accepting = false;
  private lockLost = false;
  private shuttingDown = false;
  private destroyed = false;

  private readonly onClientError = (err: unknown) => {
    const msg = err instanceof Error ? err.message : 'connection error';
    void this.handleLockLost(`client error: ${redactSensitiveText(msg)}`);
  };

  private readonly onClientEnd = () => {
    if (!this.shuttingDown) {
      void this.handleLockLost('client connection ended unexpectedly');
    }
  };

  constructor(
    @Inject(PlatformDatabaseService) private readonly db: PlatformDatabaseService,
    @Inject(TaskRecoveryService) private readonly recovery: TaskRecoveryService,
    @Optional() @Inject(EXECUTION_LOCK_EXIT_HANDLER) exitHandler?: ExecutionLockExitHandler,
  ) {
    this.exitHandler =
      exitHandler ??
      ((reason: string) => {
        process.stderr.write(`[abi-api] execution lock lost (${redactSensitiveText(reason)}), exiting\n`);
        process.exit(1);
      });
  }

  async onModuleInit(): Promise<void> {
    await this.acquireAndRecover();
  }

  isLockHeld(): boolean {
    return this.held && !this.lockLost;
  }

  isLockLost(): boolean {
    return this.lockLost;
  }

  isAccepting(): boolean {
    return this.held && this.accepting && !this.lockLost && !this.shuttingDown;
  }

  stopAccepting(): void {
    this.accepting = false;
  }

  onLockLost(listener: () => void): () => void {
    this.lockLostListeners.add(listener);
    return () => {
      this.lockLostListeners.delete(listener);
    };
  }

  registerShutdownHook(hook: ShutdownHook): void {
    this.shutdownHooks.push(hook);
  }

  async acquireAndRecover(options?: {
    readonly heartbeatIntervalMs?: number;
    readonly batchSize?: number;
  }): Promise<void> {
    if (this.held) {
      return;
    }

    const runner = this.db.dataSource.createQueryRunner();
    const rawConn = await runner.connect();
    let locked = false;

    try {
      const rows = (await runner.query('SELECT pg_try_advisory_lock($1) AS locked', [
        ABI_EXECUTION_ADVISORY_LOCK_KEY,
      ])) as Array<{ locked: boolean }>;

      locked = rows[0]?.locked === true;
      if (!locked) {
        throw new Error(
          'Another active ABI API process already holds the platform database execution advisory lock',
        );
      }

      this.queryRunner = runner;
      this.held = true;
      this.lockLost = false;
      this.shuttingDown = false;
      this.destroyed = false;

      const candidateClient = rawConn as EventSourceClient | null;
      if (candidateClient && typeof candidateClient.on === 'function') {
        this.client = candidateClient;
        candidateClient.on('error', this.onClientError);
        candidateClient.on('end', this.onClientEnd);
      }

      // Recover ALL orphaned tasks before opening acceptance.
      await this.recovery.recoverOrphanedTasks(
        options?.batchSize ? { batchSize: options.batchSize } : undefined,
      );

      this.accepting = true;
      this.startHeartbeat(options?.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS);
    } catch (error) {
      this.stopHeartbeat();
      this.detachClientListeners();
      if (locked) {
        await runner
          .query('SELECT pg_advisory_unlock($1)', [ABI_EXECUTION_ADVISORY_LOCK_KEY])
          .catch(() => undefined);
      }
      this.held = false;
      this.accepting = false;
      this.queryRunner = null;
      if (!runner.isReleased) {
        await runner.release().catch(() => undefined);
      }
      throw error;
    }
  }

  async onModuleDestroy(): Promise<void> {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    this.shuttingDown = true;
    this.accepting = false;
    this.stopHeartbeat();

    const deadline = Date.now() + EXECUTION_SHUTDOWN_BUDGET_MS;
    for (const hook of this.shutdownHooks) {
      const remainingMs = Math.max(0, deadline - Date.now());
      if (remainingMs <= 0) {
        this.logger.warn('Shutdown budget exhausted before completing remaining shutdown hooks');
        break;
      }
      try {
        await hook(remainingMs);
      } catch (error) {
        const msg = error instanceof Error ? error.message : 'unknown error';
        this.logger.warn(`Shutdown hook failed: ${redactSensitiveText(msg)}`);
      }
    }

    await this.releaseLock();
  }

  async releaseLock(): Promise<void> {
    this.stopHeartbeat();
    this.detachClientListeners();

    const runner = this.queryRunner;
    const wasHeld = this.held;
    this.queryRunner = null;
    this.held = false;
    this.accepting = false;

    if (!runner) {
      return;
    }

    try {
      if (wasHeld && !this.lockLost && !runner.isReleased) {
        await runner
          .query('SELECT pg_advisory_unlock($1)', [ABI_EXECUTION_ADVISORY_LOCK_KEY])
          .catch(() => undefined);
      }
    } finally {
      if (!runner.isReleased) {
        await runner.release().catch(() => undefined);
      }
    }
  }

  private startHeartbeat(intervalMs: number): void {
    this.stopHeartbeat();
    if (intervalMs <= 0) return;

    this.heartbeatTimer = setInterval(() => {
      void this.runHeartbeat();
    }, intervalMs);
    this.heartbeatTimer.unref?.();
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
  }

  private async runHeartbeat(): Promise<void> {
    if (!this.held || this.lockLost || this.shuttingDown || this.heartbeatInFlight) {
      return;
    }
    const runner = this.queryRunner;
    if (!runner || runner.isReleased) {
      await this.handleLockLost('advisory lock query runner was released');
      return;
    }

    this.heartbeatInFlight = true;
    try {
      await runner.query('SELECT 1');
    } catch (error) {
      if (!this.shuttingDown) {
        const msg = error instanceof Error ? error.message : 'heartbeat failed';
        await this.handleLockLost(`heartbeat failed: ${redactSensitiveText(msg)}`);
      }
    } finally {
      this.heartbeatInFlight = false;
    }
  }

  private async handleLockLost(reason: string): Promise<void> {
    if (this.lockLost || this.shuttingDown) {
      return;
    }
    this.lockLost = true;
    this.accepting = false;
    this.held = false;
    this.stopHeartbeat();
    this.detachClientListeners();

    this.logger.error(`Execution advisory lock lost: ${redactSensitiveText(reason)}`);

    for (const listener of this.lockLostListeners) {
      try {
        listener();
      } catch {
        // Ensure all listeners are notified and exit proceeds.
      }
    }

    const runner = this.queryRunner;
    this.queryRunner = null;
    if (runner && !runner.isReleased) {
      await runner.release().catch(() => undefined);
    }

    this.exitHandler(reason);
  }

  private detachClientListeners(): void {
    const client = this.client;
    this.client = null;
    if (!client) return;
    if (typeof client.off === 'function') {
      client.off('error', this.onClientError);
      client.off('end', this.onClientEnd);
    } else if (typeof client.removeListener === 'function') {
      client.removeListener('error', this.onClientError);
      client.removeListener('end', this.onClientEnd);
    }
  }
}
