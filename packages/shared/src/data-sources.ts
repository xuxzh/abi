import { z } from 'zod';
import { PaginationQuerySchema, paginatedResponseSchema } from './http.js';

export const DATA_SOURCE_DIALECTS = ['postgresql', 'mysql', 'mssql', 'dmdb'] as const;
export const DataSourceDialectSchema = z.enum(DATA_SOURCE_DIALECTS);
export type DataSourceDialect = z.infer<typeof DataSourceDialectSchema>;

export const DataSourceStatusSchema = z.enum(['active', 'disabled']);
export type DataSourceStatus = z.infer<typeof DataSourceStatusSchema>;

export const DATA_SOURCE_EGRESS_POLICIES = [
  'metadata_only',
  'controlled_aggregate',
  'controlled_detail',
] as const;
export const DataSourceEgressPolicySchema = z.enum(DATA_SOURCE_EGRESS_POLICIES);
export type DataSourceEgressPolicy = z.infer<typeof DataSourceEgressPolicySchema>;
export const DEFAULT_DATA_SOURCE_EGRESS_POLICY: DataSourceEgressPolicy = 'controlled_aggregate';

export const COLUMN_EGRESS_MODES = ['inherit', 'masked', 'block_egress'] as const;
export const ColumnEgressModeSchema = z.enum(COLUMN_EGRESS_MODES);
export type ColumnEgressMode = z.infer<typeof ColumnEgressModeSchema>;

export const COLUMN_MASKING_RULES = ['partial_mask', 'hash', 'redact'] as const;
export const ColumnMaskingRuleSchema = z.enum(COLUMN_MASKING_RULES);
export type ColumnMaskingRule = z.infer<typeof ColumnMaskingRuleSchema>;
export const DEFAULT_COLUMN_MASKING_RULE: ColumnMaskingRule = 'partial_mask';

export type ColumnEgressValidationResult =
  | {
      readonly ok: true;
      readonly egressMode: ColumnEgressMode;
      readonly maskingRule: ColumnMaskingRule | null;
    }
  | {
      readonly ok: false;
      readonly reason: 'cannot_relax_metadata_only' | 'masking_rule_not_allowed';
    };

/**
 * Validates that a column-level egress override strictly tightens (and never relaxes)
 * the data source's egress policy ceiling, and that masking rules are only set for `masked`.
 */
export function validateColumnEgressTightening(
  dataSourcePolicy: DataSourceEgressPolicy,
  egressMode: ColumnEgressMode,
  maskingRule: ColumnMaskingRule | null | undefined,
): ColumnEgressValidationResult {
  if (dataSourcePolicy === 'metadata_only' && egressMode === 'masked') {
    return { ok: false, reason: 'cannot_relax_metadata_only' };
  }
  if (egressMode !== 'masked') {
    if (maskingRule !== null && maskingRule !== undefined) {
      return { ok: false, reason: 'masking_rule_not_allowed' };
    }
    return { ok: true, egressMode, maskingRule: null };
  }
  return {
    ok: true,
    egressMode: 'masked',
    maskingRule: maskingRule ?? DEFAULT_COLUMN_MASKING_RULE,
  };
}

/**
 * Resolves the effective column egress behavior under the current data source ceiling.
 * Even if a column was previously configured as `masked`, switching the source to
 * `metadata_only` always clamps the effective behavior to `block_egress`.
 */
export function resolveEffectiveColumnEgress(
  dataSourcePolicy: DataSourceEgressPolicy,
  egressMode: ColumnEgressMode,
  maskingRule: ColumnMaskingRule | null | undefined,
): {
  readonly effectiveMode: ColumnEgressMode;
  readonly maskingRule: ColumnMaskingRule | null;
} {
  if (dataSourcePolicy === 'metadata_only' || egressMode === 'block_egress') {
    return { effectiveMode: 'block_egress', maskingRule: null };
  }
  if (egressMode === 'masked') {
    return {
      effectiveMode: 'masked',
      maskingRule: maskingRule ?? DEFAULT_COLUMN_MASKING_RULE,
    };
  }
  return { effectiveMode: 'inherit', maskingRule: null };
}

