export {
  AnyPermissionGuard,
  REQUIRED_ANY_PERMISSIONS_META_KEY,
  RequireAnyPermission,
} from './any-permission.guard.js';
export {
  ConnectionSecurityGuardService,
  DNS_LOOKUP,
  assertSafeConnectionFields,
  classifyIpAddress,
  defaultDnsLookup,
  type ConnectionTargetInput,
  type DnsLookup,
  type DnsLookupAddress,
  type IpClassification,
  type ValidatedConnectionTarget,
} from './connection-security-guard.service.js';
export {
  DATA_SOURCE_SECRET_ALGORITHM,
  DATA_SOURCE_SECRET_KEY_VERSION,
  DataSourceSecretDecryptionError,
  buildSecretAad,
  decryptDataSourceSecret,
  encryptDataSourceSecret,
  type DataSourceSecretContext,
  type EncryptedDataSourceSecret,
} from './data-source-secret.crypto.js';
export { DataSourceSecretService } from './data-source-secret.service.js';
export {
  toDataSourceSummary,
  type DataSourceSummaryContext,
  type DataSourceSummarySource,
} from './data-source-summary.projection.js';
export { DataModule } from './data.module.js';
export { DataSourcesController } from './data-sources.controller.js';
export {
  DIALECT_ADAPTERS,
  type DialectAdapter,
  type DialectConnectionConfig,
  type DialectIntrospectResult,
  type DialectQueryInput,
  type DialectQueryResult,
  type DialectTestResult,
} from './dialects/dialect-adapter.js';
export {
  DRIVER_RESOLVER,
  DialectRegistryService,
  defaultDriverResolver,
  type DriverProbeResult,
  type DriverResolver,
} from './dialects/dialect-registry.service.js';
