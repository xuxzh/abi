import { HttpStatus } from '@nestjs/common';
import type { Response } from 'express';
import { describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../config/app-config.js';
import type { PlatformDatabaseService } from '../database/platform-database.service.js';
import { HealthController } from './health.controller.js';

function createConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    nodeEnv: 'test',
    port: 3400,
    host: '127.0.0.1',
    platformDbUrl: 'postgresql://abi_app:pw@127.0.0.1:55401/abi',
    platformDbPoolMax: 5,
    jwtSecret: 'x'.repeat(32),
    dataSourceSecretKey: Buffer.alloc(32, 1).toString('base64'),
    storagePath: '/tmp/abi-health-test-storage',
    sandboxStatus: 'placeholder',
    modelConfigured: false,
    ...overrides,
  };
}

describe('HealthController', () => {
  it('stays ok when model is not configured and sandbox is a placeholder', async () => {
    const db = { ping: vi.fn().mockResolvedValue({ ok: true, majorVersion: 18 }) } as unknown as PlatformDatabaseService;
    const status = vi.fn();
    const controller = new HealthController(db, createConfig());

    const result = await controller.check({ status } as unknown as Response);
    expect(result.status).toBe('ok');
    expect(result.checks.model.status).toBe('not_configured');
    expect(result.checks.sandbox.status).toBe('placeholder');
    expect(status).not.toHaveBeenCalled();
  });

  it('returns 503 degraded when database ping fails', async () => {
    const db = { ping: vi.fn().mockResolvedValue({ ok: false, majorVersion: null }) } as unknown as PlatformDatabaseService;
    const status = vi.fn();
    const controller = new HealthController(db, createConfig());

    const result = await controller.check({ status } as unknown as Response);
    expect(result.status).toBe('degraded');
    expect(result.checks.database.status).toBe('failed');
    expect(status).toHaveBeenCalledWith(HttpStatus.SERVICE_UNAVAILABLE);
  });
});
