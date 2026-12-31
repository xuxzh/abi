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
    expect(config.bootstrapAdminToken).toBeNull();
    expect(config.modelSecretKey).toBeNull();
    expect(config.accessTokenTtlSeconds).toBe(900);
    expect(config.authRateLimitEnabled).toBe(true);
    expect(config.authRateLimitWindowSeconds).toBe(300);
    expect(config.authRateLimitMaxAttempts).toBe(10);
  });

  it('loads BOOTSTRAP_ADMIN_TOKEN(_FILE), ACCESS_TOKEN_TTL_SECONDS, and rate limit settings without echoing secrets on error', () => {
    const dir = mkdtempSync(join(tmpdir(), 'abi-config-bootstrap-'));
    tempDirs.push(dir);
    const bootstrapFile = join(dir, 'bootstrap_admin_token');
    const tokenValue = 'a'.repeat(64);
    writeFileSync(bootstrapFile, `${tokenValue}\n`);

    const config = loadAppConfig(
      baseEnv({
        BOOTSTRAP_ADMIN_TOKEN_FILE: bootstrapFile,
        ACCESS_TOKEN_TTL_SECONDS: '600',
        AUTH_RATE_LIMIT_ENABLED: 'false',
        AUTH_RATE_LIMIT_WINDOW_SECONDS: '120',
        AUTH_RATE_LIMIT_MAX_ATTEMPTS: '5',
      }),
    );
    expect(config.bootstrapAdminToken).toBe(tokenValue);
    expect(config.accessTokenTtlSeconds).toBe(600);
    expect(config.authRateLimitEnabled).toBe(false);
    expect(config.authRateLimitWindowSeconds).toBe(120);
    expect(config.authRateLimitMaxAttempts).toBe(5);

    expect(() =>
      loadAppConfig(baseEnv({ BOOTSTRAP_ADMIN_TOKEN: 'too-short-tok' })),
    ).toThrowError(/BOOTSTRAP_ADMIN_TOKEN/);
    expect(() =>
      loadAppConfig(baseEnv({ BOOTSTRAP_ADMIN_TOKEN: 'too-short-tok' })),
    ).not.toThrowError(/too-short-tok/);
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

  it('fails closed on missing secrets, weak JWT secret, invalid key, or non-PostgreSQL URL without echoing values', () => {
    expect(() => loadAppConfig(baseEnv({ JWT_SECRET: 'short-secret-value' }))).toThrowError(
      /JWT_SECRET/,
    );
    expect(() => loadAppConfig(baseEnv({ JWT_SECRET: 'short-secret-value' }))).not.toThrowError(
      /short-secret-value/,
    );
    expect(() => loadAppConfig(baseEnv({ DATA_SOURCE_SECRET_KEY: 'not-base64-key' }))).toThrowError(
      /DATA_SOURCE_SECRET_KEY/,
    );
    expect(() =>
      loadAppConfig(baseEnv({ PLATFORM_DB_URL: 'dm://sysdba:supersecret@127.0.0.1:5236/abi' })),
    ).toThrowError(/postgresql/);
    expect(() =>
      loadAppConfig(baseEnv({ PLATFORM_DB_URL: 'dm://sysdba:supersecret@127.0.0.1:5236/abi' })),
    ).not.toThrowError(/supersecret/);
    expect(() => loadDatabaseConfig({})).toThrowError(/platform database configuration/);
  });

  it('rejects external platform database hosts and query overrides in production', () => {
    expect(() =>
      loadAppConfig(
        baseEnv({
          NODE_ENV: 'production',
          PLATFORM_DB_URL: 'postgresql://abi_app:pw@db.external.example.com:5432/abi',
        }),
      ),
    ).toThrowError(/embedded PostgreSQL instance/);
    expect(() =>
      loadAppConfig(
        baseEnv({
          NODE_ENV: 'production',
          PLATFORM_DB_URL: 'postgresql://abi_app:pw@postgres:5432/abi?host=db.external.example.com',
        }),
      ),
    ).toThrowError(/query parameter/);
    expect(() =>
      loadAppConfig(
        baseEnv({
          NODE_ENV: 'production',
          PLATFORM_DB_URL: 'postgresql://abi_app:pw@postgres:5432/abi?hostaddr=10.0.0.1',
        }),
      ),
    ).toThrowError(/query parameter/);
    expect(() =>
      loadAppConfig(
        baseEnv({
          NODE_ENV: 'production',
          PLATFORM_DB_URL: undefined,
          POSTGRES_HOST: 'db.external.example.com',
          POSTGRES_DB: 'abi',
          POSTGRES_USER: 'abi_app',
          POSTGRES_PASSWORD: 'pw',
        }),
      ),
    ).toThrowError(/embedded PostgreSQL instance/);
    expect(() =>
      loadDatabaseConfig({
        NODE_ENV: 'production',
        PLATFORM_DB_URL: 'postgresql://abi_app:pw@10.0.0.5:5432/abi',
      }),
    ).toThrowError(/embedded PostgreSQL instance/);
  });

  it('ignores empty POSTGRES_PASSWORD when PLATFORM_DB_URL is provided', () => {
    const config = loadAppConfig(baseEnv({ POSTGRES_PASSWORD: '' }));
    expect(new URL(config.platformDbUrl).hostname).toBe('127.0.0.1');
  });

  it('rejects empty or missing *_FILE secrets, invalid POSTGRES_PORT, and invalid MODEL_CONFIGURED', () => {
    const dir = mkdtempSync(join(tmpdir(), 'abi-config-err-'));
    tempDirs.push(dir);
    const emptyFile = join(dir, 'empty');
    writeFileSync(emptyFile, '   \n');

    expect(() => loadAppConfig(baseEnv({ JWT_SECRET_FILE: emptyFile }))).toThrowError(/empty/);
    expect(() => loadAppConfig(baseEnv({ JWT_SECRET_FILE: join(dir, 'missing') }))).toThrowError(
      /Failed to read secret file/,
    );
    expect(() =>
      loadAppConfig(
        baseEnv({
          PLATFORM_DB_URL: undefined,
          POSTGRES_HOST: 'postgres',
          POSTGRES_PORT: 'not-a-port',
          POSTGRES_DB: 'abi',
          POSTGRES_USER: 'abi_app',
          POSTGRES_PASSWORD: 'pw',
        }),
      ),
    ).toThrowError(/POSTGRES_PORT/);
    expect(() => loadAppConfig(baseEnv({ MODEL_CONFIGURED: 'yes' }))).toThrowError(
      /MODEL_CONFIGURED/,
    );
  });

  it('loads optional MODEL_SECRET_KEY(_FILE) and rejects invalid values without echoing secrets', () => {
    const dir = mkdtempSync(join(tmpdir(), 'abi-config-model-key-'));
    tempDirs.push(dir);
    const modelKey = Buffer.alloc(32, 9).toString('base64');
    const modelKeyFile = join(dir, 'model_secret_key');
    writeFileSync(modelKeyFile, `${modelKey}\n`);

    const fromEnv = loadAppConfig(baseEnv({ MODEL_SECRET_KEY: modelKey }));
    expect(fromEnv.modelSecretKey).toBe(modelKey);

    const fromFile = loadAppConfig(baseEnv({ MODEL_SECRET_KEY_FILE: modelKeyFile }));
    expect(fromFile.modelSecretKey).toBe(modelKey);

    expect(() =>
      loadAppConfig(baseEnv({ MODEL_SECRET_KEY: 'invalid-secret-key-do-not-echo' })),
    ).toThrowError(/MODEL_SECRET_KEY/);
    expect(() =>
      loadAppConfig(baseEnv({ MODEL_SECRET_KEY: 'invalid-secret-key-do-not-echo' })),
    ).not.toThrowError(/invalid-secret-key-do-not-echo/);
  });

  it('loads optional isolated Demo DB credentials via env vars or *_FILE and fails closed on partial config without echoing secrets', () => {
    const defaultCfg = loadAppConfig(baseEnv());
    expect(defaultCfg.demoDb).toBeNull();

    const dir = mkdtempSync(join(tmpdir(), 'abi-config-demo-'));
    tempDirs.push(dir);
    const ownerPwFile = join(dir, 'demo_owner_password');
    const roPwFile = join(dir, 'demo_ro_password');
    writeFileSync(ownerPwFile, 'owner-secret-value!\n');
    writeFileSync(roPwFile, 'ro-secret-value!\n');

    const cfg = loadAppConfig(
      baseEnv({
        DEMO_DB_HOST: 'postgres',
        DEMO_DB_PORT: '5432',
        DEMO_DB_NAME: 'abi_demo',
        DEMO_OWNER_USER: 'abi_demo_owner',
        DEMO_OWNER_PASSWORD_FILE: ownerPwFile,
        DEMO_RO_USER: 'abi_demo_ro',
        DEMO_RO_PASSWORD_FILE: roPwFile,
      }),
    );
    expect(cfg.demoDb).toEqual({
      host: 'postgres',
      port: 5432,
      database: 'abi_demo',
      ownerUser: 'abi_demo_owner',
      ownerPassword: 'owner-secret-value!',
      roUser: 'abi_demo_ro',
      roPassword: 'ro-secret-value!',
    });

    expect(() =>
      loadAppConfig(
        baseEnv({
          DEMO_DB_HOST: 'postgres',
          DEMO_OWNER_PASSWORD: 'do-not-echo-this-password',
        }),
      ),
    ).toThrowError(/DEMO_DB/);
    expect(() =>
      loadAppConfig(
        baseEnv({
          DEMO_DB_HOST: 'postgres',
          DEMO_OWNER_PASSWORD: 'do-not-echo-this-password',
        }),
      ),
    ).not.toThrowError(/do-not-echo-this-password/);

    expect(() =>
      loadAppConfig(
        baseEnv({
          DEMO_DB_HOST: 'postgres',
          DEMO_DB_PORT: '99999',
          DEMO_DB_NAME: 'abi_demo',
          DEMO_OWNER_USER: 'abi_demo_owner',
          DEMO_OWNER_PASSWORD: 'pw1',
          DEMO_RO_USER: 'abi_demo_ro',
          DEMO_RO_PASSWORD: 'pw2',
        }),
      ),
    ).toThrowError(/DEMO_DB_PORT/);
  });
});
