import { createHash } from 'node:crypto';
import {
  defaultDialectSchema,
  isSensitiveColumnName,
  mapDialectNativeType,
  type ApprovedScopeColumnRef,
  type ApprovedScopeDriftStatus,
  type ApprovedScopeEntry,
  type ApprovedScopeResponse,
  type CatalogTable,
  type DataSourceCatalogResponse,
  type DataSourceDialect,
  type DataSourceStatus,
  type RawSchemaWithScopeResponse,
  type SchemaSnapshot,
  type SchemaSnapshotStatus,
  type SchemaSnapshotTruncatedBy,
  type SnapshotColumn,
  type SnapshotTable,
  type UpdateApprovedScopeRequest,
} from '@abi/shared';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { CLOCK, type Clock } from '../core/clock/clock.js';
import { DataSourceApprovedColumnEntity } from '../core/database/entities/data-source-approved-column.entity.js';
import { PlatformDatabaseService } from '../core/database/platform-database.service.js';
import type { MutationAuditMeta } from '../core/http/mutation-meta.js';
import { redactSensitiveText } from '../core/security/redact.js';
import { AuthorizationService, type AuthContext } from '../identity/index.js';
import { AuditWriteService } from '../system/audit/audit-write.service.js';
import { ConnectionSecurityGuardService } from './connection-security-guard.service.js';
import { DataSourceSecretService } from './data-source-secret.service.js';
import { mapDialectExecutionErrorToHttp } from './data-sources.service.js';
import type { DialectConnectionConfig } from './dialects/dialect-adapter.js';
import { DialectExecutionError } from './dialects/dialect-error.js';
import { DialectRegistryService } from './dialects/dialect-registry.service.js';
import { ExternalPoolManagerService } from './pool-manager/external-pool-manager.service.js';

const MAX_AUDIT_DIFF_ENTRIES = 200;

export interface ApprovedScopeRowInput {
  readonly database: string;
  readonly schema: string;
  readonly table: string;
  readonly column: string;
  readonly approvedBy: string | null;
  readonly approvedAt: Date | string;
}

export interface ApprovedScopeComparison {
  readonly entries: ApprovedScopeEntry[];
  readonly driftedEntries: ApprovedScopeEntry[];
}

export interface ApprovedScopeDiff {
  readonly added: ApprovedScopeColumnRef[];
  readonly removed: ApprovedScopeColumnRef[];
}

export interface ApprovedActiveCatalogProjection {
  readonly dataSourceId: string;
  readonly dialect: DataSourceDialect;
  readonly database: string;
  readonly status: DataSourceStatus;
  readonly syncedAt: string | null;
  readonly tables: CatalogTable[];
  readonly activeEntries: ApprovedScopeEntry[];
  readonly driftedEntries: ApprovedScopeEntry[];
}

interface DataSourceConnRow {
  id: string;
  name: string;
  dialect: DataSourceDialect;
  status: DataSourceStatus;
  host: string;
  port: number;
  database_name: string;
  default_schema: string | null;
  username: string;
  tls_enabled: boolean;
  tls_allow_self_signed: boolean;
  connect_timeout_ms: number;
  pool_max: number;
}

interface SchemaSnapshotDbRow {
  data_source_id: string;
  database_name: string;
  schema_fingerprint: string;
  status: SchemaSnapshotStatus;
  truncated: boolean;
  truncated_by: SchemaSnapshotTruncatedBy[] | null;
  tables: SnapshotTable[];
  synced_at: Date | string;
}

interface ApprovedColumnDbRow {
  database_name: string;
  schema_name: string;
  table_name: string;
  column_name: string;
  approved_by: string | null;
  approved_at: Date | string;
}

export function scopeRefKey(ref: ApprovedScopeColumnRef): string {
  return JSON.stringify([ref.database, ref.schema, ref.table, ref.column]);
}

export function snapshotTableKey(database: string, schema: string, table: string): string {
  return JSON.stringify([database, schema, table]);
}

function compareRefs(left: ApprovedScopeColumnRef, right: ApprovedScopeColumnRef): number {
  return (
    left.database.localeCompare(right.database) ||
    left.schema.localeCompare(right.schema) ||
    left.table.localeCompare(right.table) ||
    left.column.localeCompare(right.column)
  );
}

