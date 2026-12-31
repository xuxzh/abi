import { createHash } from 'node:crypto';
import { CONNECTION_LIMITS, type DataSourceDialect } from '@abi/shared';
import {
  Injectable,
  type OnApplicationShutdown,
  type OnModuleDestroy,
} from '@nestjs/common';
import type { DialectAdapter, DialectConnectionConfig } from '../dialects/dialect-adapter.js';
import { DialectExecutionError } from '../dialects/dialect-error.js';
import { DialectRegistryService } from '../dialects/dialect-registry.service.js';

interface PoolEntry {
  readonly dataSourceId: string;
  readonly dialect: DataSourceDialect;
  readonly fingerprint: string;
  readonly adapter: DialectAdapter;
  readonly pool: unknown;
}

interface PendingPool {
  readonly dataSourceId: string;
  readonly dialect: DataSourceDialect;
  readonly fingerprint: string;
  readonly generation: number;
  retiredReason?: string;
  readonly promise: Promise<PoolEntry>;
}

export function normalizePoolMax(poolMax: number | undefined): number {
  if (poolMax === undefined || !Number.isFinite(poolMax)) {
    return CONNECTION_LIMITS.defaultPoolMax;
  }
  const rounded = Math.floor(poolMax);
  if (rounded < CONNECTION_LIMITS.minPoolMax) {
    return CONNECTION_LIMITS.minPoolMax;
  }
  if (rounded > CONNECTION_LIMITS.maxPoolMax) {
    return CONNECTION_LIMITS.maxPoolMax;
  }
  return rounded;
}

/**
 * Computes a deterministic SHA-256 fingerprint over all structured connection
 * metadata and secret material so any config or password change rotates the pool.
 */
export function buildPoolFingerprint(
  dialect: DataSourceDialect,
  config: DialectConnectionConfig,
): string {
  const payload = JSON.stringify([
    dialect,
    config.host.trim().toLowerCase(),
    config.port,
    config.database,
    config.defaultSchema ?? null,
    config.username,
    config.password ?? null,
    config.tlsEnabled,
    config.tlsAllowSelfSigned,
    config.connectTimeoutMs,
    normalizePoolMax(config.poolMax),
  ]);
  return createHash('sha256').update(payload, 'utf8').digest('hex');
}

function poolCacheKey(
  dataSourceId: string,
  dialect: DataSourceDialect,
  fingerprint: string,
): string {
  return JSON.stringify([dataSourceId, dialect, fingerprint]);
}

@Injectable()
export class ExternalPoolManagerService implements OnModuleDestroy, OnApplicationShutdown {
  private readonly pools = new Map<string, PoolEntry>();
  private readonly pendingPools = new Map<string, PendingPool>();
  private nextGeneration = 0;
  private shuttingDown = false;

  constructor(private readonly dialectRegistry: DialectRegistryService) {}

  async acquirePool(
    dataSourceId: string,
    dialect: DataSourceDialect,
    config: DialectConnectionConfig,
    fingerprintOverride?: string,
  ): Promise<unknown> {
    if (this.shuttingDown) {
      throw new DialectExecutionError(
        'CONNECTION_FAILED',
        'External connection pool manager is shutting down',
        dialect,
        'acquirePool',
      );
    }

    const adapter = this.dialectRegistry.getAdapter(dialect);
    if (!adapter || !adapter.createPool) {
      throw new DialectExecutionError(
        'DRIVER_UNAVAILABLE',
        `No pool adapter registered for dialect: ${dialect}`,
        dialect,
        'acquirePool',
      );
    }

    const normalizedConfig: DialectConnectionConfig = {
      ...config,
      poolMax: normalizePoolMax(config.poolMax),
    };
    const fingerprint = fingerprintOverride ?? buildPoolFingerprint(dialect, normalizedConfig);
    const key = poolCacheKey(dataSourceId, dialect, fingerprint);

    const existing = this.pools.get(key);
    if (existing) {
      return existing.pool;
    }

    let pending = this.pendingPools.get(key);
    if (!pending || pending.retiredReason) {
      const started: PendingPool = {
        dataSourceId,
        dialect,
        fingerprint,
        generation: ++this.nextGeneration,
        promise: Promise.resolve().then(() =>
          this.createPoolEntry(
            key,
            dataSourceId,
            dialect,
            fingerprint,
            normalizedConfig,
            adapter,
            started,
          ),
        ),
      };
      pending = started;
      this.pendingPools.set(key, pending);
    }

    const entry = await pending.promise;
    return entry.pool;
  }