export const DataSourceSecretKindSchema = z.enum(['database_password', 'tls_private_key']);
export type DataSourceSecretKind = z.infer<typeof DataSourceSecretKindSchema>;

export const ConnectionVerificationStatusSchema = z.enum(['unverified', 'verified', 'failed']);
export type ConnectionVerificationStatus = z.infer<typeof ConnectionVerificationStatusSchema>;

export const DialectUnavailableReasonCodeSchema = z.enum([
  'DRIVER_NOT_INSTALLED',
  'DRIVER_LOAD_FAILED',
  'DISABLED_BY_CONFIG',
]);
export type DialectUnavailableReasonCode = z.infer<typeof DialectUnavailableReasonCodeSchema>;

export const DIALECT_ERROR_CODES = [
  'CONNECTION_FAILED',
  'TLS_FAILED',
  'TIMEOUT',
  'AUTH_FAILED',
  'PERMISSION_DENIED',
  'DATABASE_NOT_FOUND',
  'DRIVER_UNAVAILABLE',
  'CAPABILITY_NOT_SUPPORTED',
  'READ_ONLY_VIOLATION',
  'SCOPE_VIOLATION',
  'QUERY_CANCELLED',
  'CONCURRENCY_LIMITED',
  'QUERY_FAILED',
] as const;
export const DialectErrorCodeSchema = z.enum(DIALECT_ERROR_CODES);
export type DialectErrorCode = z.infer<typeof DialectErrorCodeSchema>;

export const CONNECTION_LIMITS = {
  defaultConnectTimeoutMs: 10_000,
  minConnectTimeoutMs: 1_000,
  maxConnectTimeoutMs: 30_000,
  defaultPoolMax: 5,
  minPoolMax: 1,
  maxPoolMax: 20,
  defaultMaxRows: 1_000,
  minMaxRows: 1,
  maxMaxRows: 5_000,
  defaultTimeoutMs: 30_000,
  minTimeoutMs: 1_000,
  maxTimeoutMs: 60_000,
} as const;

export const DEFAULT_DIALECT_PORTS: Readonly<Record<DataSourceDialect, number>> = {
  postgresql: 5432,
  mysql: 3306,
  mssql: 1433,
  dmdb: 5236,
};

/**
 * Default schema when none is explicitly provided for a dialect:
 * - PostgreSQL: `public`
 * - MySQL: identical to target database name
 * - SQL Server: `dbo`
 * - DM8: `null` (must be explicitly provided)
 */
export function defaultDialectSchema(dialect: DataSourceDialect, database: string): string | null {
  if (dialect === 'mysql') return database;
  if (dialect === 'mssql') return 'dbo';
  if (dialect === 'postgresql') return 'public';
  return null;
}

export const DialectSupportMatrixSchema = z
  .object({
    connect: z.boolean(),
    schemaIntrospection: z.boolean(),
    controlledQuery: z.boolean(),
    namedParameters: z.boolean(),
    transactionReadOnly: z.boolean(),
    serverSideCancel: z.boolean(),
    exactDecimals: z.boolean(),
  })
  .strict();
export type DialectSupportMatrix = z.infer<typeof DialectSupportMatrixSchema>;

export const DialectCapabilitiesSchema = z
  .object({
    dialect: DataSourceDialectSchema,
    available: z.boolean(),
    reasonCode: DialectUnavailableReasonCodeSchema.optional(),
    reasonMessageKey: z.string().min(1).optional(),
    driverPackage: z.string().min(1).optional(),
    supportedVersions: z.array(z.string().min(1)),
    defaultPort: z.number().int().min(1).max(65535),
    defaultSchema: z.string().min(1).nullable(),
    supports: DialectSupportMatrixSchema,
  })
  .strict();
