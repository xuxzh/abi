import { Module } from '@nestjs/common';
import { AnyPermissionGuard } from './any-permission.guard.js';
import {
  ConnectionSecurityGuardService,
  DNS_LOOKUP,
  defaultDnsLookup,
} from './connection-security-guard.service.js';
import { DataSourceSecretService } from './data-source-secret.service.js';
import { DataSourcesController } from './data-sources.controller.js';
import { DIALECT_ADAPTERS } from './dialects/dialect-adapter.js';
import {
  DRIVER_RESOLVER,
  DialectRegistryService,
  defaultDriverResolver,
} from './dialects/dialect-registry.service.js';

@Module({
  controllers: [DataSourcesController],
  providers: [
    AnyPermissionGuard,
    DataSourceSecretService,
    { provide: DNS_LOOKUP, useValue: defaultDnsLookup },
    ConnectionSecurityGuardService,
    { provide: DIALECT_ADAPTERS, useValue: [] },
    { provide: DRIVER_RESOLVER, useValue: defaultDriverResolver },
    DialectRegistryService,
  ],
  exports: [
    DataSourceSecretService,
    ConnectionSecurityGuardService,
    DialectRegistryService,
    DNS_LOOKUP,
    DIALECT_ADAPTERS,
    DRIVER_RESOLVER,
  ],
})
export class DataModule {}
