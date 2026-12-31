import {
  DataSourceSummarySchema,
  type ConnectionVerificationStatus,
  type DataSourceDialect,
  type DataSourceEgressPolicy,
  type DataSourceStatus,
  type DataSourceSummary,
  type DialectErrorCode,
  type DialectUnavailableReasonCode,
} from '@abi/shared';

export interface DataSourceSummarySource {
  readonly id: string;
  readonly name: string;
  readonly dialect: DataSourceDialect;
  readonly status: DataSourceStatus;
  readonly isDemo: boolean;
  readonly egressPolicy: DataSourceEgressPolicy;
  readonly allowExport: boolean;
  readonly host: string;
  readonly port: number;
  readonly databaseName: string;
  readonly defaultSchema: string | null;
  readonly username: string;
  readonly tlsEnabled: boolean;
  readonly tlsAllowSelfSigned: boolean;
  readonly connectTimeoutMs: number;
  readonly poolMax: number;
  readonly readOnlyVerified: boolean;
  readonly connectionVerificationStatus: ConnectionVerificationStatus;
  readonly lastTestedAt: Date | string | null;
  readonly lastTestServerVersion: string | null;
  readonly lastTestErrorCode: DialectErrorCode | null;
  readonly lastSyncedAt: Date | string | null;
  readonly configVersion: number;
  readonly createdAt: Date | string;
  readonly updatedAt: Date | string;
}

export interface DataSourceSummaryContext {
  readonly hasPassword: boolean;
  readonly canManage: boolean;
  readonly canUse: boolean;
  readonly dialectAvailable: boolean;
  readonly dialectUnavailableReasonCode: DialectUnavailableReasonCode | null;
}

function toIsoOrNull(value: Date | string | null): string | null {
  if (value === null) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

/**
 * Single non-sensitive projection for Data Source list and detail responses.
 * Uses explicit allow-listed fields and validates via strict Zod schema so
 * plaintext secrets or ciphertexts can never be emitted.
 */
export function toDataSourceSummary(
  source: DataSourceSummarySource,
  context: DataSourceSummaryContext,
): DataSourceSummary {
  return DataSourceSummarySchema.parse({
    id: source.id,
    name: source.name,
    dialect: source.dialect,
    status: source.status,
    isDemo: source.isDemo,
    egressPolicy: source.egressPolicy,
    allowExport: source.allowExport,
    connectionConfig: {
      host: source.host,
      port: source.port,
      database: source.databaseName,
      defaultSchema: source.defaultSchema,
      username: source.username,
      tlsEnabled: source.tlsEnabled,
      tlsAllowSelfSigned: source.tlsAllowSelfSigned,
      connectTimeoutMs: source.connectTimeoutMs,
      poolMax: source.poolMax,
    },
    hasPassword: context.hasPassword,
    readOnlyVerified: source.readOnlyVerified,
    connectionVerificationStatus: source.connectionVerificationStatus,
    lastTestedAt: toIsoOrNull(source.lastTestedAt),
    lastTestServerVersion: source.lastTestServerVersion,
    lastTestErrorCode: source.lastTestErrorCode,
    lastSyncedAt: toIsoOrNull(source.lastSyncedAt),
    configVersion: source.configVersion,
    canManage: context.canManage,
    canUse: context.canUse,
    dialectAvailable: context.dialectAvailable,
    dialectUnavailableReasonCode: context.dialectUnavailableReasonCode,
    createdAt: source.createdAt instanceof Date ? source.createdAt.toISOString() : new Date(source.createdAt).toISOString(),
    updatedAt: source.updatedAt instanceof Date ? source.updatedAt.toISOString() : new Date(source.updatedAt).toISOString(),
  });
}
