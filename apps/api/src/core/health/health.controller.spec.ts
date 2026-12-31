import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HttpStatus } from '@nestjs/common';
import type { Response } from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../config/app-config.js';
import type { PlatformDatabaseService } from '../database/platform-database.service.js';
import { HealthController } from './health.controller.js';

function createConfig(storagePath: string, overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    nodeEnv: 'test',
    port: 3400,
    host: '127.0.0.1',
    platformDbUrl: 'postgresql://abi_app:pw@127.0.0.1:55401/abi',
    platformDbPoolMax: 5,
    jwtSecret: 'x'.repeat(32),
    dataSourceSecretKey: Buffer.alloc(32, 1).toString('base64'),
    bootstrapAdminToken: null,
    accessTokenTtlSeconds: 900,
    authRateLimitEnabled: true,
    authRateLimitWindowSeconds: 300,
    authRateLimitMaxAttempts: 10,
    storagePath,
    sandboxStatus: 'placeholder',
    modelConfigured: false,
    ...overrides,
  };
}

describe('HealthController', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'abi-health-test-'));
    tempDirs.push(dir);
    return dir;
  }

  it('stays ok when model is not configured and sandbox is a placeholder', async () => {
    const db = { ping: vi.fn().mockResolvedValue({ ok: true, majorVersion: 18 }) } as unknown as PlatformDatabaseService;
    const status = vi.fn();
    const controller = new HealthController(db, createConfig(makeTempDir()));

    const result = await controller.check({ status } as unknown as Response);
    expect(result.status).toBe('ok');
    expect(result.checks.model.status).toBe('not_configured');
    expect(result.checks.sandbox.status).toBe('placeholder');
    expect(status).not.toHaveBeenCalled();
  });

  it('returns 503 degraded when database ping fails', async () => {
    const db = { ping: vi.fn().mockResolvedValue({ ok: false, majorVersion: null }) } as unknown as PlatformDatabaseService;
    const status = vi.fn();
    const controller = new HealthController(db, createConfig(makeTempDir()));

    const result = await controller.check({ status } as unknown as Response);
    expect(result.status).toBe('degraded');
    expect(result.checks.database.status).toBe('failed');
    expect(status).toHaveBeenCalledWith(HttpStatus.SERVICE_UNAVAILABLE);
  });

  it('returns 503 degraded when storage path is not usable', async () => {
    const dir = makeTempDir();
    const filePath = join(dir, 'not-a-directory');
    writeFileSync(filePath, 'x');
    const db = { ping: vi.fn().mockResolvedValue({ ok: true, majorVersion: 18 }) } as unknown as PlatformDatabaseService;
    const status = vi.fn();
    const controller = new HealthController(db, createConfig(filePath));

    const result = await controller.check({ status } as unknown as Response);
    expect(result.status).toBe('degraded');
    expect(result.checks.storage.status).toBe('failed');
    expect(status).toHaveBeenCalledWith(HttpStatus.SERVICE_UNAVAILABLE);
  });
});
