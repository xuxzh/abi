import { describe, expect, it } from 'vitest';
import type { AppConfig } from '../../core/config/app-config.js';
import { DialectRegistryService, type DriverResolver } from './dialect-registry.service.js';

function makeConfig(dmdbModulePath: string | null = null): AppConfig {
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
    dmdbModulePath,
  };
}

describe('DialectRegistryService', () => {
  it('truthfully reports four dialects using the runtime driver resolver', async () => {
    const resolver: DriverResolver = async (specifier) => {
      if (specifier === 'pg' || specifier === 'mysql2/promise') {
        return { ok: true };
      }
      return { ok: false, reasonCode: 'DRIVER_NOT_INSTALLED' };
    };

    const registry = new DialectRegistryService(makeConfig(), [], resolver);
    const list = await registry.listCapabilities();

    expect(list.map((d) => d.dialect)).toEqual(['postgresql', 'mysql', 'mssql', 'dmdb']);

    const pg = list.find((d) => d.dialect === 'postgresql')!;
    expect(pg.available).toBe(true);
    expect(pg.supports.serverSideCancel).toBe(true);
    expect(pg.supports.exactDecimals).toBe(true);

    const mysql = list.find((d) => d.dialect === 'mysql')!;
    expect(mysql.available).toBe(true);

    const mssql = list.find((d) => d.dialect === 'mssql')!;
    expect(mssql.available).toBe(false);
    expect(mssql.reasonCode).toBe('DRIVER_NOT_INSTALLED');
    expect(mssql.reasonMessageKey).toBe('dialect.reason.DRIVER_NOT_INSTALLED');

    const dmdb = list.find((d) => d.dialect === 'dmdb')!;
    expect(dmdb.available).toBe(false);
    expect(dmdb.reasonCode).toBe('DRIVER_NOT_INSTALLED');
    expect(dmdb.reasonMessageKey).toBe('dialect.reason.DRIVER_NOT_INSTALLED');
    expect(dmdb.supports.serverSideCancel).toBe(false);
    expect(dmdb.defaultSchema).toBeNull();
  });

  it('prefers DMDB_MODULE_PATH when probing DM8 driver availability', async () => {
    const seenSpecifiers: string[] = [];
    const resolver: DriverResolver = async (specifier) => {
      seenSpecifiers.push(specifier);
      if (specifier === '/opt/vendor/dmdb/index.js') {
        return { ok: true };
      }
      return { ok: false, reasonCode: 'DRIVER_NOT_INSTALLED' };
    };

    const registry = new DialectRegistryService(
      makeConfig('/opt/vendor/dmdb/index.js'),
      [],
      resolver,
    );
    const dmdb = await registry.getCapabilities('dmdb');
    expect(dmdb.available).toBe(true);
    expect(seenSpecifiers).toContain('/opt/vendor/dmdb/index.js');
  });

  it('uses registered adapter capabilities when a concrete adapter is supplied', async () => {
    const registry = new DialectRegistryService(makeConfig(), [
      {
        dialect: 'postgresql',
        async getCapabilities() {
          return {
            dialect: 'postgresql',
            available: true,
            driverPackage: 'pg',
            supportedVersions: ['18'],
            defaultPort: 5432,
            defaultSchema: 'public',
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
      },
    ]);

    const pg = await registry.getCapabilities('postgresql');
    expect(pg.available).toBe(true);
    expect(pg.supportedVersions).toEqual(['18']);
    expect(registry.getAdapter('postgresql')).toBeDefined();
    expect(registry.getAdapter('mysql')).toBeUndefined();
  });
});
