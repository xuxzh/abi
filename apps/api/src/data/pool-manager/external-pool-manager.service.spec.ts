import type { DataSourceDialect } from '@abi/shared';
import { describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../../core/config/app-config.js';
import type { DialectAdapter, DialectConnectionConfig } from '../dialects/dialect-adapter.js';
import { DialectRegistryService } from '../dialects/dialect-registry.service.js';
import {
  ExternalPoolManagerService,
  buildPoolFingerprint,
} from './external-pool-manager.service.js';

function makeConfig(): AppConfig {
  return {
    nodeEnv: 'test',
    port: 3400,
    host: '127.0.0.1',
    platformDbUrl: 'postgresql://abi_app:pw@127.0.0.1:5432/abi_test',
    platformDbPoolMax: 4,
    jwtSecret: 'x'.repeat(32),
    dataSourceSecretKey: Buffer.alloc(32, 1).toString('base64'),
    bootstrapAdminToken: null,
    accessTokenTtlSeconds: 900,
    authRateLimitEnabled: false,
    authRateLimitWindowSeconds: 300,
    authRateLimitMaxAttempts: 10,
    storagePath: './storage',
    sandboxStatus: 'placeholder',
    modelConfigured: false,
    dmdbModulePath: null,
  };
}

function connConfig(overrides: Partial<DialectConnectionConfig> = {}): DialectConnectionConfig {
  return {
    host: '10.0.0.10',
    port: 5432,
    database: 'analytics',
    defaultSchema: 'public',
    username: 'abi_ro',
    password: 'secret-password-1',
    tlsEnabled: false,
    tlsAllowSelfSigned: false,
    connectTimeoutMs: 5_000,
    poolMax: 5,
    ...overrides,
  };
}

function createFakeAdapter(dialect: DataSourceDialect = 'postgresql') {
  let seq = 0;
  const created: Array<{ id: number; config: DialectConnectionConfig }> = [];
  const closed: number[] = [];
  let createImpl: ((config: DialectConnectionConfig) => Promise<{ id: number }>) | undefined;

  const adapter: DialectAdapter = {
    dialect,
    getCapabilities() {
      return {
        dialect,
        available: true,
        driverPackage: dialect === 'postgresql' ? 'pg' : 'mysql2/promise',
        supportedVersions: [],
        defaultPort: dialect === 'postgresql' ? 5432 : 3306,
        defaultSchema: dialect === 'postgresql' ? 'public' : null,
        supports: {
          connect: true,
          schemaIntrospection: true,
          controlledQuery: true,
          namedParameters: true,
          transactionReadOnly: true,
          serverSideCancel: true,
          exactDecimals: true,
        },
      };
    },
    async createPool(config) {
      if (createImpl) {
        const pool = await createImpl(config);
        created.push({ id: pool.id, config });
        return pool;
      }
      const id = ++seq;
      created.push({ id, config });
      return { id };
    },
    async closePool(pool) {
      closed.push((pool as { id: number }).id);
    },
  };

  return {
    adapter,
    created,
    closed,
    setCreateImpl(fn: (config: DialectConnectionConfig) => Promise<{ id: number }>) {
      createImpl = fn;
    },
  };
}

describe('ExternalPoolManagerService', () => {
  it('produces distinct fingerprints when config or password changes', () => {
    const base = connConfig();
    const fp1 = buildPoolFingerprint('postgresql', base);
    const fp2 = buildPoolFingerprint('postgresql', connConfig({ password: 'secret-password-2' }));
    const fp3 = buildPoolFingerprint('postgresql', connConfig({ host: '10.0.0.11' }));
    const fp4 = buildPoolFingerprint('postgresql', connConfig({ poolMax: 8 }));
    const fp5 = buildPoolFingerprint('postgresql', connConfig({ tlsEnabled: true }));

    expect(new Set([fp1, fp2, fp3, fp4, fp5]).size).toBe(5);
    expect(fp1).toMatch(/^[0-9a-f]{64}$/);
  });

  it('deduplicates concurrent pool creation and clamps poolMax to [1, 20]', async () => {
    const fake = createFakeAdapter('postgresql');
    const registry = new DialectRegistryService(makeConfig(), [fake.adapter]);
    const manager = new ExternalPoolManagerService(registry);

    let resolveCreate!: (pool: { id: number }) => void;
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    fake.setCreateImpl(
      () => {
        markStarted();
        return new Promise((resolve) => {
          resolveCreate = resolve;
        });
      },
    );

    const cfg = connConfig({ poolMax: 99 });
    const p1 = manager.acquirePool('ds-1', 'postgresql', cfg);
    const p2 = manager.acquirePool('ds-1', 'postgresql', cfg);

    await started;
    resolveCreate({ id: 1 });

    const [pool1, pool2] = await Promise.all([p1, p2]);
    expect(pool1).toBe(pool2);
    expect(fake.created).toHaveLength(1);
    expect(fake.created[0]!.config.poolMax).toBe(20);
  });

  it('retires and drains the old pool immediately when config or password changes', async () => {
    const fake = createFakeAdapter('postgresql');
    const registry = new DialectRegistryService(makeConfig(), [fake.adapter]);
    const manager = new ExternalPoolManagerService(registry);

    const pool1 = await manager.acquirePool('ds-1', 'postgresql', connConfig());
    const pool2 = await manager.acquirePool(
      'ds-1',
      'postgresql',
      connConfig({ password: 'rotated-password' }),
    );

    expect(pool1).not.toBe(pool2);
    expect(fake.closed).toEqual([(pool1 as { id: number }).id]);
  });

  it('closes a retired pending pool created in flight after invalidation or rotation', async () => {
    const fake = createFakeAdapter('postgresql');
    const registry = new DialectRegistryService(makeConfig(), [fake.adapter]);
    const manager = new ExternalPoolManagerService(registry);

    let call = 0;
    let releaseFirst!: (pool: { id: number }) => void;
    let markFirstStarted!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      markFirstStarted = resolve;
    });
    fake.setCreateImpl(() => {
      call += 1;
      if (call === 1) {
        markFirstStarted();
        return new Promise((resolve) => {
          releaseFirst = resolve;
        });
      }
      return Promise.resolve({ id: 2 });
    });

    const stalePromise = manager.acquirePool('ds-1', 'postgresql', connConfig());
    await firstStarted;

    const freshPool = await manager.acquirePool(
      'ds-1',
      'postgresql',
      connConfig({ password: 'new-password' }),
    );
    expect((freshPool as { id: number }).id).toBe(2);

    releaseFirst({ id: 1 });
    await expect(stalePromise).rejects.toThrow();
    expect(fake.closed).toContain(1);
    expect(fake.closed).not.toContain(2);
  });

  it('invalidates a single data source and drains all pools on shutdown', async () => {
    const fake = createFakeAdapter('postgresql');
    const registry = new DialectRegistryService(makeConfig(), [fake.adapter]);
    const manager = new ExternalPoolManagerService(registry);

    const p1 = (await manager.acquirePool('ds-1', 'postgresql', connConfig())) as { id: number };
    const p2 = (await manager.acquirePool('ds-2', 'postgresql', connConfig())) as { id: number };

    await manager.invalidateDataSource('ds-1');
    expect(fake.closed).toEqual([p1.id]);

    const closeSpy = vi.spyOn(fake.adapter, 'closePool');
    await manager.onApplicationShutdown();
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(fake.closed).toEqual([p1.id, p2.id]);

    await expect(manager.acquirePool('ds-2', 'postgresql', connConfig())).rejects.toThrow();
  });
});
