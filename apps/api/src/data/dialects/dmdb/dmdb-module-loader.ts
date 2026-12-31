import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { DialectUnavailableReasonCode } from '@abi/shared';
import { redactSensitiveText } from '../../../core/security/redact.js';

export interface DmdbMetadata {
  readonly name: string;
  readonly dbType?: number;
  readonly dbTypeName?: string;
  readonly nullable?: boolean;
}

export interface DmdbExecuteOptions {
  readonly outFormat?: number;
  readonly extendedMetaData?: boolean;
  readonly maxRows?: number;
}

export interface DmdbExecuteResult {
  readonly metaData?: ReadonlyArray<DmdbMetadata | ReadonlyArray<DmdbMetadata>>;
  readonly rows?: ReadonlyArray<Record<string, unknown>>;
}

export interface DmdbConnectionLike {
  execute(
    sql: string,
    bindParams?: ReadonlyArray<unknown>,
    options?: DmdbExecuteOptions,
  ): Promise<DmdbExecuteResult>;
  close(): Promise<void>;
  release?(): Promise<void>;
}

export interface DmdbPoolLike {
  getConnection(): Promise<DmdbConnectionLike>;
  close(): Promise<void>;
  on?(event: 'error', listener: (error: unknown) => void): void;
}

export interface DmdbPoolAttributes {
  readonly connectString: string;
  readonly poolMax: number;
  readonly poolMin: number;
  readonly queueRequests: boolean;
  readonly queueTimeout: number;
  readonly poolAlias: string;
}

export interface DmdbConnectionAttributes {
  readonly connectString: string;
  readonly user?: string;
  readonly password?: string;
  readonly schema?: string;
  readonly connectTimeout: number;
  readonly socketTimeout: number;
  readonly loginEncrypt: boolean;
  readonly escapeProcess: false;
  readonly injectArray: false;
}

export interface DmdbDriverModule {
  readonly OUT_FORMAT_OBJECT: number;
  readonly NUMBER: number;
  readonly CLOB: number;
  readonly BLOB: number;
  fetchAsString?: number[];
  fetchAsBuffer?: number[];
  createPool(attrs: DmdbPoolAttributes): Promise<DmdbPoolLike>;
  getConnection(attrs: DmdbConnectionAttributes): Promise<DmdbConnectionLike>;
}

export type DmdbModuleLoadResult =
  | { readonly ok: true; readonly driver: DmdbDriverModule }
  | {
      readonly ok: false;
      readonly reasonCode: DialectUnavailableReasonCode;
      readonly message: string;
    };

export type DmdbModuleLoader = (
  specifierOverride?: string | null,
) => Promise<DmdbModuleLoadResult>;

export const DMDB_MODULE_LOADER = Symbol('DMDB_MODULE_LOADER');

function toImportTarget(specifier: string): string {
  const trimmed = specifier.trim();
  if (
    isAbsolute(trimmed) ||
    trimmed.startsWith('./') ||
    trimmed.startsWith('../') ||
    /^[A-Za-z]:[\\/]/.test(trimmed)
  ) {
    return pathToFileURL(trimmed).href;
  }
  return trimmed;
}

function isValidDriverShape(value: unknown): value is DmdbDriverModule {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.createPool === 'function' &&
    typeof candidate.getConnection === 'function'
  );
}

/**
 * Default runtime dynamic loader for the optional commercial `dmdb` package.
 * Honors `DMDB_MODULE_PATH` first, then falls back to Node dynamic `import('dmdb')`.
 * Never uses a static top-level `import 'dmdb'`.
 */
export const defaultDmdbModuleLoader: DmdbModuleLoader = async (specifierOverride) => {
  const rawSpecifier = specifierOverride?.trim() || 'dmdb';
  const target = toImportTarget(rawSpecifier);
  try {
    const loaded = (await import(target)) as Record<string, unknown>;
    const candidate = loaded.default ?? loaded;
    if (!isValidDriverShape(candidate)) {
      return {
        ok: false,
        reasonCode: 'DRIVER_LOAD_FAILED',
        message: 'Loaded dmdb module does not expose createPool and getConnection',
      };
    }
    return { ok: true, driver: candidate };
  } catch (error) {
    const code =
      error && typeof error === 'object' && 'code' in error
        ? String((error as { code?: unknown }).code ?? '')
        : '';
    const message = redactSensitiveText(
      error instanceof Error ? error.message : String(error),
    );
    if (
      code === 'MODULE_NOT_FOUND' ||
      code === 'ERR_MODULE_NOT_FOUND' ||
      /Cannot find (?:package|module)/i.test(message)
    ) {
      return {
        ok: false,
        reasonCode: 'DRIVER_NOT_INSTALLED',
        message: 'DM8 driver package (dmdb) is not installed',
      };
    }
    return {
      ok: false,
      reasonCode: 'DRIVER_LOAD_FAILED',
      message: `Failed to load DM8 driver module: ${message}`,
    };
  }
};
