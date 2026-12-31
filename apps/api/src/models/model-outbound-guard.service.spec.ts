import { BadRequestException } from '@nestjs/common';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AppConfig } from '../core/config/app-config.js';
import type { DnsLookupAddress } from '../data/connection-security-guard.service.js';
import {
  ModelOutboundGuardService,
  classifyOutboundIpAddress,
} from './model-outbound-guard.service.js';
import { isPreConnectNetworkError } from './model-retry-policy.js';

function makeConfig(nodeEnv: 'development' | 'test' | 'production'): AppConfig {
  return {
    nodeEnv,
    port: 3400,
    host: '127.0.0.1',
    platformDbUrl: 'postgresql://abi_app:pw@127.0.0.1:5432/abi_test',
    platformDbPoolMax: 10,
    jwtSecret: 'a'.repeat(32),
    dataSourceSecretKey: Buffer.alloc(32, 1).toString('base64'),
    modelSecretKey: Buffer.alloc(32, 2).toString('base64'),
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

function fakeDns(map: Record<string, readonly DnsLookupAddress[]>) {
  return async (hostname: string): Promise<readonly DnsLookupAddress[]> => {
    const found = map[hostname];
    if (!found) {
      throw new Error(`ENOTFOUND ${hostname}`);
    }
    return found;
  };
}

describe('ModelOutboundGuardService', () => {
  let server: Server;
  let serverPort: number;

  beforeAll(async () => {
    server = createServer((req, res) => {
      if (req.url?.startsWith('/redirect')) {
        res.writeHead(302, { Location: 'https://evil.example.com/steal' });
        res.end();
        return;
      }
      if (req.url?.startsWith('/v1/models')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'fake-model' }] }));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
    });
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        serverPort = (server.address() as AddressInfo).port;
        resolve();
      });
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  });

  it('classifies public, private, loopback, and blocked IP addresses accurately', () => {
    expect(classifyOutboundIpAddress('93.184.216.34')).toBe('public');
    expect(classifyOutboundIpAddress('10.0.0.1')).toBe('private');
    expect(classifyOutboundIpAddress('172.16.5.4')).toBe('private');
    expect(classifyOutboundIpAddress('192.168.1.10')).toBe('private');
    expect(classifyOutboundIpAddress('fd00::1')).toBe('private');
    expect(classifyOutboundIpAddress('127.0.0.1')).toBe('loopback');
    expect(classifyOutboundIpAddress('::1')).toBe('loopback');
    expect(classifyOutboundIpAddress('::ffff:127.0.0.1')).toBe('loopback');
    expect(classifyOutboundIpAddress('::ffff:10.0.0.5')).toBe('private');
    expect(classifyOutboundIpAddress('169.254.169.254')).toBe('blocked');
    expect(classifyOutboundIpAddress('::ffff:169.254.169.254')).toBe('blocked');
    expect(classifyOutboundIpAddress('0.0.0.0')).toBe('blocked');
    expect(classifyOutboundIpAddress('224.0.0.1')).toBe('blocked');
    expect(classifyOutboundIpAddress('255.255.255.255')).toBe('blocked');
    expect(classifyOutboundIpAddress('fe80::1')).toBe('blocked');
    expect(classifyOutboundIpAddress('ff02::1')).toBe('blocked');
    expect(classifyOutboundIpAddress('::')).toBe('blocked');
  });

  it('allows public HTTPS and rejects public HTTP unconditionally', async () => {
    const guard = new ModelOutboundGuardService(
      makeConfig('production'),
      fakeDns({
        'api.example.com': [{ address: '93.184.216.34', family: 4 }],
      }),
    );

    const ok = await guard.validateTarget({
      baseUrl: 'https://api.example.com/v1',
      allowPrivateHttp: false,
    });
    expect(ok.normalizedBaseUrl).toBe('https://api.example.com/v1');
    expect(ok.pinnedAddress.address).toBe('93.184.216.34');

    await expect(
      guard.validateTarget({
        baseUrl: 'http://api.example.com/v1',
        allowPrivateHttp: true,
      }),
    ).rejects.toMatchObject({
      response: { messageKey: 'modelProvider.publicHttpBlocked' },
    });
  });

  it('requires explicit allowPrivateHttp confirmation for private HTTP targets', async () => {
    const guard = new ModelOutboundGuardService(
      makeConfig('production'),
      fakeDns({
        'vllm.internal': [{ address: '10.20.30.40', family: 4 }],
      }),
    );

    await expect(
      guard.validateTarget({
        baseUrl: 'http://vllm.internal:8000/v1',
        allowPrivateHttp: false,
      }),
    ).rejects.toMatchObject({
      response: { messageKey: 'modelProvider.privateHttpConfirmationRequired' },
    });

    const ok = await guard.validateTarget({
      baseUrl: 'http://vllm.internal:8000/v1',
      allowPrivateHttp: true,
    });
    expect(ok.isPlaintextPrivateHttp).toBe(true);
    expect(ok.pinnedAddress.address).toBe('10.20.30.40');
  });

  it('blocks loopback in production and allows confirmed loopback HTTP in test/dev', async () => {
    const prodGuard = new ModelOutboundGuardService(
      makeConfig('production'),
      fakeDns({ localhost: [{ address: '127.0.0.1', family: 4 }] }),
    );
    await expect(
      prodGuard.validateTarget({
        baseUrl: 'https://localhost:8443/v1',
        allowPrivateHttp: true,
      }),
    ).rejects.toMatchObject({
      response: { messageKey: 'modelProvider.loopbackBlocked' },
    });
    await expect(
      prodGuard.validateTarget({
        baseUrl: 'http://127.0.0.1:8000/v1',
        allowPrivateHttp: true,
      }),
    ).rejects.toMatchObject({
      response: { messageKey: 'modelProvider.loopbackBlocked' },
    });

    const testGuard = new ModelOutboundGuardService(makeConfig('test'));
    const ok = await testGuard.validateTarget({
      baseUrl: `http://127.0.0.1:${serverPort}`,
      allowPrivateHttp: true,
    });
    expect(ok.pinnedAddress.address).toBe('127.0.0.1');
  });

  it('blocks cloud metadata, link-local, and DNS resolving to any forbidden IP', async () => {
    const guard = new ModelOutboundGuardService(
      makeConfig('production'),
      fakeDns({
        'mixed.example.com': [
          { address: '93.184.216.34', family: 4 },
          { address: '169.254.169.254', family: 4 },
        ],
      }),
    );

    await expect(
      guard.validateTarget({
        baseUrl: 'https://169.254.169.254/latest/meta-data',
        allowPrivateHttp: false,
      }),
    ).rejects.toMatchObject({
      response: { messageKey: 'modelProvider.hostBlocked' },
    });

    await expect(
      guard.validateTarget({
        baseUrl: 'https://mixed.example.com/v1',
        allowPrivateHttp: false,
      }),
    ).rejects.toMatchObject({
      response: { messageKey: 'modelProvider.hostBlocked' },
    });
  });

  it('sends requests with pinned IP against a local server and rejects HTTP redirects', async () => {
    const guard = new ModelOutboundGuardService(makeConfig('test'));

    const okRes = await guard.request({
      baseUrl: `http://127.0.0.1:${serverPort}`,
      path: '/v1/models',
      method: 'GET',
      allowPrivateHttp: true,
      headers: { Authorization: 'Bearer sk-local-test' },
      timeoutMs: 3000,
    });
    expect(okRes.statusCode).toBe(200);
    expect(okRes.connectedAddress).toBe('127.0.0.1');

    await expect(
      guard.request({
        baseUrl: `http://127.0.0.1:${serverPort}`,
        path: '/redirect',
        method: 'GET',
        allowPrivateHttp: true,
        headers: { Authorization: 'Bearer sk-local-test' },
        timeoutMs: 3000,
      }),
    ).rejects.toMatchObject({
      response: { messageKey: 'modelProvider.redirectBlocked' },
    });
  });

  it('rejects non-empty query strings in createSafeFetch', async () => {
    const guard = new ModelOutboundGuardService(makeConfig('test'));
    const safeFetch = guard.createSafeFetch({
      baseUrl: `http://127.0.0.1:${serverPort}/v1`,
      allowPrivateHttp: true,
    });

    await expect(
      safeFetch(`http://127.0.0.1:${serverPort}/v1/chat/completions?api-key=leak`),
    ).rejects.toMatchObject({
      response: { messageKey: 'modelProvider.invalidBaseUrl' },
    });
  });

  it('preserves sanitized pre-connect error code in createSafeFetch without leaking host', async () => {
    // Grab an unused ephemeral port by binding and closing immediately.
    const tmp = createServer();
    await new Promise<void>((resolve) => tmp.listen(0, '127.0.0.1', resolve));
    const closedPort = (tmp.address() as AddressInfo).port;
    await new Promise<void>((resolve, reject) =>
      tmp.close((err) => (err ? reject(err) : resolve())),
    );

    const guard = new ModelOutboundGuardService(makeConfig('test'));
    const safeFetch = guard.createSafeFetch({
      baseUrl: `http://127.0.0.1:${closedPort}/v1`,
      allowPrivateHttp: true,
      timeoutMs: 2000,
    });

    let caught: unknown;
    try {
      await safeFetch(`http://127.0.0.1:${closedPort}/v1/chat/completions`, {
        method: 'POST',
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(BadRequestException);
    expect(isPreConnectNetworkError(caught)).toBe(true);
    const cause = (caught as { cause?: unknown }).cause;
    expect(cause).toEqual({ code: 'ECONNREFUSED' });
    expect(JSON.stringify((caught as BadRequestException).getResponse())).not.toContain(
      String(closedPort),
    );
  });
});