function toIsoString(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function normalizeSnapshotTables(tables: readonly SnapshotTable[]): SnapshotTable[] {
  return tables.map((table) => ({
    ...table,
    columns: table.columns.map((column): SnapshotColumn => {
      if (isSensitiveColumnName(column.name)) {
        return { ...column, isSensitive: true };
      }
      return column;
    }),
  }));
}

/**
 * Computes a deterministic SHA-256 fingerprint over sorted tables and columns
 * so snapshot comparison does not depend on query return order.
 */
export function computeSchemaFingerprint(tables: readonly SnapshotTable[]): string {
  const canonical = [...tables]
    .map((table) => ({
      database: table.database,
      schema: table.schema,
      name: table.name,
      type: table.type,
      columnsPending: table.columnsPending === true,
      primaryKey: table.primaryKey ? [...table.primaryKey] : [],
      columns: [...table.columns]
        .map((column) => ({
          name: column.name,
          dataType: column.dataType,
          nativeType: column.nativeType ?? null,
          logicalType: column.logicalType ?? null,
          nullable: column.nullable,
          comment: column.comment ?? null,
        }))
        .sort((left, right) => left.name.localeCompare(right.name)),
    }))
    .sort(
      (left, right) =>
        left.database.localeCompare(right.database) ||
        left.schema.localeCompare(right.schema) ||
        left.name.localeCompare(right.name),
    );

  return createHash('sha256').update(JSON.stringify(canonical), 'utf8').digest('hex');
}

/**
 * Compares persisted Approved Scope rows against the latest Schema Snapshot.
 * When no snapshot exists, existing rows are treated as `missing_table` (fail-closed).
 */
export function compareApprovedScopeWithSnapshot(
  approvedRows: readonly ApprovedScopeRowInput[],
  snapshotTables: readonly SnapshotTable[] | null,
): ApprovedScopeComparison {
  const tableColumnsMap = new Map<string, Set<string>>();
  if (snapshotTables) {
    for (const table of snapshotTables) {
      tableColumnsMap.set(
        snapshotTableKey(table.database, table.schema, table.name),
        new Set(table.columns.map((column) => column.name)),
      );
    }
  }

  const entries: ApprovedScopeEntry[] = approvedRows
    .map((row): ApprovedScopeEntry => {
      const tableCols = tableColumnsMap.get(
        snapshotTableKey(row.database, row.schema, row.table),
      );
      let driftStatus: ApprovedScopeDriftStatus;
      if (!tableCols) {
        driftStatus = 'missing_table';
      } else if (!tableCols.has(row.column)) {
        driftStatus = 'missing_column';
      } else {
        driftStatus = 'active';
      }

      return {
        database: row.database,
        schema: row.schema,
        table: row.table,
        column: row.column,
        approvedBy: row.approvedBy,
        approvedAt: toIsoString(row.approvedAt),
        driftStatus,
      };
    })
    .sort(compareRefs);

  const driftedEntries = entries.filter((entry) => entry.driftStatus !== 'active');
  return { entries, driftedEntries };
}

/**
 * Projects only active approved tables and columns for consumer-facing catalogs.
 * Drifted objects, unapproved columns, and the internal `isSensitive` flag are excluded.
 */
export function projectActiveCatalogTables(
  dialect: DataSourceDialect,
  snapshotTables: readonly SnapshotTable[] | null,
  approvedRows: readonly ApprovedScopeRowInput[],
): CatalogTable[] {
  if (!snapshotTables || snapshotTables.length === 0 || approvedRows.length === 0) {
    return [];
  }

  const approvedKeys = new Set(approvedRows.map((row) => scopeRefKey(row)));
  const catalogTables: CatalogTable[] = [];

  for (const table of snapshotTables) {
    const columns = table.columns
      .filter((column) =>
        approvedKeys.has(
          scopeRefKey({
            database: table.database,
            schema: table.schema,
            table: table.name,
            column: column.name,
          }),
        ),
      )
      .map((column) => ({
        name: column.name,
        dataType: column.dataType,
        ...(column.nativeType ? { nativeType: column.nativeType } : {}),
        logicalType:
          column.logicalType ?? mapDialectNativeType(dialect, column.dataType, column.nativeType),
        nullable: column.nullable,
        ...(column.comment ? { comment: column.comment } : {}),
      }));

    if (columns.length > 0) {
      catalogTables.push({
        database: table.database,
        schema: table.schema,
        name: table.name,
        type: table.type,
        columns,
      });
    }
  }

  return catalogTables.sort(
    (left, right) =>
      left.database.localeCompare(right.database) ||
      left.schema.localeCompare(right.schema) ||
      left.name.localeCompare(right.name),
  );
}

export function normalizeApprovedScopeRefs(
  refs: readonly ApprovedScopeColumnRef[],
): ApprovedScopeColumnRef[] {
  const unique = new Map<string, ApprovedScopeColumnRef>();
  for (const ref of refs) {
    const normalized: ApprovedScopeColumnRef = {
      database: ref.database.trim(),
      schema: ref.schema.trim(),
      table: ref.table.trim(),
      column: ref.column.trim(),
    };
    unique.set(scopeRefKey(normalized), normalized);
  }
  return Array.from(unique.values()).sort(compareRefs);
}

export function validateApprovedScopeSelection(
  refs: readonly ApprovedScopeColumnRef[],
  snapshotTables: readonly SnapshotTable[] | null,
  existingRefs: readonly ApprovedScopeColumnRef[],
): { ok: true; normalized: ApprovedScopeColumnRef[] } | { ok: false; invalidRef: ApprovedScopeColumnRef; reason: 'wildcard' | 'unknown' } {
  const normalized = normalizeApprovedScopeRefs(refs);

  const knownKeys = new Set<string>();
  if (snapshotTables) {
    for (const table of snapshotTables) {
      for (const column of table.columns) {
        knownKeys.add(
          scopeRefKey({
            database: table.database,
            schema: table.schema,
            table: table.name,
            column: column.name,
          }),
        );
      }
    }
  }
  for (const existing of existingRefs) {
    knownKeys.add(scopeRefKey(existing));
  }

  for (const ref of normalized) {
    if (
      ref.database.includes('*') ||
      ref.schema.includes('*') ||
      ref.table.includes('*') ||
      ref.column.includes('*')
    ) {
      return { ok: false, invalidRef: ref, reason: 'wildcard' };
    }
    if (!knownKeys.has(scopeRefKey(ref))) {
      return { ok: false, invalidRef: ref, reason: 'unknown' };
    }
  }

  return { ok: true, normalized };
}

export function diffApprovedScope(
  before: readonly ApprovedScopeColumnRef[],
  after: readonly ApprovedScopeColumnRef[],
): ApprovedScopeDiff {
  const beforeMap = new Map(before.map((ref) => [scopeRefKey(ref), ref]));
  const afterMap = new Map(after.map((ref) => [scopeRefKey(ref), ref]));

  const added: ApprovedScopeColumnRef[] = [];
  for (const [key, ref] of afterMap.entries()) {
    if (!beforeMap.has(key)) {
      added.push(ref);
    }
  }

  const removed: ApprovedScopeColumnRef[] = [];
  for (const [key, ref] of beforeMap.entries()) {
    if (!afterMap.has(key)) {
      removed.push(ref);
    }
  }

  return {
    added: added.sort(compareRefs),
    removed: removed.sort(compareRefs),
  };
}

function rowToSnapshot(row: SchemaSnapshotDbRow, dialect: DataSourceDialect): SchemaSnapshot {
  const truncatedBy =
    row.truncated && Array.isArray(row.truncated_by) && row.truncated_by.length > 0
      ? row.truncated_by
      : undefined;
  return {
    dataSourceId: row.data_source_id,
    dialect,
    database: row.database_name,
    status: row.status,
    schemaFingerprint: row.schema_fingerprint.trim(),
    fetchedAt: toIsoString(row.synced_at),
    truncated: Boolean(row.truncated),
    ...(truncatedBy ? { truncatedBy } : {}),
    tables: normalizeSnapshotTables(Array.isArray(row.tables) ? row.tables : []),
  };
}

function rowToApprovedInput(row: ApprovedColumnDbRow): ApprovedScopeRowInput {
  return {
    database: row.database_name,
    schema: row.schema_name,
    table: row.table_name,
    column: row.column_name,
    approvedBy: row.approved_by,
    approvedAt: row.approved_at,
  };
}

function formatRefForAudit(ref: ApprovedScopeColumnRef): string {
  return `${ref.database}.${ref.schema}.${ref.table}.${ref.column}`;
}

@Injectable()
export class DataSourceSchemaService {
  constructor(
    @Inject(PlatformDatabaseService) private readonly db: PlatformDatabaseService,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(DataSourceSecretService) private readonly secrets: DataSourceSecretService,
    @Inject(ConnectionSecurityGuardService)
    private readonly securityGuard: ConnectionSecurityGuardService,
    @Inject(DialectRegistryService) private readonly dialectRegistry: DialectRegistryService,
    @Inject(ExternalPoolManagerService)
    private readonly poolManager: ExternalPoolManagerService,
    @Inject(AuthorizationService) private readonly authz: AuthorizationService,
    @Inject(AuditWriteService) private readonly audit: AuditWriteService,
  ) {}

  async syncSchema(
    dataSourceId: string,
    actor: AuthContext,
    meta: MutationAuditMeta,
    signal?: AbortSignal,
  ): Promise<SchemaSnapshot> {
    const ds = await this.assertManageAccessAndLoad(dataSourceId, actor.userId, 'data_source.sync_schema');
    if (ds.status !== 'active') {
      throw new ConflictException({
        errorCode: 'CONFLICT',
        messageKey: 'dataSource.disabled',
      });
    }

    const password = await this.loadDecryptedPassword(dataSourceId);
    const connConfig: DialectConnectionConfig = {
      host: ds.host,
      port: ds.port,
      database: ds.database_name,
      defaultSchema:
        ds.default_schema !== null
          ? ds.default_schema
          : defaultDialectSchema(ds.dialect, ds.database_name),
      username: ds.username,
      password,
      tlsEnabled: ds.tls_enabled,
      tlsAllowSelfSigned: ds.tls_allow_self_signed,
      connectTimeoutMs: ds.connect_timeout_ms,
      poolMax: ds.pool_max,
    };

    await this.securityGuard.validateTarget({
      host: connConfig.host,
      port: connConfig.port,
      database: connConfig.database,
      defaultSchema: connConfig.defaultSchema,
      username: connConfig.username,
    });

    const adapter = this.dialectRegistry.getAdapter(ds.dialect);
    if (!adapter || !adapter.introspectSchema) {
      await this.audit.recordOperationBestEffort({
        actorUserId: actor.userId,
        actorUsername: actor.username,
        action: 'data_source.sync_schema',
        resourceKind: 'data_source',
        resourceId: dataSourceId,
        outcome: 'failed',
        httpMethod: meta.httpMethod,
        httpPath: meta.httpPath,
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
        detail: {
          dialect: ds.dialect,
          errorCode: 'DRIVER_UNAVAILABLE',
        },
      });
      throw new ServiceUnavailableException({
        errorCode: 'SERVICE_UNAVAILABLE',
        messageKey: 'dataSource.driverUnavailable',
      });
    }

    const startedAt = Date.now();
    let introspected;
    try {
      introspected = await this.poolManager.withPool(
        dataSourceId,
        ds.dialect,
        connConfig,
        async (pool, resolvedAdapter) => {
          if (!resolvedAdapter.introspectSchema) {
            throw new DialectExecutionError(
              'DRIVER_UNAVAILABLE',
              `Dialect ${ds.dialect} does not support schema introspection`,
              ds.dialect,
              'introspectSchema',
            );
          }
          return resolvedAdapter.introspectSchema(pool, connConfig, signal);
        },
      );
    } catch (error) {
      const durationMs = Date.now() - startedAt;
      const errorCode =
        error instanceof DialectExecutionError ? error.code : 'CONNECTION_FAILED';
      const safeMessage =
        error instanceof Error ? redactSensitiveText(error.message) : 'Schema sync failed';
      await this.audit.recordOperationBestEffort({
        actorUserId: actor.userId,
        actorUsername: actor.username,
        action: 'data_source.sync_schema',
        resourceKind: 'data_source',
        resourceId: dataSourceId,
        outcome: 'failed',
        httpMethod: meta.httpMethod,
        httpPath: meta.httpPath,
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
        detail: {
          dialect: ds.dialect,
          errorCode,
          errorMessage: safeMessage,
          durationMs,
        },
      });
      mapDialectExecutionErrorToHttp(error);
    }

    const durationMs = Date.now() - startedAt;
    const now = this.clock.now();
    const tables = normalizeSnapshotTables(introspected.tables);
    const schemaFingerprint = computeSchemaFingerprint(tables);
    const truncated = Boolean(introspected.truncated);
    const truncatedBy =
      truncated && introspected.truncatedBy && introspected.truncatedBy.length > 0
        ? introspected.truncatedBy
        : truncated
          ? (['tables'] as SchemaSnapshotTruncatedBy[])
          : null;
    const status: SchemaSnapshotStatus = truncated ? 'partial' : 'ok';
    const columnCount = tables.reduce((sum, table) => sum + table.columns.length, 0);

    // Persist snapshot ONLY — never auto-add objects or columns to Approved Scope.
    await this.db.runInTransaction(async (manager) => {
      await this.db.query(
        `INSERT INTO abi_data_source_schema_snapshot (
           data_source_id,
           database_name,
           schema_fingerprint,
           status,
           truncated,
           truncated_by,
           tables,
           synced_by,
           synced_at
         )
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8, $9)
         ON CONFLICT (data_source_id) DO UPDATE SET
           database_name = EXCLUDED.database_name,
           schema_fingerprint = EXCLUDED.schema_fingerprint,
           status = EXCLUDED.status,
           truncated = EXCLUDED.truncated,
           truncated_by = EXCLUDED.truncated_by,
           tables = EXCLUDED.tables,
           synced_by = EXCLUDED.synced_by,
           synced_at = EXCLUDED.synced_at`,
        [
          dataSourceId,
          ds.database_name,
          schemaFingerprint,
          status,
          truncated,
          truncatedBy ? JSON.stringify(truncatedBy) : null,
          JSON.stringify(tables),
          actor.userId,
          now,
        ],
        manager,
      );

      await this.db.query(
        'UPDATE abi_data_source SET last_synced_at = $1 WHERE id = $2',
        [now, dataSourceId],
        manager,
      );

      await this.audit.recordOperation(
        {
          actorUserId: actor.userId,
          actorUsername: actor.username,
          action: 'data_source.sync_schema',
          resourceKind: 'data_source',
          resourceId: dataSourceId,
          outcome: 'allowed',
          httpMethod: meta.httpMethod,
          httpPath: meta.httpPath,
          ipAddress: meta.ipAddress,
          userAgent: meta.userAgent,
          detail: {
            dialect: ds.dialect,
            database: ds.database_name,
            status,
            tableCount: tables.length,
            columnCount,
            truncated,
            schemaFingerprint,
            durationMs,
          },
        },
        manager,
      );
    });

    return {
      dataSourceId,
      dialect: ds.dialect,
      database: ds.database_name,
      status,
      schemaFingerprint,
      fetchedAt: now.toISOString(),
      truncated,
      ...(truncatedBy ? { truncatedBy } : {}),
      tables,
    };
  }

  async getRawSchemaWithScope(
    dataSourceId: string,
    actor: AuthContext,
  ): Promise<RawSchemaWithScopeResponse> {
    const ds = await this.assertManageAccessAndLoad(
      dataSourceId,
      actor.userId,
      'data_source.read_raw_schema',
    );
    const [snapshotRow, approvedRows] = await Promise.all([
      this.loadSnapshotRow(dataSourceId),
      this.loadApprovedRows(dataSourceId),
    ]);

    const snapshot = snapshotRow ? rowToSnapshot(snapshotRow, ds.dialect) : null;
    const comparison = compareApprovedScopeWithSnapshot(
      approvedRows.map(rowToApprovedInput),
      snapshot?.tables ?? null,
    );

    return {
      snapshot,
      approvedColumns: comparison.entries,
      driftedEntries: comparison.driftedEntries,
    };
  }

  async getApprovedScope(
    dataSourceId: string,
    actor: AuthContext,
  ): Promise<ApprovedScopeResponse> {
    const ds = await this.assertManageAccessAndLoad(
      dataSourceId,
      actor.userId,
      'data_source.read_approved_scope',
    );
    const [snapshotRow, approvedRows] = await Promise.all([
      this.loadSnapshotRow(dataSourceId),
      this.loadApprovedRows(dataSourceId),
    ]);

    const snapshot = snapshotRow ? rowToSnapshot(snapshotRow, ds.dialect) : null;
    const comparison = compareApprovedScopeWithSnapshot(
      approvedRows.map(rowToApprovedInput),
      snapshot?.tables ?? null,
    );

    const updatedAt = approvedRows.reduce<Date | null>((latest, row) => {
      const current = row.approved_at instanceof Date ? row.approved_at : new Date(row.approved_at);
      return !latest || current > latest ? current : latest;
    }, null);

    return {
      dataSourceId,
      entries: comparison.entries,
      updatedAt: updatedAt ? updatedAt.toISOString() : null,
    };
  }

  async updateApprovedScope(
    dataSourceId: string,
    input: UpdateApprovedScopeRequest,
    actor: AuthContext,
    meta: MutationAuditMeta,
  ): Promise<ApprovedScopeResponse> {
    await this.assertManageAccessAndLoad(
      dataSourceId,
      actor.userId,
      'data_source.update_approved_scope',
    );

    const now = this.clock.now();

    const updated = await this.db.runInTransaction(async (manager) => {
      const dsRows = await this.db.query<{ id: string; dialect: DataSourceDialect }>(
        'SELECT id, dialect FROM abi_data_source WHERE id = $1 FOR UPDATE',
        [dataSourceId],
        manager,
      );
      const ds = dsRows[0];
      if (!ds) {
        throw new NotFoundException({
          errorCode: 'NOT_FOUND',
          messageKey: 'dataSource.notFound',
        });
      }

      const [snapshotRow, existingRows] = await Promise.all([
        this.loadSnapshotRow(dataSourceId, manager),
        this.loadApprovedRows(dataSourceId, manager),
      ]);

      const snapshot = snapshotRow ? rowToSnapshot(snapshotRow, ds.dialect) : null;
      const existingInputs = existingRows.map(rowToApprovedInput);

      const validation = validateApprovedScopeSelection(
        input.columns,
        snapshot?.tables ?? null,
        existingInputs,
      );
      if (!validation.ok) {
        throw new BadRequestException({
          errorCode: 'VALIDATION_ERROR',
          messageKey: 'dataSource.invalidApprovedColumn',
          errors: [
            {
              field: 'columns',
              message:
                validation.reason === 'wildcard'
                  ? `Wildcard identifier is forbidden: ${formatRefForAudit(validation.invalidRef)}`
                  : `Column not found in latest schema snapshot: ${formatRefForAudit(validation.invalidRef)}`,
            },
          ],
        });
      }

      const diff = diffApprovedScope(existingInputs, validation.normalized);

      if (diff.removed.length > 0) {
        for (const ref of diff.removed) {
          await this.db.query(
            `DELETE FROM abi_data_source_approved_column
             WHERE data_source_id = $1
               AND database_name = $2
               AND schema_name = $3
               AND table_name = $4
               AND column_name = $5`,
            [dataSourceId, ref.database, ref.schema, ref.table, ref.column],
            manager,
          );
        }
      }

      if (diff.added.length > 0) {
        const repo = manager.getRepository(DataSourceApprovedColumnEntity);
        const entities = diff.added.map((ref) =>
          repo.create({
            dataSourceId,
            databaseName: ref.database,
            schemaName: ref.schema,
            tableName: ref.table,
            columnName: ref.column,
            approvedBy: actor.userId,
            approvedAt: now,
          }),
        );
        await repo.save(entities);
      }

      await this.audit.recordOperation(
        {
          actorUserId: actor.userId,
          actorUsername: actor.username,
          action: 'data_source.update_approved_scope',
          resourceKind: 'data_source',
          resourceId: dataSourceId,
          outcome: 'allowed',
          httpMethod: meta.httpMethod,
          httpPath: meta.httpPath,
          ipAddress: meta.ipAddress,
          userAgent: meta.userAgent,
          detail: {
            beforeCount: existingInputs.length,
            afterCount: validation.normalized.length,
            addedCount: diff.added.length,
            removedCount: diff.removed.length,
            added: diff.added.slice(0, MAX_AUDIT_DIFF_ENTRIES).map(formatRefForAudit),
            removed: diff.removed.slice(0, MAX_AUDIT_DIFF_ENTRIES).map(formatRefForAudit),
            diffTruncated:
              diff.added.length > MAX_AUDIT_DIFF_ENTRIES ||
              diff.removed.length > MAX_AUDIT_DIFF_ENTRIES,
          },
        },
        manager,
      );

      const finalRows = await this.loadApprovedRows(dataSourceId, manager);
      const comparison = compareApprovedScopeWithSnapshot(
        finalRows.map(rowToApprovedInput),
        snapshot?.tables ?? null,
      );
      const updatedAt = finalRows.reduce<Date | null>((latest, row) => {
        const current =
          row.approved_at instanceof Date ? row.approved_at : new Date(row.approved_at);
        return !latest || current > latest ? current : latest;
      }, null);

      return {
        dataSourceId,
        entries: comparison.entries,
        updatedAt: updatedAt ? updatedAt.toISOString() : null,
      };
    });

    return updated;
  }

  /**
   * Consumer-facing catalog endpoint: strictly enforces `data_source.use` ∩
   * `Resource Grant(data_source, id, 'use')` and active status (NO manage bypass).
   */
  async getCatalog(
    dataSourceId: string,
    actor: AuthContext,
  ): Promise<DataSourceCatalogResponse> {
    const ds = await this.loadDataSourceConnRowOrThrow(dataSourceId);
    const canUse = await this.authz.hasResourceAccess({
      userId: actor.userId,
      requiredPermission: 'data_source.use',
      resourceKind: 'data_source',
      resourceId: dataSourceId,
      action: 'use',
    });

    if (!canUse) {
      throw new ForbiddenException({
        errorCode: 'FORBIDDEN',
        messageKey: 'dataSource.permissionDenied',
        auditContext: {
          action: 'data_source.read_catalog',
          resourceKind: 'data_source',
          resourceId: dataSourceId,
        },
      });
    }

    if (ds.status !== 'active') {
      throw new ConflictException({
        errorCode: 'CONFLICT',
        messageKey: 'dataSource.disabled',
      });
    }

    const projection = await this.loadApprovedActiveCatalog(dataSourceId);
    return {
      dataSourceId: projection.dataSourceId,
      dialect: projection.dialect,
      database: projection.database,
      syncedAt: projection.syncedAt,
      tables: projection.tables,
    };
  }

  /**
   * Internal reusable loader for M2-6 Controlled Query gate and M2-7 Demo Source.
   * Callers MUST enforce authorization and source status before invoking.
   */
  async loadApprovedActiveCatalog(
    dataSourceId: string,
    manager?: EntityManager,
  ): Promise<ApprovedActiveCatalogProjection> {
    const ds = await this.loadDataSourceConnRowOrThrow(dataSourceId, manager);
    const [snapshotRow, approvedRows] = await Promise.all([
      this.loadSnapshotRow(dataSourceId, manager),
      this.loadApprovedRows(dataSourceId, manager),
    ]);

    const snapshot = snapshotRow ? rowToSnapshot(snapshotRow, ds.dialect) : null;
    const approvedInputs = approvedRows.map(rowToApprovedInput);
    const comparison = compareApprovedScopeWithSnapshot(
      approvedInputs,
      snapshot?.tables ?? null,
    );
    const activeEntries = comparison.entries.filter((entry) => entry.driftStatus === 'active');
    const tables = projectActiveCatalogTables(
      ds.dialect,
      snapshot?.tables ?? null,
      approvedInputs,
    );

    return {
      dataSourceId,
      dialect: ds.dialect,
      database: ds.database_name,
      status: ds.status,
      syncedAt: snapshot ? snapshot.fetchedAt : null,
      tables,
      activeEntries,
      driftedEntries: comparison.driftedEntries,
    };
  }

  async loadRawSchemaSnapshot(
    dataSourceId: string,
    manager?: EntityManager,
  ): Promise<SchemaSnapshot | null> {
    const ds = await this.loadDataSourceConnRowOrThrow(dataSourceId, manager);
    const snapshotRow = await this.loadSnapshotRow(dataSourceId, manager);
    return snapshotRow ? rowToSnapshot(snapshotRow, ds.dialect) : null;
  }

  private async assertManageAccessAndLoad(
    dataSourceId: string,
    userId: string,
    auditAction: string,
  ): Promise<DataSourceConnRow> {
    const ds = await this.loadDataSourceConnRowOrThrow(dataSourceId);
    const canManage = await this.authz.hasResourceAccess({
      userId,
      requiredPermission: 'data_source.manage',
      resourceKind: 'data_source',
      resourceId: dataSourceId,
      action: 'manage',
    });

    if (!canManage) {
      throw new ForbiddenException({
        errorCode: 'FORBIDDEN',
        messageKey: 'dataSource.permissionDenied',
        auditContext: {
          action: auditAction,
          resourceKind: 'data_source',
          resourceId: dataSourceId,
        },
      });
    }

    return ds;
  }

  private async loadDataSourceConnRowOrThrow(
    dataSourceId: string,
    manager?: EntityManager,
  ): Promise<DataSourceConnRow> {
    const rows = await this.db.query<DataSourceConnRow>(
      `SELECT
         id, name, dialect, status, host, port, database_name, default_schema,
         username, tls_enabled, tls_allow_self_signed, connect_timeout_ms, pool_max
       FROM abi_data_source
       WHERE id = $1`,
      [dataSourceId],
      manager,
    );
    const row = rows[0];
    if (!row) {
      throw new NotFoundException({
        errorCode: 'NOT_FOUND',
        messageKey: 'dataSource.notFound',
      });
    }
    return row;
  }

  private async loadSnapshotRow(
    dataSourceId: string,
    manager?: EntityManager,
  ): Promise<SchemaSnapshotDbRow | null> {
    const rows = await this.db.query<SchemaSnapshotDbRow>(
      `SELECT
         data_source_id, database_name, schema_fingerprint, status,
         truncated, truncated_by, tables, synced_at
       FROM abi_data_source_schema_snapshot
       WHERE data_source_id = $1`,
      [dataSourceId],
      manager,
    );
    return rows[0] ?? null;
  }

  private async loadApprovedRows(
    dataSourceId: string,
    manager?: EntityManager,
  ): Promise<ApprovedColumnDbRow[]> {
    return this.db.query<ApprovedColumnDbRow>(
      `SELECT
         database_name, schema_name, table_name, column_name, approved_by, approved_at
       FROM abi_data_source_approved_column
       WHERE data_source_id = $1
       ORDER BY database_name ASC, schema_name ASC, table_name ASC, column_name ASC`,
      [dataSourceId],
      manager,
    );
  }

  private async loadDecryptedPassword(dataSourceId: string): Promise<string | null> {
    const rows = await this.db.query<{
      secret_kind: 'database_password' | 'tls_private_key';
      key_version: string;
      algorithm: 'aes-256-gcm';
      iv: string;
      auth_tag: string;
      ciphertext: string;
    }>(
      `SELECT secret_kind, key_version, algorithm, iv, auth_tag, ciphertext
       FROM abi_data_source_secret
       WHERE data_source_id = $1`,
      [dataSourceId],
    );
    const row = rows[0];
    if (!row) {
      return null;
    }
    return this.secrets.decrypt(
      dataSourceId,
      {
        keyVersion: row.key_version as 'v1',
        algorithm: row.algorithm,
        iv: row.iv,
        authTag: row.auth_tag,
        ciphertext: row.ciphertext,
      },
      row.secret_kind,
    );
  }
}