export type DialectCapabilities = z.infer<typeof DialectCapabilitiesSchema>;

export const DialectListResponseSchema = z
  .object({
    dialects: z.array(DialectCapabilitiesSchema),
  })
  .strict();
export type DialectListResponse = z.infer<typeof DialectListResponseSchema>;

export const LOGICAL_COLUMN_TYPES = [
  'string',
  'integer',
  'bigint',
  'decimal',
  'float',
  'boolean',
  'date',
  'datetime',
  'time',
  'binary',
  'json',
  'uuid',
  'unknown',
] as const;
export const LogicalColumnTypeSchema = z.enum(LOGICAL_COLUMN_TYPES);
export type LogicalColumnType = z.infer<typeof LogicalColumnTypeSchema>;

export const DIALECT_NATIVE_TYPE_MAPPINGS: Readonly<
  Record<DataSourceDialect, Readonly<Record<string, LogicalColumnType>>>
> = {
  postgresql: {
    smallint: 'integer',
    int2: 'integer',
    smallserial: 'integer',
    integer: 'integer',
    int: 'integer',
    int4: 'integer',
    serial: 'integer',
    bigint: 'bigint',
    int8: 'bigint',
    bigserial: 'bigint',
    numeric: 'decimal',
    decimal: 'decimal',
    money: 'decimal',
    real: 'float',
    float4: 'float',
    double: 'float',
    float8: 'float',
    boolean: 'boolean',
    bool: 'boolean',
    date: 'date',
    time: 'time',
    timetz: 'time',
    timestamp: 'datetime',
    timestamptz: 'datetime',
    char: 'string',
    character: 'string',
    varchar: 'string',
    text: 'string',
    uuid: 'uuid',
    json: 'json',
    jsonb: 'json',
    bytea: 'binary',
  },
  mysql: {
    tinyint: 'integer',
    smallint: 'integer',
    mediumint: 'integer',
    int: 'integer',
    integer: 'integer',
    bigint: 'bigint',
    decimal: 'decimal',
    dec: 'decimal',
    numeric: 'decimal',
    float: 'float',
    double: 'float',
    real: 'float',
    boolean: 'boolean',
    bool: 'boolean',
    date: 'date',
    time: 'time',
    datetime: 'datetime',
    timestamp: 'datetime',
    char: 'string',
    varchar: 'string',
    text: 'string',
    tinytext: 'string',
    mediumtext: 'string',
    longtext: 'string',
    enum: 'string',
    set: 'string',
    json: 'json',
    binary: 'binary',
    varbinary: 'binary',
    tinyblob: 'binary',
    blob: 'binary',
    mediumblob: 'binary',
    longblob: 'binary',
  },
  mssql: {
    tinyint: 'integer',
    smallint: 'integer',
    int: 'integer',
    bigint: 'bigint',
    decimal: 'decimal',
    numeric: 'decimal',
    money: 'decimal',
    smallmoney: 'decimal',
    float: 'float',
    real: 'float',
    bit: 'boolean',
    date: 'date',
    time: 'time',
    datetime: 'datetime',
    datetime2: 'datetime',
    smalldatetime: 'datetime',
    datetimeoffset: 'datetime',
    char: 'string',
    nchar: 'string',
    varchar: 'string',
    nvarchar: 'string',
    text: 'string',
    ntext: 'string',
    xml: 'string',
    uniqueidentifier: 'uuid',
    binary: 'binary',
    varbinary: 'binary',
    image: 'binary',
  },
  dmdb: {
    tinyint: 'integer',
    smallint: 'integer',
    int: 'integer',
    integer: 'integer',
    bigint: 'bigint',
    decimal: 'decimal',
    dec: 'decimal',
    numeric: 'decimal',
    number: 'decimal',
    float: 'float',
    double: 'float',
    real: 'float',
    bit: 'boolean',
    boolean: 'boolean',
    date: 'date',
    time: 'time',
    datetime: 'datetime',
    timestamp: 'datetime',
    char: 'string',
    varchar: 'string',
    varchar2: 'string',
    nchar: 'string',
    nvarchar: 'string',
    nvarchar2: 'string',
    text: 'string',
    clob: 'string',
    uniqueidentifier: 'uuid',
    binary: 'binary',
    varbinary: 'binary',
    blob: 'binary',
  },
};

