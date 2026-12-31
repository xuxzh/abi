import {
  isExpectedPostgresPlatformMajor,
  parsePostgresMajorVersion,
  POSTGRES_PLATFORM_MAJOR_VERSION,
} from '@abi/shared';

export interface PostgresVersionQueryClient {
  query(sql: string): Promise<{ rows: Array<{ server_version?: string }> }>;
}

export interface PostgresVersionInfo {
  readonly version: string;
  readonly majorVersion: number | null;
  readonly ok: boolean;
}

export class UnsupportedPostgresVersionError extends Error {
  constructor(version: string) {
    super(
      `Unsupported platform database version "${version || 'unknown'}"; PostgreSQL ${POSTGRES_PLATFORM_MAJOR_VERSION} is required`,
    );
    this.name = 'UnsupportedPostgresVersionError';
  }
}

export async function inspectPostgresMajor(
  client: PostgresVersionQueryClient,
): Promise<PostgresVersionInfo> {
  const result = await client.query('SHOW server_version');
  const version = result.rows[0]?.server_version ?? '';
  return {
    version,
    majorVersion: parsePostgresMajorVersion(version),
    ok: isExpectedPostgresPlatformMajor(version),
  };
}

export async function assertExpectedPostgresMajor(
  client: PostgresVersionQueryClient,
): Promise<number> {
  const info = await inspectPostgresMajor(client);
  if (!info.ok) {
    throw new UnsupportedPostgresVersionError(info.version);
  }
  return info.majorVersion ?? POSTGRES_PLATFORM_MAJOR_VERSION;
}
