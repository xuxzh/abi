import { BadRequestException } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import type { AppConfig } from '../core/config/app-config.js';
import {
  ConnectionSecurityGuardService,
  classifyIpAddress,
  type DnsLookup,
} from './connection-security-guard.service.js';

function makeConfig(
  nodeEnv: 'development' | 'test' | 'production',
  platformDbUrl: string = 'postgresql://abi_app:pw@postgres:5432/abi',
): AppConfig {
  return {
    nodeEnv,
    port: 3400,
    host: '127.0.0.1',
    platformDbUrl,
    platformDbPoolMax: 10,
    jwtSecret: 'x'.repeat(32),
    dataSourceSecretKey: Buffer.alloc(32, 1).toString('base64'),
    bootstrapAdminToken: null,
    accessTokenTtlSeconds: 900,
    authRateLimitEnabled: true,
    authRateLimitWindowSeconds: 300,
    authRateLimitMaxAttempts: 10,
    storagePath: './storage',
    sandboxStatus: 'placeholder',
    modelConfigured: false,
  };
}

function fakeDns(map: Record<string, Array<{ address: string; family: 4 | 6 }>>): DnsLookup {
  return async (hostname: string) => {
    const entry = map[hostname.toLowerCase()];
    if (!entry) {
      throw new Error(`ENOTFOUND ${hostname}`);
    }
    return entry;
  };
}

function expectMessageKey(error: unknown, expectedKey: string): void {
  expect(error).toBeInstanceOf(BadRequestException);
  const response = (error as BadRequestException).getResponse() as {
    errorCode?: string;
    messageKey?: string;
  };
  expect(response.errorCode).toBe('VALIDATION_ERROR');
  expect(response.messageKey).toBe(expectedKey);
}