export function nativeTypeName(nativeType: string): string {
  return nativeType.trim().toLowerCase().split(/[ (]/)[0] ?? '';
}

export function mapDialectNativeType(
  dialect: DataSourceDialect,
  dataType: string,
  nativeType?: string,
): LogicalColumnType {
  const logicalName = nativeTypeName(dataType);
  const physicalName = (nativeType ?? dataType).toLowerCase().trim();
  if (dialect === 'mysql') {
    if (/^(?:tinyint|bit)\s*\(\s*1\s*\)/i.test(physicalName)) {
      return 'boolean';
    }
    if (logicalName === 'bit') {
      return 'binary';
    }
  }
  return DIALECT_NATIVE_TYPE_MAPPINGS[dialect][logicalName] ?? 'unknown';
}

export function isExactDecimalLogicalType(type: LogicalColumnType): boolean {
  return type === 'decimal' || type === 'bigint';
}

export const FORBIDDEN_CONNECTION_CONFIG_KEYS: ReadonlySet<string> = new Set([
  'password',
  'passwd',
  'pwd',
  'token',
  'secret',
  'connectionstring',
  'privatekey',
  'apikey',
  'accesskey',
  'credential',
  'credentials',
  'authorization',
  'dsn',
  'url',
  'uri',
]);

function normalizeConfigKey(key: string): string {
  return key.trim().toLowerCase().replaceAll(/[\s_-]/g, '');
}

export function isForbiddenConnectionConfigKey(key: string): boolean {
  return FORBIDDEN_CONNECTION_CONFIG_KEYS.has(normalizeConfigKey(key));
}

export function findForbiddenConnectionConfigKeys(
  value: unknown,
  path: Array<string | number> = [],
): Array<Array<string | number>> {
  const found: Array<Array<string | number>> = [];
  if (!value || typeof value !== 'object') {
    return found;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      found.push(...findForbiddenConnectionConfigKeys(value[i], [...path, i]));
    }
    return found;
  }
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    const nextPath = [...path, key];
    if (isForbiddenConnectionConfigKey(key)) {
      found.push(nextPath);
    }
    found.push(...findForbiddenConnectionConfigKeys(nested, nextPath));
  }
  return found;
}

// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_REGEX = /[\u0000-\u001F\u007F]/;

