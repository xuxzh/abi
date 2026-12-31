import { readFileSync } from 'node:fs';
import { z } from 'zod';

const BASE64_32_BYTES_LABEL = 'must be a base64-encoded 32-byte key';

function readEnvOrFile(
  env: NodeJS.ProcessEnv,
  key: string,
  fileKey: string = `${key}_FILE`,
): string | undefined {
  const filePath = env[fileKey]?.trim();
  if (filePath) {
    try {
      return readFileSync(filePath, 'utf8').trim();
    } catch {
      throw new Error(`Failed to read secret file referenced by ${fileKey}`);
    }
  }
  const direct = env[key];
  if (direct === undefined) return undefined;
  const trimmed = direct.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

const Base64Key32Schema = z.string().superRefine((value, ctx) => {
  const decoded = Buffer.from(value, 'base64');
  if (decoded.length !== 32 || decoded.toString('base64') !== value) {
    ctx.addIssue({ code: 'custom', message: BASE64_32_BYTES_LABEL });
  }
});

const PostgresUrlSchema = z.string().superRefine((value, ctx) => {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    ctx.addIssue({ code: 'custom', message: 'must be a valid PostgreSQL connection URL' });
    return;
  }
  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    ctx.addIssue({ code: 'custom', message: 'only postgres:// or postgresql:// URLs are supported' });
  }
});

const RawConfigSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().min(1).max(65535).default(3400),
    HOST: z.string().min(1).default('127.0.0.1'),
    PLATFORM_DB_URL: PostgresUrlSchema,
    PLATFORM_DB_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
    JWT_SECRET: z.string().min(32, 'must be at least 32 characters'),
    DATA_SOURCE_SECRET_KEY: Base64Key32Schema,
    STORAGE_PATH: z.string().min(1).default('./storage'),
    SANDBOX_STATUS: z.enum(['placeholder', 'ok']).default('placeholder'),
    MODEL_CONFIGURED: z
      .preprocess((value) => {
        if (typeof value === 'boolean') return value;
        if (typeof value === 'string') return value.trim().toLowerCase() === 'true';
        return false;
      }, z.boolean())
      .default(false),
  })
  .strict();

export interface AppConfig {
  readonly nodeEnv: 'development' | 'test' | 'production';
  readonly port: number;
  readonly host: string;
  readonly platformDbUrl: string;
  readonly platformDbPoolMax: number;
  readonly jwtSecret: string;
  readonly dataSourceSecretKey: string;
  readonly storagePath: string;
  readonly sandboxStatus: 'placeholder' | 'ok';
  readonly modelConfigured: boolean;
}

export const APP_CONFIG = Symbol('APP_CONFIG');

function resolvePlatformDbUrl(env: NodeJS.ProcessEnv): string | undefined {
  const host = env.POSTGRES_HOST?.trim();
  const db = env.POSTGRES_DB?.trim();
  const user = env.POSTGRES_USER?.trim();
  const password = readEnvOrFile(env, 'POSTGRES_PASSWORD');

  if (host && db && user && password) {
    const port = env.POSTGRES_PORT?.trim() || '5432';
    const url = new URL('postgresql://localhost');
    url.hostname = host;
    url.port = port;
    url.pathname = `/${encodeURIComponent(db)}`;
    url.username = encodeURIComponent(user);
    url.password = encodeURIComponent(password);
    return url.toString();
  }

  return readEnvOrFile(env, 'PLATFORM_DB_URL');
}

export function loadAppConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const candidate = {
    NODE_ENV: env.NODE_ENV,
    PORT: env.PORT,
    HOST: env.HOST,
    PLATFORM_DB_URL: resolvePlatformDbUrl(env),
    PLATFORM_DB_POOL_MAX: env.PLATFORM_DB_POOL_MAX,
    JWT_SECRET: readEnvOrFile(env, 'JWT_SECRET'),
    DATA_SOURCE_SECRET_KEY: readEnvOrFile(env, 'DATA_SOURCE_SECRET_KEY'),
    STORAGE_PATH: env.STORAGE_PATH,
    SANDBOX_STATUS: env.SANDBOX_STATUS,
    MODEL_CONFIGURED: env.MODEL_CONFIGURED,
  };

  const result = RawConfigSchema.safeParse(candidate);
  if (!result.success) {
    // Only emit field names and rule messages; never print raw env values or secrets.
    const summary = result.error.issues
      .map((issue) => `${issue.path.join('.') || 'config'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid ABI API configuration: ${summary}`);
  }

  return {
    nodeEnv: result.data.NODE_ENV,
    port: result.data.PORT,
    host: result.data.HOST,
    platformDbUrl: result.data.PLATFORM_DB_URL,
    platformDbPoolMax: result.data.PLATFORM_DB_POOL_MAX,
    jwtSecret: result.data.JWT_SECRET,
    dataSourceSecretKey: result.data.DATA_SOURCE_SECRET_KEY,
    storagePath: result.data.STORAGE_PATH,
    sandboxStatus: result.data.SANDBOX_STATUS,
    modelConfigured: result.data.MODEL_CONFIGURED,
  };
}

export function loadDatabaseConfig(env: NodeJS.ProcessEnv = process.env): {
  readonly platformDbUrl: string;
  readonly poolMax: number;
} {
  const url = resolvePlatformDbUrl(env);
  const parsed = PostgresUrlSchema.safeParse(url);
  if (!parsed.success) {
    const summary = parsed.error.issues.map((issue) => issue.message).join('; ');
    throw new Error(`Invalid platform database configuration: ${summary}`);
  }
  const poolMaxParsed = z.coerce.number().int().min(1).max(100).default(10).safeParse(env.PLATFORM_DB_POOL_MAX);
  return {
    platformDbUrl: parsed.data,
    poolMax: poolMaxParsed.success ? poolMaxParsed.data : 10,
  };
}