  async withPool<T>(
    dataSourceId: string,
    dialect: DataSourceDialect,
    config: DialectConnectionConfig,
    fn: (pool: unknown, adapter: DialectAdapter) => Promise<T>,
    fingerprintOverride?: string,
  ): Promise<T> {
    const adapter = this.dialectRegistry.getAdapter(dialect);
    if (!adapter) {
      throw new DialectExecutionError(
        'DRIVER_UNAVAILABLE',
        `No adapter registered for dialect: ${dialect}`,
        dialect,
        'withPool',
      );
    }
    const pool = await this.acquirePool(dataSourceId, dialect, config, fingerprintOverride);
    return fn(pool, adapter);
  }

  /**
   * Immediately evicts and drains all pools belonging to the given Data Source
   * (called on disable, delete, or explicit invalidation).
   */
  async invalidateDataSource(dataSourceId: string): Promise<void> {
    const staleEntries: PoolEntry[] = [];
    for (const [key, entry] of this.pools.entries()) {
      if (entry.dataSourceId === dataSourceId) {
        this.pools.delete(key);
        staleEntries.push(entry);
      }
    }

    this.retirePending(
      (candidate) => candidate.dataSourceId === dataSourceId,
      'Pool generation retired because data source was invalidated',
    );

    await Promise.all(staleEntries.map((entry) => this.closePoolSafely(entry)));
  }

  getActivePoolCount(dataSourceId?: string): number {
    if (dataSourceId === undefined) {
      return this.pools.size;
    }
    let count = 0;
    for (const entry of this.pools.values()) {
      if (entry.dataSourceId === dataSourceId) {
        count += 1;
      }
    }
    return count;
  }

  async onModuleDestroy(): Promise<void> {
    await this.shutdown();
  }

  async onApplicationShutdown(): Promise<void> {
    await this.shutdown();
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    const entries = Array.from(this.pools.values());
    this.pools.clear();
    const pending = this.retirePending(
      () => true,
      'Pool generation retired because manager shut down',
    );
    await Promise.all([
      ...entries.map((entry) => this.closePoolSafely(entry)),
      ...pending.map((candidate) => candidate.promise.catch(() => undefined)),
    ]);
  }

  private async createPoolEntry(
    key: string,
    dataSourceId: string,
    dialect: DataSourceDialect,
    fingerprint: string,
    config: DialectConnectionConfig,
    adapter: DialectAdapter,
    pending: PendingPool,
  ): Promise<PoolEntry> {
    try {
      await this.closeStaleGenerations(dataSourceId, dialect, fingerprint, pending);
      this.assertPendingActive(dialect, pending);

      const pool = await adapter.createPool!(config);
      const entry: PoolEntry = {
        dataSourceId,
        dialect,
        fingerprint,
        adapter,
        pool,
      };

      if (pending.retiredReason || this.shuttingDown) {
        await this.closePoolSafely(entry);
        this.assertPendingActive(dialect, pending);
      }

      this.pools.set(key, entry);
      return entry;
    } finally {
      if (this.pendingPools.get(key) === pending) {
        this.pendingPools.delete(key);
      }
    }
  }

  private async closeStaleGenerations(
    dataSourceId: string,
    dialect: DataSourceDialect,
    fingerprint: string,
    current: PendingPool,
  ): Promise<void> {
    const staleEntries: PoolEntry[] = [];
    for (const [key, entry] of this.pools.entries()) {
      if (
        entry.dataSourceId === dataSourceId &&
        entry.dialect === dialect &&
        entry.fingerprint !== fingerprint
      ) {
        this.pools.delete(key);
        staleEntries.push(entry);
      }
    }

    this.retirePending(
      (candidate) =>
        candidate !== current &&
        candidate.dataSourceId === dataSourceId &&
        candidate.dialect === dialect &&
        candidate.fingerprint !== fingerprint &&
        candidate.generation < current.generation,
      'Pool generation retired by config or secret fingerprint change',
    );

    await Promise.all(staleEntries.map((entry) => this.closePoolSafely(entry)));
  }

  private retirePending(
    predicate: (candidate: PendingPool) => boolean,
    reason: string,
  ): PendingPool[] {
    const matched: PendingPool[] = [];
    for (const candidate of this.pendingPools.values()) {
      if (predicate(candidate)) {
        candidate.retiredReason ??= reason;
        matched.push(candidate);
      }
    }
    return matched;
  }

  private assertPendingActive(dialect: DataSourceDialect, pending: PendingPool): void {
    if (pending.retiredReason) {
      throw new DialectExecutionError('CONNECTION_FAILED', pending.retiredReason, dialect, 'createPool');
    }
    if (this.shuttingDown) {
      throw new DialectExecutionError(
        'CONNECTION_FAILED',
        'External connection pool manager is shutting down',
        dialect,
        'createPool',
      );
    }
  }

  private async closePoolSafely(entry: PoolEntry): Promise<void> {
    if (!entry.adapter.closePool) {
      return;
    }
    await entry.adapter.closePool(entry.pool).catch(() => undefined);
  }
}
