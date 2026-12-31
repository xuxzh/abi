import type {
  ControlledQueryCellValue,
  ControlledQueryColumn,
  DataSourceDialect,
  DialectCapabilities,
  DialectErrorCode,
  QueryParams,
  SchemaSnapshotTruncatedBy,
  SnapshotTable,
} from '@abi/shared';

export interface DialectConnectionConfig {
  readonly host: string;
  readonly port: number;
  readonly database: string;
  readonly defaultSchema: string | null;
  readonly username: string;
  readonly password: string | null;
  readonly tlsEnabled: boolean;
  readonly tlsAllowSelfSigned: boolean;
  readonly connectTimeoutMs: number;
  readonly poolMax: number;
}

export interface DialectTestResult {
  readonly ok: boolean;
  readonly durationMs: number;
  readonly serverVersion: string | null;
  readonly errorCode: DialectErrorCode | null;
  readonly errorMessage: string | null;
}

export interface DialectIntrospectResult {
  readonly tables: SnapshotTable[];
  readonly truncated: boolean;
  readonly truncatedBy?: SchemaSnapshotTruncatedBy[];
}

export interface DialectQueryInput {
  readonly sql: string;
  readonly params?: QueryParams;
  readonly maxRows: number;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
}

export interface DialectQueryResult {
  readonly columns: ControlledQueryColumn[];
  readonly rows: ControlledQueryCellValue[][];
  readonly truncated: boolean;
  readonly durationMs: number;
}

/**
 * Unified interface implemented by each SQL dialect adapter (M2-2+).
 * Concrete adapters live under `src/data/dialects/<dialect>/` and register
 * themselves via `DIALECT_ADAPTERS`.
 */
export interface DialectAdapter {
  readonly dialect: DataSourceDialect;
  getCapabilities(): Promise<DialectCapabilities> | DialectCapabilities;
  testConnection?(
    config: DialectConnectionConfig,
    signal?: AbortSignal,
  ): Promise<DialectTestResult>;
  introspectSchema?(
    pool: unknown,
    config: DialectConnectionConfig,
    signal?: AbortSignal,
  ): Promise<DialectIntrospectResult>;
  executeQuery?(pool: unknown, input: DialectQueryInput): Promise<DialectQueryResult>;
  createPool?(config: DialectConnectionConfig): Promise<unknown>;
  closePool?(pool: unknown): Promise<void>;
}

export const DIALECT_ADAPTERS = Symbol('DIALECT_ADAPTERS');
