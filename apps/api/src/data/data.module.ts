import { Module } from '@nestjs/common';
import { ModelsModule } from '../models/models.module.js';
import { AnyPermissionGuard } from './any-permission.guard.js';
import { ControlledQueryConcurrencyService } from './controlled-query-concurrency.service.js';
import { ControlledQueryService } from './controlled-query.service.js';
import {
  ConnectionSecurityGuardService,
  DNS_LOOKUP,
  defaultDnsLookup,
} from './connection-security-guard.service.js';
import { DataSourceSchemaService } from './data-source-schema.service.js';
import { DataSourceSecretService } from './data-source-secret.service.js';
import { DataSourcesController } from './data-sources.controller.js';
import { DataSourcesService } from './data-sources.service.js';
import { DemoSourceService } from './demo-source.service.js';
import { EgressGateService } from './egress-gate.service.js';
import { DIALECT_ADAPTERS } from './dialects/dialect-adapter.js';
import {
  DRIVER_RESOLVER,
  DialectRegistryService,
  defaultDriverResolver,
} from './dialects/dialect-registry.service.js';
import {
  DMDB_MODULE_LOADER,
  defaultDmdbModuleLoader,
} from './dialects/dmdb/dmdb-module-loader.js';
import { DmdbAdapter } from './dialects/dmdb/dmdb.adapter.js';
import { MssqlAdapter } from './dialects/mssql/mssql.adapter.js';
import { MysqlAdapter } from './dialects/mysql/mysql.adapter.js';
import { PostgresqlAdapter } from './dialects/postgresql/postgresql.adapter.js';
import { ExternalPoolManagerService } from './pool-manager/external-pool-manager.service.js';
import { SemanticCatalogController } from './semantic-catalog.controller.js';
import { SemanticCatalogService } from './semantic-catalog.service.js';
import { SemanticSuggestionService } from './semantic-suggestion.service.js';

@Module({
  imports: [ModelsModule],
  controllers: [DataSourcesController, SemanticCatalogController],
  providers: [
    AnyPermissionGuard,
    DataSourceSecretService,
    { provide: DNS_LOOKUP, useValue: defaultDnsLookup },
    ConnectionSecurityGuardService,
    PostgresqlAdapter,
    MysqlAdapter,
    MssqlAdapter,
    { provide: DMDB_MODULE_LOADER, useValue: defaultDmdbModuleLoader },
    DmdbAdapter,
    {
      provide: DIALECT_ADAPTERS,
      useFactory: (
        pg: PostgresqlAdapter,
        mysql: MysqlAdapter,
        mssql: MssqlAdapter,
        dmdb: DmdbAdapter,
      ) => [pg, mysql, mssql, dmdb],
      inject: [PostgresqlAdapter, MysqlAdapter, MssqlAdapter, DmdbAdapter],
    },
    { provide: DRIVER_RESOLVER, useValue: defaultDriverResolver },
    DialectRegistryService,
    ExternalPoolManagerService,
    DataSourcesService,
    DataSourceSchemaService,
    SemanticCatalogService,
    SemanticSuggestionService,
    DemoSourceService,
    EgressGateService,
    {
      provide: ControlledQueryConcurrencyService,
      useFactory: () => new ControlledQueryConcurrencyService(),
    },
    ControlledQueryService,
  ],
  exports: [
    DataSourceSecretService,
    ConnectionSecurityGuardService,
    DialectRegistryService,
    ExternalPoolManagerService,
    DataSourcesService,
    DataSourceSchemaService,
    SemanticCatalogService,
    SemanticSuggestionService,
    DemoSourceService,
    EgressGateService,
    ControlledQueryConcurrencyService,
    ControlledQueryService,
    PostgresqlAdapter,
    MysqlAdapter,
    MssqlAdapter,
    DmdbAdapter,
    DMDB_MODULE_LOADER,
    DNS_LOOKUP,
    DIALECT_ADAPTERS,
    DRIVER_RESOLVER,
  ],
})
export class DataModule {}
