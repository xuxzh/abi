import { describe, expect, it } from 'vitest';
import {
  ControlledQueryRequestSchema,
  ControlledQueryResponseSchema,
  CreateDataSourceRequestSchema,
  DataSourceDialectSchema,
  DataSourceSummarySchema,
  DemoSourceProvisionResponseSchema,
  DemoSourceRemoveResponseSchema,
  DialectListResponseSchema,
  RawSchemaWithScopeResponseSchema,
  SchemaSnapshotSchema,
  StructuredConnectionConfigSchema,
  UpdateApprovedScopeRequestSchema,
  defaultDialectSchema,
  isExactDecimalLogicalType,
  isSensitiveColumnName,
  mapDialectNativeType,
} from '../index.js';

describe('@abi/shared M2 data source contracts', () => {
  it('supports exactly the four SQL dialects and excludes legacy rest_api', () => {
    expect(DataSourceDialectSchema.options).toEqual(['postgresql', 'mysql', 'mssql', 'dmdb']);
    expect(DataSourceDialectSchema.safeParse('rest_api').success).toBe(false);
    expect(defaultDialectSchema('postgresql', 'sales')).toBe('public');
    expect(defaultDialectSchema('mysql', 'sales')).toBe('sales');
    expect(defaultDialectSchema('mssql', 'sales')).toBe('dbo');
    expect(defaultDialectSchema('dmdb', 'sales')).toBeNull();
  });

  it('rejects sensitive keys at root and deeply nested levels of structured connection config', () => {
    const valid = StructuredConnectionConfigSchema.safeParse({
      host: '10.10.1.25',
      port: 5432,
      database: 'analytics',
      username: 'abi_ro',
      tlsEnabled: true,
      tlsAllowSelfSigned: false,
      connectTimeoutMs: 10000,
      poolMax: 5,
    });
    expect(valid.success).toBe(true);

    for (const forbiddenKey of [
      'password',
      'token',
      'secret',
      'connectionString',
      'connection_string',
      'privateKey',
      'apiKey',
    ]) {
      const rootAttempt = StructuredConnectionConfigSchema.safeParse({
        host: '10.10.1.25',
        port: 5432,
        database: 'analytics',
        username: 'abi_ro',
        [forbiddenKey]: 'leak-me',
      });
      expect(rootAttempt.success, `root key ${forbiddenKey} must be rejected`).toBe(false);
    }

    // Also test recursive detection helper via CreateDataSourceRequestSchema
    const nestedAttempt = CreateDataSourceRequestSchema.safeParse({
      name: 'Orders PG',
      dialect: 'postgresql',
      connectionConfig: {
        host: '10.10.1.25',
        port: 5432,
        database: 'analytics',
        username: 'abi_ro',
        nested: [{ deep: { Password: 'should-fail' } }],
      },
      password: 'valid-write-only-password',
    });
    expect(nestedAttempt.success).toBe(false);
    if (!nestedAttempt.success) {
      expect(
        nestedAttempt.error.issues.some((issue) =>
          issue.path.join('.').includes('Password'),
        ),
      ).toBe(true);
    }
  });

  it('rejects connection strings and injection delimiters in structured host/database/username fields', () => {
    expect(
      StructuredConnectionConfigSchema.safeParse({
        host: 'postgresql://user:pass@10.0.0.1/db',
        port: 5432,
        database: 'analytics',
        username: 'abi_ro',
      }).success,
    ).toBe(false);

    expect(
      StructuredConnectionConfigSchema.safeParse({
        host: '10.0.0.1?sslmode=disable',
        port: 5432,
        database: 'analytics',
        username: 'abi_ro',
      }).success,
    ).toBe(false);

    expect(
      StructuredConnectionConfigSchema.safeParse({
        host: '10.0.0.1',
        port: 5432,
        database: 'analytics;DROP TABLE x',
        username: 'abi_ro',
      }).success,
    ).toBe(false);

    expect(
      StructuredConnectionConfigSchema.safeParse({
        host: '10.0.0.1\r\nHost:evil',
        port: 5432,
        database: 'analytics',
        username: 'abi_ro',
      }).success,
    ).toBe(false);
  });

  it('detects sensitive column names consistently across variants', () => {
    for (const col of [
      'password',
      'user_passwd',
      'api_token',
      'client_secret',
      'private_key',
      'id_card_no',
      'phone_number',
      'mobile',
      'contact_email',
      'home_address',
      'ssn',
    ]) {
      expect(isSensitiveColumnName(col), `${col} should be sensitive`).toBe(true);
    }

    for (const col of ['order_id', 'customer_name', 'total_amount', 'created_at', 'status']) {
      expect(isSensitiveColumnName(col), `${col} should not be sensitive`).toBe(false);
    }
  });

  it('maps dialect native types and identifies exact decimal types accurately', () => {
    expect(mapDialectNativeType('postgresql', 'numeric(18,2)')).toBe('decimal');
    expect(mapDialectNativeType('postgresql', 'int8')).toBe('bigint');
    expect(mapDialectNativeType('mysql', 'tinyint', 'tinyint(1)')).toBe('boolean');
    expect(mapDialectNativeType('mysql', 'tinyint', 'tinyint(4)')).toBe('integer');
    expect(mapDialectNativeType('mysql', 'bit', 'bit(1)')).toBe('boolean');
    expect(mapDialectNativeType('mssql', 'money')).toBe('decimal');
    expect(mapDialectNativeType('mssql', 'datetime2')).toBe('datetime');
    expect(mapDialectNativeType('dmdb', 'DEC')).toBe('decimal');
    expect(mapDialectNativeType('dmdb', 'VARCHAR2')).toBe('string');

    expect(isExactDecimalLogicalType('decimal')).toBe(true);
    expect(isExactDecimalLogicalType('bigint')).toBe(true);
    expect(isExactDecimalLogicalType('float')).toBe(false);
    expect(isExactDecimalLogicalType('string')).toBe(false);
  });

  it('validates dialect list, summary zero-echo shape, schema snapshot, approved scope, and controlled query contracts', () => {
    const dialects = DialectListResponseSchema.safeParse({
      dialects: [
        {
          dialect: 'postgresql',
          available: true,
          driverPackage: 'pg',
          supportedVersions: ['16', '17', '18'],
          defaultPort: 5432,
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
        {
          dialect: 'dmdb',
          available: false,
          reasonCode: 'DRIVER_NOT_INSTALLED',
          reasonMessageKey: 'dialect.reason.DRIVER_NOT_INSTALLED',
          driverPackage: 'dmdb',
          supportedVersions: [],
          defaultPort: 5236,
          defaultSchema: null,
          supports: {
            connect: true,
            schemaIntrospection: true,
            controlledQuery: true,
            namedParameters: true,
            transactionReadOnly: true,
            serverSideCancel: false,
            exactDecimals: true,
          },
        },
      ],
    });
    expect(dialects.success).toBe(true);

    const summary = DataSourceSummarySchema.safeParse({
      id: '11111111-1111-4111-8111-111111111111',
      name: 'Demo PG',
      dialect: 'postgresql',
      status: 'active',
      isDemo: true,
      connectionConfig: {
        host: '10.0.0.5',
        port: 5432,
        database: 'abi_demo',
        defaultSchema: 'public',
        username: 'abi_demo_ro',
        tlsEnabled: false,
        tlsAllowSelfSigned: false,
        connectTimeoutMs: 10000,
        poolMax: 5,
      },
      hasPassword: true,
      readOnlyVerified: true,
      connectionVerificationStatus: 'verified',
      lastTestedAt: '2026-12-31T00:00:00.000Z',
      lastTestServerVersion: 'PostgreSQL 18.0',
      lastTestErrorCode: null,
      lastSyncedAt: '2026-12-31T00:05:00.000Z',
      configVersion: 1,
      canManage: true,
      canUse: true,
      dialectAvailable: true,
      dialectUnavailableReasonCode: null,
      createdAt: '2026-12-31T00:00:00.000Z',
      updatedAt: '2026-12-31T00:05:00.000Z',
    });
    expect(summary.success).toBe(true);

    // Summary must strictly reject leaked secret fields
    const leakySummary = DataSourceSummarySchema.safeParse({
      ...(summary.success ? summary.data : {}),
      password: 'plain',
    });
    expect(leakySummary.success).toBe(false);

    const snapshot = SchemaSnapshotSchema.safeParse({
      dataSourceId: '11111111-1111-4111-8111-111111111111',
      dialect: 'postgresql',
      database: 'abi_demo',
      status: 'ok',
      schemaFingerprint: 'a'.repeat(64),
      fetchedAt: '2026-12-31T00:05:00.000Z',
      truncated: false,
      tables: [
        {
          database: 'abi_demo',
          schema: 'public',
          name: 'orders',
          type: 'table',
          columns: [
            { name: 'id', dataType: 'bigint', logicalType: 'bigint', nullable: false },
            { name: 'amount', dataType: 'numeric(18,2)', logicalType: 'decimal', nullable: false },
          ],
        },
      ],
    });
    expect(snapshot.success).toBe(true);

    // truncatedBy without truncated: true must fail
    const badSnapshot = SchemaSnapshotSchema.safeParse({
      ...(snapshot.success ? snapshot.data : {}),
      truncated: false,
      truncatedBy: ['tables'],
    });
    expect(badSnapshot.success).toBe(false);

    const scopeUpdate = UpdateApprovedScopeRequestSchema.safeParse({
      columns: [
        { database: 'abi_demo', schema: 'public', table: 'orders', column: 'id' },
        { database: 'abi_demo', schema: 'public', table: 'orders', column: 'amount' },
      ],
    });
    expect(scopeUpdate.success).toBe(true);

    const rawWithScope = RawSchemaWithScopeResponseSchema.safeParse({
      snapshot: snapshot.success ? snapshot.data : null,
      approvedColumns: [
        {
          database: 'abi_demo',
          schema: 'public',
          table: 'orders',
          column: 'id',
          approvedAt: '2026-12-31T00:06:00.000Z',
          driftStatus: 'active',
        },
      ],
      driftedEntries: [],
    });
    expect(rawWithScope.success).toBe(true);

    const queryReq = ControlledQueryRequestSchema.safeParse({
      sql: 'SELECT o.id, o.amount FROM public.orders o WHERE o.status = :status',
      params: { status: 'paid' },
      maxRows: 1000,
      timeoutMs: 30000,
    });
    expect(queryReq.success).toBe(true);

    expect(
      ControlledQueryRequestSchema.safeParse({
        sql: 'SELECT 1',
        maxRows: 5001,
      }).success,
    ).toBe(false);

    expect(
      ControlledQueryRequestSchema.safeParse({
        sql: 'SELECT 1',
        timeoutMs: 60001,
      }).success,
    ).toBe(false);

    expect(
      ControlledQueryRequestSchema.safeParse({
        sql: 'SELECT 1',
        params: { 'bad-name': 1 },
      }).success,
    ).toBe(false);

    const queryRes = ControlledQueryResponseSchema.safeParse({
      dataSourceId: '11111111-1111-4111-8111-111111111111',
      dialect: 'postgresql',
      columns: [
        { name: 'id', logicalType: 'bigint', nativeType: 'int8', nullable: false },
        { name: 'amount', logicalType: 'decimal', nativeType: 'numeric(18,2)', nullable: false },
      ],
      rows: [['9007199254740993', '12345678901234567890.12']],
      rowCount: 1,
      truncated: false,
      durationMs: 12,
      executionStatus: 'completed',
    });
    expect(queryRes.success).toBe(true);
  });

  it('validates Demo Source provision and remove response contracts', () => {
    const provisionOk = DemoSourceProvisionResponseSchema.safeParse({
      dataSource: {
        id: '11111111-1111-4111-8111-111111111111',
        name: 'ABI Demo Source',
        dialect: 'postgresql',
        status: 'active',
        isDemo: true,
        connectionConfig: {
          host: 'postgres',
          port: 5432,
          database: 'abi_demo',
          defaultSchema: 'public',
          username: 'abi_demo_ro',
          tlsEnabled: false,
          tlsAllowSelfSigned: false,
          connectTimeoutMs: 10000,
          poolMax: 5,
        },
        hasPassword: true,
        readOnlyVerified: true,
        connectionVerificationStatus: 'verified',
        lastTestedAt: '2026-12-31T00:00:00.000Z',
        lastTestServerVersion: 'PostgreSQL 18.0',
        lastTestErrorCode: null,
        lastSyncedAt: '2026-12-31T00:05:00.000Z',
        configVersion: 1,
        canManage: true,
        canUse: false,
        dialectAvailable: true,
        dialectUnavailableReasonCode: null,
        createdAt: '2026-12-31T00:00:00.000Z',
        updatedAt: '2026-12-31T00:05:00.000Z',
      },
      created: true,
      rebuilt: false,
      tableCount: 4,
      approvedColumnCount: 26,
      excludedSensitiveColumnCount: 3,
    });
    expect(provisionOk.success).toBe(true);

    const removeOk = DemoSourceRemoveResponseSchema.safeParse({
      removed: true,
      dataSourceId: '11111111-1111-4111-8111-111111111111',
      revokedGrantCount: 2,
      tablesDropped: 4,
    });
    expect(removeOk.success).toBe(true);

    const removeNoop = DemoSourceRemoveResponseSchema.safeParse({
      removed: false,
      dataSourceId: null,
      revokedGrantCount: 0,
      tablesDropped: 0,
    });
    expect(removeNoop.success).toBe(true);

    expect(
      DemoSourceRemoveResponseSchema.safeParse({
        removed: true,
        dataSourceId: null,
        revokedGrantCount: -1,
        tablesDropped: 0,
      }).success,
    ).toBe(false);
  });
});
