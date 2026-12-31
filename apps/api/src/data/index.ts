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
  ControlledQueryConcurrencyService,
  DEFAULT_GLOBAL_QUERY_CONCURRENCY,
  DEFAULT_PER_USER_QUERY_CONCURRENCY,
  type ConcurrencyAcquireResult,
  type ConcurrencySnapshot,
} from './controlled-query-concurrency.service.js';
export {
  ControlledQueryService,
  MAX_AUDIT_SQL_SNIPPET_LENGTH,
  buildRedactedSqlSnippet,
  computeSqlFingerprint,
  type ControlledQueryAuditExecutionStatus,
  type ControlledQueryChannel,
  type ExecuteControlledQueryOptions,
} from './controlled-query.service.js';
export {
  validateSqlApprovedScope,
  type SqlScopeGateErrorCode,
  type SqlScopeGateResult,
  type ValidateSqlApprovedScopeInput,
} from './sql-scope-gate.js';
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
export {
  DataSourceSchemaService,
  compareApprovedScopeWithSnapshot,
  computeSchemaFingerprint,
  diffApprovedScope,
  normalizeApprovedScopeRefs,
  planApprovedScopeEgress,
  projectActiveCatalogTables,
  scopeRefKey,
  snapshotTableKey,
  validateApprovedScopeSelection,
  type ApprovedActiveCatalogProjection,
  type ApprovedScopeComparison,
  type ApprovedScopeDiff,
  type ApprovedScopeEgressPlanResult,
  type ApprovedScopeRowInput,
  type PlannedApprovedScopeAdd,
  type PlannedApprovedScopeEgressUpdate,
} from './data-source-schema.service.js';
export { DataSourceSecretService } from './data-source-secret.service.js';
export {
  toDataSourceSummary,
  type DataSourceSummaryContext,
  type DataSourceSummarySource,
} from './data-source-summary.projection.js';
export { DataModule } from './data.module.js';
export { DataSourcesController } from './data-sources.controller.js';
export {
  DataSourceRateLimitException,
  DataSourcesService,
  mapDialectExecutionErrorToHttp,
  type DeleteDataSourceResponse,
} from './data-sources.service.js';
export {
  DEMO_SOURCE_EXCLUDED_SENSITIVE_COLUMNS,
  DEMO_SOURCE_NAME,
  DEMO_SOURCE_TABLES,
  buildDemoDataset,
  selectDefaultDemoApprovedColumns,
  type DemoCustomerRow,
  type DemoDataset,
  type DemoOrderItemRow,
  type DemoOrderRow,
  type DemoProductRow,
  type DemoScopeSelection,
} from './demo-source.dataset.js';
export { DemoSourceService } from './demo-source.service.js';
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
  DialectExecutionError,
  computeSqlLineColumn,
  extractVendorCode,
  normalizeQueryCellValue,
  redactDialectErrorMessage,
} from './dialects/dialect-error.js';
export {
  DRIVER_RESOLVER,
  DialectRegistryService,
  defaultDriverResolver,
  type DriverProbeResult,
  type DriverResolver,
} from './dialects/dialect-registry.service.js';
export {
  DMDB_MODULE_LOADER,
  defaultDmdbModuleLoader,
  type DmdbConnectionAttributes,
  type DmdbConnectionLike,
  type DmdbDriverModule,
  type DmdbExecuteOptions,
  type DmdbExecuteResult,
  type DmdbMetadata,
  type DmdbModuleLoadResult,
  type DmdbModuleLoader,
  type DmdbPoolAttributes,
  type DmdbPoolLike,
} from './dialects/dmdb/dmdb-module-loader.js';
export {
  DmdbAdapter,
  buildDmdbEphemeralAttributes,
  buildDmdbPoolAttributes,
  ensureDmdbFetchModes,
  type DmdbManagedPool,
} from './dialects/dmdb/dmdb.adapter.js';
export {
  MssqlAdapter,
  buildMssqlConfig,
  wrapMssqlRowCap,
  type MssqlManagedPool,
} from './dialects/mssql/mssql.adapter.js';
export {
  MysqlAdapter,
  type MysqlManagedPool,
} from './dialects/mysql/mysql.adapter.js';
export {
  PostgresqlAdapter,
  type PostgresqlManagedPool,
} from './dialects/postgresql/postgresql.adapter.js';
export {
  scanSqlNoise,
  stripSqlNoise,
  type SqlNoiseKind,
  type SqlNoiseOptions,
  type SqlNoiseScanResult,
  type SqlNoiseSpan,
} from './dialects/sql-lexer.js';
export {
  compileNamedParams,
  extractNamedParams,
  type CompiledNamedQuery,
  type NamedParamOccurrence,
} from './dialects/sql-param-compiler.js';
export {
  assertReadOnlySql,
  hasMssqlLinkedServerReference,
  stripSingleTrailingSemicolon,
} from './dialects/sql-read-only-policy.js';
export {
  ExternalPoolManagerService,
  buildPoolFingerprint,
  normalizePoolMax,
} from './pool-manager/external-pool-manager.service.js';
export {
  buildDemoSemanticSeed,
  type DemoSemanticColumnSeed,
  type DemoSemanticRelationSeed,
  type DemoSemanticSeedBundle,
  type DemoSemanticTableSeed,
  type DemoSemanticTermSeed,
} from './demo-source.semantics.js';
export { SemanticCatalogController } from './semantic-catalog.controller.js';
export {
  SemanticCatalogService,
  seedDemoSemanticsInTx,
  type SeedDemoSemanticsParams,
} from './semantic-catalog.service.js';
export {
  SEMANTIC_SUGGESTION_RATE_LIMIT_SCOPE,
  SemanticSuggestionService,
} from './semantic-suggestion.service.js';
export {
  buildSemanticSuggestionPrompts,
  parseAndValidateSemanticSuggestionOutput,
  projectApprovedTableMetadata,
  type ApprovedColumnMetadata,
  type ApprovedTableMetadata,
  type ValidatedSemanticSuggestions,
} from './semantic-suggestion.helpers.js';
export {
  projectConfirmedSemanticCatalog,
  projectManageSemanticCatalog,
  type RawSemanticAuditFields,
  type RawSemanticCatalogInput,
  type RawSemanticColumnRecord,
  type RawSemanticRelationRecord,
  type RawSemanticTableRecord,
  type RawSemanticTermRecord,
} from './semantic-drift.js';
