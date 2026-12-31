import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadAppConfig, loadDatabaseConfig } from './app-config.js';

const VALID_KEY = Buffer.alloc(32, 7).toString('base64');
const VALID_JWT = 'a'.repeat(32);

function baseEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'test',
    PLATFORM_DB_URL: 'postgresql://abi_app:secret@127.0.0.1:55401/abi_test',
    JWT_SECRET: VALID_JWT,
    DATA_SOURCE_SECRET_KEY: VALID_KEY,
    ...overrides,
  };
}

describe('app-config', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('loads valid configuration with safe defaults', () => {
    const config = loadAppConfig(baseEnv());
    expect(config.port).toBe(3400);
    expect(config.host).toBe('127.0.0.1');
    expect(config.sandboxStatus).toBe('placeholder');
    expect(config.modelConfigured).toBe(false);
  });

  it('supports reading secrets from *_FILE and POSTGRES_* coordinates', () => {
    const dir = mkdtempSync(join(tmpdir(), 'abi-config-'));
    tempDirs.push(dir);
    const jwtFile = join(dir, 'jwt');
    const keyFile = join(dir, 'key');
    const pwFile = join(dir, 'pw');
    writeFileSync(jwtFile, `${VALID_JWT}\n`);
    writeFileSync(keyFile, `${VALID_KEY}\n`);
    writeFileSync(pwFile, 'p@ss:word!\n');

    const config = loadAppConfig({
      NODE_ENV: 'production',
      POSTGRES_HOST: 'postgres',
      POSTGRES_PORT: '5432',
      POSTGRES_DB: 'abi',
      POSTGRES_USER: 'abi_app',
      POSTGRES_PASSWORD_FILE: pwFile,
      JWT_SECRET_FILE: jwtFile,
      DATA_SOURCE_SECRET_KEY_FILE: keyFile,
    });

    expect(config.jwtSecret).toBe(VALID_JWT);
    expect(config.dataSourceSecretKey).toBe(VALID_KEY);
    expect(new URL(config.platformDbUrl).hostname).toBe('postgres');
    expect(new URL(config.platformDbUrl).password).toBe(encodeURIComponent('p@ss:word!'));
  });

  it('fails closed on missing secrets, weak JWT secret, or non-PostgreSQL URL without echoing values', () => {
    expect(() => loadAppConfig(baseEnv({ JWT_SECRET: 'short-secret-value' }))).toThrowError(
      /JWT_SECRET/,
    );
    expect(() => loadAppConfig(baseEnv({ JWT_SECRET: 'short-secret-value' }))).not.toThrowError(
      /short-secret-value/,
    );
    expect(() =>
      loadAppConfig(baseEnv({ PLATFORM_DB_URL: 'dm://sysdba:supersecret@127.0.0.1:5236/abi' })),
    ).toThrowError(/postgresql/);
    expect(() =>
      loadAppConfig(baseEnv({ PLATFORM_DB_URL: 'dm://sysdba:supersecret@127.0.0.1:5236/abi' })),
    ).not.toThrowError(/supersecret/);
    expect(() => loadDatabaseConfig({})).toThrowError(/platform database configuration/);
  });
});