describe('ConnectionSecurityGuardService (DnsLookup seam)', () => {
  it('classifies IPv4, IPv6, and IPv4-mapped IPv6 addresses accurately', () => {
    expect(classifyIpAddress('10.10.2.30')).toBe('allowed');
    expect(classifyIpAddress('172.16.0.10')).toBe('allowed');
    expect(classifyIpAddress('192.168.100.20')).toBe('allowed');
    expect(classifyIpAddress('172.32.0.1')).toBe('allowed');
    expect(classifyIpAddress('fd00::10')).toBe('allowed');

    expect(classifyIpAddress('127.0.0.1')).toBe('loopback');
    expect(classifyIpAddress('127.255.255.1')).toBe('loopback');
    expect(classifyIpAddress('::1')).toBe('loopback');
    expect(classifyIpAddress('::ffff:127.0.0.1')).toBe('loopback');

    expect(classifyIpAddress('169.254.169.254')).toBe('blocked');
    expect(classifyIpAddress('169.254.170.2')).toBe('blocked');
    expect(classifyIpAddress('::ffff:169.254.169.254')).toBe('blocked');
    expect(classifyIpAddress('fe80::1')).toBe('blocked');
    expect(classifyIpAddress('febf::1')).toBe('blocked');
    expect(classifyIpAddress('0.0.0.0')).toBe('blocked');
    expect(classifyIpAddress('0.1.2.3')).toBe('blocked');
    expect(classifyIpAddress('::')).toBe('blocked');
    expect(classifyIpAddress('224.0.0.1')).toBe('blocked');
    expect(classifyIpAddress('239.255.255.250')).toBe('blocked');
    expect(classifyIpAddress('255.255.255.255')).toBe('blocked');
    expect(classifyIpAddress('ff02::1')).toBe('blocked');
  });

  it('always blocks cloud metadata, link-local, unspecified, and multicast targets in all environments', async () => {
    const dns = fakeDns({
      'metadata.internal': [{ address: '169.254.169.254', family: 4 }],
      'linklocal.internal': [{ address: 'fe80::1', family: 6 }],
    });
    const guard = new ConnectionSecurityGuardService(makeConfig('development'), dns);

    for (const host of ['169.254.169.254', '0.0.0.0', '::', '224.0.0.1', 'ff02::1', 'metadata.internal', 'linklocal.internal']) {
      await expect(
        guard.validateTarget({ host, port: 5432, database: 'biz', username: 'ro' }),
      ).rejects.toSatisfy((err: unknown) => {
        expectMessageKey(err, 'dataSource.hostBlocked');
        return true;
      });
    }
  });

  it('blocks DNS Rebinding when any resolved record points to a blocked address', async () => {
    const dns = fakeDns({
      'rebind.corp.local': [
        { address: '10.10.0.25', family: 4 },
        { address: '169.254.169.254', family: 4 },
      ],
    });
    const guard = new ConnectionSecurityGuardService(makeConfig('production'), dns);

    await expect(
      guard.validateTarget({
        host: 'rebind.corp.local',
        port: 5432,
        database: 'analytics',
        username: 'ro',
      }),
    ).rejects.toSatisfy((err: unknown) => {
      expectMessageKey(err, 'dataSource.hostBlocked');
      return true;
    });
  });

  it('always blocks connecting directly to the ABI platform database (by hostname or resolved IP)', async () => {
    const dns = fakeDns({
      postgres: [{ address: '172.28.0.10', family: 4 }],
      'alias-to-platform.internal': [{ address: '172.28.0.10', family: 4 }],
    });
    const guard = new ConnectionSecurityGuardService(
      makeConfig('production', 'postgresql://abi_app:pw@postgres:5432/abi'),
      dns,
    );

    // Exact hostname + port + db
    await expect(
      guard.validateTarget({ host: 'postgres', port: 5432, database: 'abi', username: 'abi_app' }),
    ).rejects.toSatisfy((err: unknown) => {
      expectMessageKey(err, 'dataSource.selfConnectBlocked');
      return true;
    });

    // Different DNS alias resolving to same IP + port + db
    await expect(
      guard.validateTarget({
        host: 'alias-to-platform.internal',
        port: 5432,
        database: 'ABI',
        username: 'ro',
      }),
    ).rejects.toSatisfy((err: unknown) => {
      expectMessageKey(err, 'dataSource.selfConnectBlocked');
      return true;
    });

    // Same host & port, DIFFERENT database (e.g. abi_demo) MUST be allowed
    const allowedDemo = await guard.validateTarget({
      host: 'postgres',
      port: 5432,
      database: 'abi_demo',
      username: 'abi_demo_ro',
    });
    expect(allowedDemo.resolvedAddresses).toEqual([{ address: '172.28.0.10', family: 4 }]);
  });

  it('blocks loopback in production but allows it in development and test (when not platform DB)', async () => {
    const dns = fakeDns({
      localhost: [{ address: '127.0.0.1', family: 4 }],
      'loopback.corp.local': [{ address: '::1', family: 6 }],
    });

    const prodGuard = new ConnectionSecurityGuardService(makeConfig('production'), dns);
    for (const host of ['127.0.0.1', '::1', 'localhost', 'loopback.corp.local', '::ffff:127.0.0.1']) {
      await expect(
        prodGuard.validateTarget({ host, port: 5432, database: 'biz', username: 'ro' }),
      ).rejects.toSatisfy((err: unknown) => {
        expectMessageKey(err, 'dataSource.loopbackBlocked');
        return true;
      });
    }

    const devGuard = new ConnectionSecurityGuardService(
      makeConfig('development', 'postgresql://abi_dev:pw@127.0.0.1:55400/abi_dev'),
      dns,
    );
    const devResult = await devGuard.validateTarget({
      host: '127.0.0.1',
      port: 55401,
      database: 'biz_test',
      username: 'ro',
    });
    expect(devResult.resolvedAddresses).toEqual([{ address: '127.0.0.1', family: 4 }]);

    // Dev still blocks exact platform DB self-connect on 127.0.0.1:55400/abi_dev
    await expect(
      devGuard.validateTarget({
        host: '127.0.0.1',
        port: 55400,
        database: 'abi_dev',
        username: 'abi_dev',
      }),
    ).rejects.toSatisfy((err: unknown) => {
      expectMessageKey(err, 'dataSource.selfConnectBlocked');
      return true;
    });
  });

  it('allows enterprise RFC1918 private network addresses in production', async () => {
    const dns = fakeDns({
      'warehouse.internal': [{ address: '10.20.30.40', family: 4 }],
      'erp.corp.local': [{ address: '192.168.12.8', family: 4 }],
      'crm.corp.local': [{ address: '172.20.5.9', family: 4 }],
    });
    const prodGuard = new ConnectionSecurityGuardService(makeConfig('production'), dns);

    for (const host of ['warehouse.internal', 'erp.corp.local', 'crm.corp.local', '10.1.2.3']) {
      const result = await prodGuard.validateTarget({
        host,
        port: 3306,
        database: 'biz_db',
        username: 'readonly_user',
      });
      expect(result.resolvedAddresses.length).toBeGreaterThan(0);
    }
  });

  it('rejects raw URLs, control chars, and injection delimiters before DNS lookup', async () => {
    let dnsCalls = 0;
    const dns: DnsLookup = async () => {
      dnsCalls += 1;
      return [{ address: '10.0.0.1', family: 4 }];
    };
    const guard = new ConnectionSecurityGuardService(makeConfig('production'), dns);

    for (const bad of [
      { host: 'mysql://root:pw@10.0.0.1/db', port: 3306, database: 'db', username: 'ro' },
      { host: '10.0.0.1?allowLoadLocalInfile=true', port: 3306, database: 'db', username: 'ro' },
      { host: '10.0.0.1', port: 3306, database: 'db;multipleStatements=true', username: 'ro' },
      { host: '10.0.0.1', port: 3306, database: 'db', username: 'ro\u0000admin' },
    ]) {
      await expect(guard.validateTarget(bad)).rejects.toSatisfy((err: unknown) => {
        expectMessageKey(err, 'dataSource.invalidConnectionConfig');
        return true;
      });
    }
    expect(dnsCalls).toBe(0);
  });
});
