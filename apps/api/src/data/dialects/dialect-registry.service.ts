import { createRequire } from 'node:module';
import {
  DATA_SOURCE_DIALECTS,
  DEFAULT_DIALECT_PORTS,
  type DataSourceDialect,
  type DialectCapabilities,
  type DialectSupportMatrix,
  type DialectUnavailableReasonCode,
} from '@abi/shared';
import { Inject, Injectable, Optional } from '@nestjs/common';
import { APP_CONFIG, type AppConfig } from '../../core/config/app-config.js';
import { DIALECT_ADAPTERS, type DialectAdapter } from './dialect-adapter.js';

export type DriverProbeResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reasonCode: DialectUnavailableReasonCode };

export type DriverResolver = (specifier: string) => Promise<DriverProbeResult>;

export const DRIVER_RESOLVER = Symbol('DRIVER_RESOLVER');

const requireFromHere = createRequire(import.meta.url);

export const defaultDriverResolver: DriverResolver = async (specifier: string) => {
  try {
    requireFromHere.resolve(specifier);
    return { ok: true };
  } catch (error) {
    const code =
      error && typeof error === 'object' && 'code' in error
        ? String((error as { code?: unknown }).code)
        : '';
    if (code === 'MODULE_NOT_FOUND' || code === 'ERR_MODULE_NOT_FOUND') {
      return { ok: false, reasonCode: 'DRIVER_NOT_INSTALLED' };
    }
    return { ok: false, reasonCode: 'DRIVER_LOAD_FAILED' };
  }
};

interface DialectBaselineDescriptor {
  readonly driverPackage: string;
  readonly defaultSchema: string | null;
  readonly supports: DialectSupportMatrix;
}

const DIALECT_BASELINES: Readonly<Record<DataSourceDialect, DialectBaselineDescriptor>> = {
  postgresql: {
    driverPackage: 'pg',
    defaultSchema: 'public',
    supports: {
      connect: true,
      schemaIntrospection: true,
      controlledQuery: true,
      namedParameters: true,
      transactionReadOnly: true,
      serverSideCancel: true,
      exactDecimals: true,
    },
  },
  mysql: {
    driverPackage: 'mysql2/promise',
    defaultSchema: null,
    supports: {
      connect: true,
      schemaIntrospection: true,
      controlledQuery: true,
      namedParameters: true,
      transactionReadOnly: true,
      serverSideCancel: true,
      exactDecimals: true,
    },
  },
  mssql: {
    driverPackage: 'mssql',
    defaultSchema: 'dbo',
    supports: {
      connect: true,
      schemaIntrospection: true,
      controlledQuery: true,
      namedParameters: true,
      transactionReadOnly: true,
      serverSideCancel: true,
      exactDecimals: true,
    },
  },
  dmdb: {
    driverPackage: 'dmdb',
    defaultSchema: null,
    supports: {
      connect: true,
      schemaIntrospection: true,
      controlledQuery: true,
      namedParameters: true,
      transactionReadOnly: true,
      // dmdb closes the connection instead of sending a server-side query cancel.
      serverSideCancel: false,
      exactDecimals: true,
    },
  },
};

@Injectable()
export class DialectRegistryService {
  private readonly adapterMap = new Map<DataSourceDialect, DialectAdapter>();

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Optional() @Inject(DIALECT_ADAPTERS) adapters: readonly DialectAdapter[] = [],
    @Optional() @Inject(DRIVER_RESOLVER) private readonly driverResolver: DriverResolver = defaultDriverResolver,
  ) {
    for (const adapter of adapters) {
      this.adapterMap.set(adapter.dialect, adapter);
    }
  }

  getAdapter(dialect: DataSourceDialect): DialectAdapter | undefined {
    return this.adapterMap.get(dialect);
  }

  async getCapabilities(dialect: DataSourceDialect): Promise<DialectCapabilities> {
    const adapter = this.adapterMap.get(dialect);
    if (adapter) {
      return await adapter.getCapabilities();
    }

    const baseline = DIALECT_BASELINES[dialect];
    const probeSpecifier =
      dialect === 'dmdb' && this.config.dmdbModulePath
        ? this.config.dmdbModulePath
        : baseline.driverPackage;
    const probe = await this.driverResolver(probeSpecifier);

    if (probe.ok) {
      return {
        dialect,
        available: true,
        driverPackage: dialect === 'dmdb' ? 'dmdb' : baseline.driverPackage,
        supportedVersions: [],
        defaultPort: DEFAULT_DIALECT_PORTS[dialect],
        defaultSchema: baseline.defaultSchema,
        supports: baseline.supports,
      };
    }

    return {
      dialect,
      available: false,
      reasonCode: probe.reasonCode,
      reasonMessageKey: `dialect.reason.${probe.reasonCode}`,
      driverPackage: dialect === 'dmdb' ? 'dmdb' : baseline.driverPackage,
      supportedVersions: [],
      defaultPort: DEFAULT_DIALECT_PORTS[dialect],
      defaultSchema: baseline.defaultSchema,
      supports: baseline.supports,
    };
  }

  async listCapabilities(): Promise<DialectCapabilities[]> {
    return Promise.all(DATA_SOURCE_DIALECTS.map((dialect) => this.getCapabilities(dialect)));
  }
}
