import { readFileSync } from 'node:fs';
import { z } from 'zod';

const BASE64_32_BYTES_LABEL = 'must be a base64-encoded 32-byte key';
const BUILTIN_PRODUCTION_DB_HOSTS = new Set(['postgres']);

function readEnvOrFile(
  env: NodeJS.ProcessEnv,
  key: string,
  fileKey: string = `${key}_FILE`,
): string | undefined {
  const filePath = env[fileKey]?.trim();
  if (filePath) {
    let content: string;
    try {
      content = readFileSync(filePath, 'utf8').trim();
    } catch {
      throw new Error(`Failed to read secret file referenced by ${fileKey}`);
    }
    if (content.length === 0) {
      throw new Error(`Secret file referenced by ${fileKey} is empty`);
    }
    return content;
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

const BooleanFlagSchema = z
  .preprocess((value) => {
    if (value === undefined || typeof value === 'boolean') return value;
    if (typeof value === 'string') {
      const normalized = value.trim().toLowerCase();
      if (normalized === '') return undefined;
      if (normalized === 'true') return true;
      if (normalized === 'false') return false;
    }
    return value;
  }, z.boolean())
  .default(false);

const NodeEnvSchema = z.enum(['development', 'test', 'production']).default('development');
const PortSchema = z.coerce.number().int().min(1).max(65535);
const PoolMaxSchema = z.coerce.number().int().min(1).max(100).default(10);

function validateProductionBuiltinDbHost(
  nodeEnv: 'development' | 'test' | 'production',
  dbUrl: string,
): string | undefined {
  if (nodeEnv !== 'production') return undefined;
  const parsed = new URL(dbUrl);
  for (const key of parsed.searchParams.keys()) {
    const lower = key.toLowerCase();
    if (lower === 'host' || lower === 'hostaddr') {
      return `production platform database URL must not set "${key}" query parameter`;
    }
  }
  if (!BUILTIN_PRODUCTION_DB_HOSTS.has(parsed.hostname.toLowerCase())) {
    return 'production platform database must use the embedded PostgreSQL instance';
  }
  return undefined;
}

const RawConfigSchema = z
  .object({
    NODE_ENV: NodeEnvSchema,
    PORT: PortSchema.default(3400),
    HOST: z.string().min(1).default('127.0.0.1'),
    PLATFORM_DB_URL: PostgresUrlSchema,
    PLATFORM_DB_POOL_MAX: PoolMaxSchema,
    JWT_SECRET: z.string().min(32, 'must be at least 32 characters'),
    DATA_SOURCE_SECRET_KEY: Base64Key32Schema,
    STORAGE_PATH: z.string().min(1).default('./storage'),
    SANDBOX_STATUS: z.enum(['placeholder', 'ok']).default('placeholder'),
    MODEL_CONFIGURED: BooleanFlagSchema,
  })
  .strict()
  .superRefine((data, ctx) => {
    const hostError = validateProductionBuiltinDbHost(data.NODE_ENV, data.PLATFORM_DB_URL);
    if (hostError) {
      ctx.addIssue({
        code: 'custom',
        path: ['PLATFORM_DB_URL'],
        message: hostError,
      });
    }
  });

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

function parsePostgresPort(raw: string | undefined): string {
  const trimmed = raw?.trim();
  if (!trimmed) return '5432';
  const parsed = /^\d+$/.test(trimmed) ? PortSchema.safeParse(trimmed) : { success: false as const };
  if (!parsed.success) {
    throw new Error('Invalid platform database configuration: POSTGRES_PORT must be an integer between 1 and 65535');
  }
  return String(parsed.data);
}

function resolvePlatformDbUrl(env: NodeJS.ProcessEnv): string | undefined {
  const host = env.POSTGRES_HOST?.trim();
  const db = env.POSTGRES_DB?.trim();
  const user = env.POSTGRES_USER?.trim();
  const hasPasswordInput =
    Boolean(env.POSTGRES_PASSWORD_FILE?.trim()) || Boolean(env.POSTGRES_PASSWORD?.trim());
  const hasAnyDiscrete = Boolean(host || db || user || env.POSTGRES_PORT?.trim() || hasPasswordInput);

  if (hasAnyDiscrete) {
    const password = readEnvOrFile(env, 'POSTGRES_PASSWORD');
    if (!host || !db || !user || !password) {
      throw new Error(
        'Invalid platform database configuration: POSTGRES_HOST, POSTGRES_DB, POSTGRES_USER, and POSTGRES_PASSWORD(_FILE) must all be provided',
      );
    }
    const port = parsePostgresPort(env.POSTGRES_PORT);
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
} {
  const nodeEnvResult = NodeEnvSchema.safeParse(env.NODE_ENV);
  if (!nodeEnvResult.success) {
    throw new Error('Invalid platform database configuration: NODE_ENV is invalid');
  }

  const url = resolvePlatformDbUrl(env);
  const parsed = PostgresUrlSchema.safeParse(url);
  if (!parsed.success) {
    const summary = parsed.error.issues.map((issue) => issue.message).join('; ');
    throw new Error(`Invalid platform database configuration: ${summary}`);
  }

  const hostError = validateProductionBuiltinDbHost(nodeEnvResult.data, parsed.data);
  if (hostError) {
    throw new Error(`Invalid platform database configuration: ${hostError}`);
  }

  return {
    platformDbUrl: parsed.data,
  };
}