const SafeHostSchema = z
  .string()
  .trim()
  .min(1)
  .max(253)
  .superRefine((host, ctx) => {
    if (
      CONTROL_CHAR_REGEX.test(host) ||
      host.includes('://') ||
      /[\s;?#@/\\]/.test(host)
    ) {
      ctx.addIssue({
        code: 'custom',
        message: 'host must be a plain hostname or IP address without URL scheme or query parameters',
      });
    }
  });

const SafeDatabaseNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .superRefine((database, ctx) => {
    if (
      CONTROL_CHAR_REGEX.test(database) ||
      database.includes('://') ||
      /[;?#]/.test(database)
    ) {
      ctx.addIssue({
        code: 'custom',
        message: 'database name must not contain control characters or query delimiters',
      });
    }
  });

const SafeSchemaNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .superRefine((schema, ctx) => {
    if (CONTROL_CHAR_REGEX.test(schema) || /[;?#]/.test(schema)) {
      ctx.addIssue({
        code: 'custom',
        message: 'defaultSchema must not contain control characters or query delimiters',
      });
    }
  });

const SafeUsernameSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .superRefine((username, ctx) => {
    if (CONTROL_CHAR_REGEX.test(username) || /[;?]/.test(username)) {
      ctx.addIssue({
        code: 'custom',
        message: 'username must not contain control characters or injection delimiters',
      });
    }
  });

const ALLOWED_CONNECTION_CONFIG_KEYS = new Set([
  'host',
  'port',
  'database',
  'defaultSchema',
  'username',
  'tlsEnabled',
  'tlsAllowSelfSigned',
  'connectTimeoutMs',
  'poolMax',
]);

export const StructuredConnectionConfigSchema = z
  .object({
    host: SafeHostSchema,
    port: z.coerce.number().int().min(1).max(65535),
    database: SafeDatabaseNameSchema,
    defaultSchema: SafeSchemaNameSchema.nullable().optional(),
    username: SafeUsernameSchema,
    tlsEnabled: z.boolean().default(false),
    tlsAllowSelfSigned: z.boolean().default(false),
    connectTimeoutMs: z.coerce
      .number()
      .int()
      .min(CONNECTION_LIMITS.minConnectTimeoutMs)
      .max(CONNECTION_LIMITS.maxConnectTimeoutMs)
      .default(CONNECTION_LIMITS.defaultConnectTimeoutMs),
    poolMax: z.coerce
      .number()
      .int()
      .min(CONNECTION_LIMITS.minPoolMax)
      .max(CONNECTION_LIMITS.maxPoolMax)
      .default(CONNECTION_LIMITS.defaultPoolMax),
  })
  .catchall(z.unknown())
  .superRefine((value, ctx) => {
    const forbiddenPaths = findForbiddenConnectionConfigKeys(value);
    for (const path of forbiddenPaths) {
      const key = String(path[path.length - 1]);
      ctx.addIssue({
        code: 'custom',
        path,
        message: `${key} is not allowed in structured connectionConfig`,
      });
    }
    const forbiddenRoots = new Set(
      forbiddenPaths.map((path) => String(path[0])),
    );
    for (const key of Object.keys(value)) {
      if (!ALLOWED_CONNECTION_CONFIG_KEYS.has(key) && !forbiddenRoots.has(key)) {
        ctx.addIssue({
          code: 'custom',
          path: [key],
          message: `Unrecognized connectionConfig field "${key}"`,
        });
      }
    }
  });
export type StructuredConnectionConfig = z.infer<typeof StructuredConnectionConfigSchema>;

export const DataSourcePasswordSchema = z.string().min(1).max(512);

export const CreateDataSourceRequestSchema = z
  .object({
    name: z.string().trim().min(1).max(128),
    dialect: DataSourceDialectSchema,
    connectionConfig: StructuredConnectionConfigSchema,
    password: DataSourcePasswordSchema.optional(),
    egressPolicy: DataSourceEgressPolicySchema.optional(),
    allowExport: z.boolean().optional(),
  })
  .strict();
export type CreateDataSourceRequest = z.infer<typeof CreateDataSourceRequestSchema>;

export const UpdateDataSourceRequestSchema = z
  .object({
    name: z.string().trim().min(1).max(128).optional(),
    connectionConfig: StructuredConnectionConfigSchema.optional(),
    /** Write-only: omit or leave undefined to preserve the existing encrypted password. */
    password: DataSourcePasswordSchema.optional(),
    egressPolicy: DataSourceEgressPolicySchema.optional(),
    allowExport: z.boolean().optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (
      value.name === undefined &&
      value.connectionConfig === undefined &&
      value.password === undefined &&
      value.egressPolicy === undefined &&
      value.allowExport === undefined
    ) {
      ctx.addIssue({
        code: 'custom',
        message: 'At least one field must be provided for update',
      });
    }
  });
export type UpdateDataSourceRequest = z.infer<typeof UpdateDataSourceRequestSchema>;

export const TestDataSourceConnectionRequestSchema = z
  .object({
    dataSourceId: z.string().uuid().optional(),
    dialect: DataSourceDialectSchema,
    connectionConfig: StructuredConnectionConfigSchema,
    password: DataSourcePasswordSchema.optional(),
  })
  .strict();
export type TestDataSourceConnectionRequest = z.infer<typeof TestDataSourceConnectionRequestSchema>;

export const TestDataSourceConnectionResponseSchema = z
  .object({
    ok: z.boolean(),
    dialect: DataSourceDialectSchema,
    durationMs: z.number().int().min(0),
    serverVersion: z.string().nullable(),
    errorCode: DialectErrorCodeSchema.nullable(),
    errorMessage: z.string().nullable(),
  })
  .strict();
export type TestDataSourceConnectionResponse = z.infer<
  typeof TestDataSourceConnectionResponseSchema
>;

/**
 * Strictly non-sensitive summary projection for Data Source list and detail responses.
 * Never exposes plaintext password, ciphertext, IV, auth tag, or raw connection URL.
 */
export const DataSourceSummarySchema = z
  .object({
    id: z.string().uuid(),
    name: z.string().min(1),
    dialect: DataSourceDialectSchema,
    status: DataSourceStatusSchema,
    isDemo: z.boolean(),
    egressPolicy: DataSourceEgressPolicySchema,
    allowExport: z.boolean(),
    connectionConfig: z
      .object({
        host: z.string().min(1),
        port: z.number().int().min(1).max(65535),
        database: z.string().min(1),
        defaultSchema: z.string().min(1).nullable(),
        username: z.string().min(1),
        tlsEnabled: z.boolean(),
        tlsAllowSelfSigned: z.boolean(),
        connectTimeoutMs: z.number().int().min(1),
        poolMax: z.number().int().min(1),
      })
      .strict(),
    hasPassword: z.boolean(),
    readOnlyVerified: z.boolean(),
    connectionVerificationStatus: ConnectionVerificationStatusSchema,
    lastTestedAt: z.string().nullable(),
    lastTestServerVersion: z.string().nullable(),
    lastTestErrorCode: DialectErrorCodeSchema.nullable(),
    lastSyncedAt: z.string().nullable(),
    configVersion: z.number().int().min(1),
    canManage: z.boolean(),
    canUse: z.boolean(),
    dialectAvailable: z.boolean(),
    dialectUnavailableReasonCode: DialectUnavailableReasonCodeSchema.nullable(),
    createdAt: z.string(),
    updatedAt: z.string(),
  })
  .strict();
export type DataSourceSummary = z.infer<typeof DataSourceSummarySchema>;

export const DataSourceListQuerySchema = PaginationQuerySchema.extend({
  dialect: DataSourceDialectSchema.optional(),
  status: DataSourceStatusSchema.optional(),
  isDemo: z
    .preprocess((value) => {
      if (value === 'true') return true;
      if (value === 'false') return false;
      return value;
    }, z.boolean())
    .optional(),
  search: z.string().trim().max(128).optional(),
}).strict();
export type DataSourceListQuery = z.infer<typeof DataSourceListQuerySchema>;

export const DataSourceListResponseSchema = paginatedResponseSchema(DataSourceSummarySchema);
export type DataSourceListResponse = z.infer<typeof DataSourceListResponseSchema>;

export const DemoSourceProvisionResponseSchema = z
  .object({
    dataSource: DataSourceSummarySchema,
    created: z.boolean(),
    rebuilt: z.boolean(),
    tableCount: z.number().int().min(0),
    approvedColumnCount: z.number().int().min(0),
    excludedSensitiveColumnCount: z.number().int().min(0),
  })
  .strict();
export type DemoSourceProvisionResponse = z.infer<typeof DemoSourceProvisionResponseSchema>;

export const DemoSourceRemoveResponseSchema = z
  .object({
    removed: z.boolean(),
    dataSourceId: z.string().uuid().nullable(),
    revokedGrantCount: z.number().int().min(0),
    tablesDropped: z.number().int().min(0),
  })
  .strict();
export type DemoSourceRemoveResponse = z.infer<typeof DemoSourceRemoveResponseSchema>;
