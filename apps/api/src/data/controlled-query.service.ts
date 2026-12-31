import { createHash } from 'node:crypto';
import {
  CONNECTION_LIMITS,
  type ApprovedScopeColumnRef,
  type ControlledQueryRequest,
  type ControlledQueryResponse,
  type DataSourceDialect,
  type DataSourceEgressPolicy,
  type DataSourceStatus,
  type SchemaSnapshot,
} from '@abi/shared';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { PlatformDatabaseService } from '../core/database/platform-database.service.js';
import type { MutationAuditMeta } from '../core/http/mutation-meta.js';
import { redactSensitiveText } from '../core/security/redact.js';
import { AuthorizationService, type AuthContext } from '../identity/index.js';
import { AuditWriteService } from '../system/audit/audit-write.service.js';
import { ConnectionSecurityGuardService } from './connection-security-guard.service.js';
import { ControlledQueryConcurrencyService } from './controlled-query-concurrency.service.js';
import { DataSourceSchemaService } from './data-source-schema.service.js';
import { DataSourceSecretService } from './data-source-secret.service.js';
import { mapDialectExecutionErrorToHttp } from './data-sources.service.js';
import type { DialectConnectionConfig } from './dialects/dialect-adapter.js';
import { DialectExecutionError } from './dialects/dialect-error.js';
import { DialectRegistryService } from './dialects/dialect-registry.service.js';
import { compileNamedParams } from './dialects/sql-param-compiler.js';
import {
  assertReadOnlySql,
  stripSingleTrailingSemicolon,
} from './dialects/sql-read-only-policy.js';
import { ExternalPoolManagerService } from './pool-manager/external-pool-manager.service.js';
import { validateSqlApprovedScopeWithRefs } from './sql-scope-gate.js';

export const MAX_AUDIT_SQL_SNIPPET_LENGTH = 500;

interface DataSourceQueryRow {
  id: string;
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

export type ControlledQueryChannel = 'sql_workbench' | 'agent_explore';

export interface ControlledQueryExecutionMetadata {
  readonly dataSourceName: string;
  readonly dialect: DataSourceDialect;
  readonly database: string;
  readonly egressPolicy: DataSourceEgressPolicy;
  readonly sqlFingerprint: string;
  readonly paramNames: readonly string[];
  readonly referencedColumns: readonly ApprovedScopeColumnRef[];
}

export interface ExecuteControlledQueryOptions {
  readonly channel?: ControlledQueryChannel;
  readonly onExecutionMetadata?: (meta: ControlledQueryExecutionMetadata) => void;
}

export type ControlledQueryAuditExecutionStatus =
  | 'succeeded'
  | 'timeout'
  | 'cancelled'
  | 'error'
  | 'denied';

export function computeSqlFingerprint(sql: string): string {
  return createHash('sha256').update(sql.trim(), 'utf8').digest('hex');
}

export function buildRedactedSqlSnippet(
  sql: string,
  maxLength = MAX_AUDIT_SQL_SNIPPET_LENGTH,
): string {
  const collapsed = sql.replace(/\s+/g, ' ').trim();
  const redacted = redactSensitiveText(collapsed);
  if (redacted.length <= maxLength) {
    return redacted;
  }
  return `${redacted.slice(0, maxLength)}...`;
}

function buildAllKnownColumnsMap(
  snapshot: SchemaSnapshot | null,
): Map<string, Set<string>> | undefined {
  if (!snapshot) return undefined;
  const map = new Map<string, Set<string>>();
  for (const table of snapshot.tables) {
    const key = `${table.database.toLowerCase()}.${table.schema.toLowerCase()}.${table.name.toLowerCase()}`;
    const cols = new Set<string>();
    for (const col of table.columns) {
      cols.add(col.name.toLowerCase());
    }
    map.set(key, cols);
  }
  return map;
}

function clampMaxRows(value: number | undefined): number {
  const candidate = value ?? CONNECTION_LIMITS.defaultMaxRows;
  return Math.min(
    CONNECTION_LIMITS.maxMaxRows,
    Math.max(CONNECTION_LIMITS.minMaxRows, Math.floor(candidate)),
  );
}

function clampTimeoutMs(value: number | undefined): number {
  const candidate = value ?? CONNECTION_LIMITS.defaultTimeoutMs;
  return Math.min(
    CONNECTION_LIMITS.maxTimeoutMs,
    Math.max(CONNECTION_LIMITS.minTimeoutMs, Math.floor(candidate)),
  );
}

@Injectable()
export class ControlledQueryService {
  constructor(
    @Inject(PlatformDatabaseService) private readonly db: PlatformDatabaseService,
    @Inject(AuthorizationService) private readonly authz: AuthorizationService,
    @Inject(DataSourceSchemaService) private readonly schemaService: DataSourceSchemaService,
    @Inject(DataSourceSecretService) private readonly secrets: DataSourceSecretService,
    @Inject(ConnectionSecurityGuardService)
    private readonly securityGuard: ConnectionSecurityGuardService,
    @Inject(DialectRegistryService) private readonly dialectRegistry: DialectRegistryService,
    @Inject(ExternalPoolManagerService) private readonly poolManager: ExternalPoolManagerService,
    @Inject(ControlledQueryConcurrencyService)
    private readonly concurrency: ControlledQueryConcurrencyService,
    @Inject(AuditWriteService) private readonly audit: AuditWriteService,
  ) {}

  async executeQuery(
    dataSourceId: string,
    input: ControlledQueryRequest,
    actor: AuthContext,
    meta: MutationAuditMeta,
    signal?: AbortSignal,
    options?: ExecuteControlledQueryOptions,
  ): Promise<ControlledQueryResponse> {
    const channel: ControlledQueryChannel = options?.channel ?? 'sql_workbench';
    const requiredChannelPermission =
      channel === 'agent_explore' ? 'chat.use' : 'sql_workbench.use';
    const maxRows = clampMaxRows(input.maxRows);
    const timeoutMs = clampTimeoutMs(input.timeoutMs);
    const sqlFingerprint = computeSqlFingerprint(input.sql);
    const sqlSnippet = buildRedactedSqlSnippet(input.sql);

    const baseDetail = {
      channel,
      sqlFingerprint,
      sqlSnippet,
      maxRows,
      timeoutMs,
    };

    // 1. Strict server-side authorization:
    //    - sql_workbench: data_source.use ∩ sql_workbench.use ∩ Resource Grant(use)
    //    - agent_explore: data_source.use ∩ chat.use ∩ Resource Grant(use)
    //    NO admin/manage bypass. Throw with auditContext so ForbiddenAuditListener writes a single audit row.
    const effectivePermissions = new Set(await this.authz.getEffectivePermissions(actor.userId));
    const missingPermissions: string[] = [];
    if (!effectivePermissions.has('data_source.use')) {
      missingPermissions.push('data_source.use');
    }
    if (!effectivePermissions.has(requiredChannelPermission)) {
      missingPermissions.push(requiredChannelPermission);
    }
    if (missingPermissions.length > 0) {
      throw new ForbiddenException({
        errorCode: 'FORBIDDEN',
        messageKey: 'dataSource.permissionDenied',
        auditContext: {
          action: 'data_source.controlled_query',
          resourceKind: 'data_source',
          resourceId: dataSourceId,
          executionStatus: 'denied' satisfies ControlledQueryAuditExecutionStatus,
          reason: 'missing_function_permission',
          missingPermissions,
          rowCount: 0,
          truncated: false,
          elapsedMs: 0,
          ...baseDetail,
        },
      });
    }

    const hasUseGrant = await this.authz.hasResourceAccess({
      userId: actor.userId,
      requiredPermission: 'data_source.use',
      resourceKind: 'data_source',
      resourceId: dataSourceId,
      action: 'use',
    });
    if (!hasUseGrant) {
      throw new ForbiddenException({
        errorCode: 'FORBIDDEN',
        messageKey: 'dataSource.permissionDenied',
        auditContext: {
          action: 'data_source.controlled_query',
          resourceKind: 'data_source',
          resourceId: dataSourceId,
          executionStatus: 'denied' satisfies ControlledQueryAuditExecutionStatus,
          reason: 'missing_resource_grant',
          rowCount: 0,
          truncated: false,
          elapsedMs: 0,
          ...baseDetail,
        },
      });
    }

    // 2. Load data source and ensure active status.
    const ds = await this.loadDataSourceOrThrow(dataSourceId);
    if (ds.status !== 'active') {
      await this.recordQueryAudit(actor, meta, dataSourceId, 'denied', {
        ...baseDetail,
        dialect: ds.dialect,
        executionStatus: 'denied',
        reason: 'data_source_disabled',
        rowCount: 0,
        truncated: false,
        elapsedMs: 0,
      });
      throw new ConflictException({
        errorCode: 'CONFLICT',
        messageKey: 'dataSource.disabled',
      });
    }

    // 3. Layer 1a: static read-only lexical policy.
    try {
      assertReadOnlySql(ds.dialect, input.sql);
    } catch (error) {
      const safeMessage =
        error instanceof Error ? redactSensitiveText(error.message) : 'Read-only policy violation';
      await this.recordQueryAudit(actor, meta, dataSourceId, 'denied', {
        ...baseDetail,
        dialect: ds.dialect,
        executionStatus: 'denied',
        reason: 'read_only_violation',
        errorCode: 'READ_ONLY_VIOLATION',
        errorMessage: safeMessage.slice(0, 300),
        rowCount: 0,
        truncated: false,
        elapsedMs: 0,
      });
      throw new BadRequestException({
        errorCode: 'VALIDATION_ERROR',
        messageKey: 'controlledQuery.readOnlyViolation',
        message: safeMessage,
      });
    }

    // 4. Layer 1b: fail-closed column-level Approved Scope static gate.
    const [approvedCatalog, rawSnapshot] = await Promise.all([
      this.schemaService.loadApprovedActiveCatalog(dataSourceId),
      this.schemaService.loadRawSchemaSnapshot(dataSourceId),
    ]);
    const scopeCheck = validateSqlApprovedScopeWithRefs({
      dialect: ds.dialect,
      database: ds.database_name,
      sql: input.sql,
      activeEntries: approvedCatalog.activeEntries,
      driftedEntries: approvedCatalog.driftedEntries,
      allKnownColumnsByTable: buildAllKnownColumnsMap(rawSnapshot),
    });
    if (!scopeCheck.ok) {
      await this.recordQueryAudit(actor, meta, dataSourceId, 'denied', {
        ...baseDetail,
        dialect: ds.dialect,
        executionStatus: 'denied',
        reason: scopeCheck.code.toLowerCase(),
        errorCode: scopeCheck.code,
        errorMessage: scopeCheck.message.slice(0, 300),
        rowCount: 0,
        truncated: false,
        elapsedMs: 0,
      });
      throw new BadRequestException({
        errorCode: 'VALIDATION_ERROR',
        messageKey: scopeCheck.messageKey,
        message: scopeCheck.message,
      });
    }

    // 5. Validate & compile named parameters (pre-flight; audit paramNames only, NEVER values).
    let paramNames: string[] = [];
    try {
      const innerSql = stripSingleTrailingSemicolon(ds.dialect, input.sql);
      const compiled = compileNamedParams(ds.dialect, innerSql, input.params);
      paramNames = compiled.paramNames;
    } catch (error) {
      const safeMessage =
        error instanceof Error ? redactSensitiveText(error.message) : 'Invalid query parameters';
      await this.recordQueryAudit(actor, meta, dataSourceId, 'denied', {
        ...baseDetail,
        dialect: ds.dialect,
        executionStatus: 'denied',
        reason: 'invalid_param',
        errorCode: error instanceof DialectExecutionError ? error.code : 'INVALID_PARAM',
        errorMessage: safeMessage.slice(0, 300),
        rowCount: 0,
        truncated: false,
        elapsedMs: 0,
      });
      throw new BadRequestException({
        errorCode: 'VALIDATION_ERROR',
        messageKey: 'controlledQuery.invalidParam',
        message: safeMessage,
      });
    }

    const detailWithParams = {
      ...baseDetail,
      dialect: ds.dialect,
      ...(paramNames.length > 0 ? { paramNames } : {}),
    };

    options?.onExecutionMetadata?.({
      dataSourceName: approvedCatalog.name,
      dialect: ds.dialect,
      database: ds.database_name,
      egressPolicy: approvedCatalog.egressPolicy,
      sqlFingerprint,
      paramNames,
      referencedColumns: scopeCheck.referencedColumns,
    });

    // 6. Verify dialect driver availability before building connections.
    const adapter = this.dialectRegistry.getAdapter(ds.dialect);
    const capability = adapter ? await adapter.getCapabilities() : null;
    if (!adapter || !capability || !capability.available) {
      await this.recordQueryAudit(actor, meta, dataSourceId, 'failed', {
        ...detailWithParams,
        executionStatus: 'error',
        errorCode: 'DRIVER_UNAVAILABLE',
        rowCount: 0,
        truncated: false,
        elapsedMs: 0,
      });
      throw new ServiceUnavailableException({
        errorCode: 'SERVICE_UNAVAILABLE',
        messageKey: 'dataSource.driverUnavailable',
      });
    }

    // 7. Validate connection target security & decrypt credential.
    let connConfig: DialectConnectionConfig;
    try {
      await this.securityGuard.validateTarget({
        host: ds.host,
        port: ds.port,
        database: ds.database_name,
        defaultSchema: ds.default_schema,
        username: ds.username,
      });
      const password = await this.secrets.loadDecryptedPassword(dataSourceId);
      connConfig = {
        host: ds.host,
        port: ds.port,
        database: ds.database_name,
        defaultSchema: ds.default_schema,
        username: ds.username,
        password,
        tlsEnabled: ds.tls_enabled,
        tlsAllowSelfSigned: ds.tls_allow_self_signed,
        connectTimeoutMs: ds.connect_timeout_ms,
        poolMax: ds.pool_max,
      };
    } catch (error) {
      const safeMessage =
        error instanceof Error ? redactSensitiveText(error.message) : 'Connection validation failed';
      await this.recordQueryAudit(actor, meta, dataSourceId, 'denied', {
        ...detailWithParams,
        executionStatus: 'denied',
        reason: 'connection_guard_rejected',
        errorMessage: safeMessage.slice(0, 300),
        rowCount: 0,
        truncated: false,
        elapsedMs: 0,
      });
      throw error;
    }

    // 8. Acquire in-memory per-user / global concurrency slot.
    const lease = this.concurrency.tryAcquire(actor.userId);
    if (!lease.ok) {
      await this.recordQueryAudit(actor, meta, dataSourceId, 'denied', {
        ...detailWithParams,
        executionStatus: 'denied',
        reason: lease.reason,
        errorCode: 'CONCURRENCY_LIMITED',
        rowCount: 0,
        truncated: false,
        elapsedMs: 0,
      });
      throw new HttpException(
        {
          errorCode: 'RATE_LIMITED',
          messageKey: 'controlledQuery.concurrencyLimited',
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    // 9. Execute with combined AbortSignal (HTTP disconnect + timeout safety net).
    //    Start elapsed clock AFTER platform metadata & credential resolution.
    const startedAt = Date.now();
    const execController = new AbortController();
    let timedOut = false;
    let clientCancelled = signal?.aborted === true;

    const onClientAbort = () => {
      clientCancelled = true;
      execController.abort();
    };
    if (signal) {
      if (signal.aborted) {
        execController.abort();
      } else {
        signal.addEventListener('abort', onClientAbort, { once: true });
      }
    }

    const timeoutHandle = setTimeout(() => {
      if (!execController.signal.aborted) {
        timedOut = true;
        execController.abort();
      }
    }, timeoutMs);

    try {
      const result = await this.poolManager.withPool(
        dataSourceId,
        ds.dialect,
        connConfig,
        async (pool, resolvedAdapter) => {
          if (!resolvedAdapter.executeQuery) {
            throw new DialectExecutionError(
              'DRIVER_UNAVAILABLE',
              `Dialect ${ds.dialect} does not support controlled queries`,
              ds.dialect,
              'executeQuery',
            );
          }
          return resolvedAdapter.executeQuery(pool, {
            sql: input.sql,
            params: input.params,
            maxRows,
            timeoutMs,
            signal: execController.signal,
          });
        },
      );

      const elapsedMs = Date.now() - startedAt;
      const rowCount = result.rows.length;

      // Record allowed execution — NEVER result rows or parameter values.
      await this.recordQueryAudit(actor, meta, dataSourceId, 'allowed', {
        ...detailWithParams,
        executionStatus: 'succeeded',
        rowCount,
        truncated: result.truncated,
        elapsedMs,
        columnCount: result.columns.length,
      });

      return {
        dataSourceId,
        dialect: ds.dialect,
        columns: result.columns,
        rows: result.rows,
        rowCount,
        truncated: result.truncated,
        durationMs: elapsedMs,
        executionStatus: 'completed',
      };
    } catch (error) {
      const elapsedMs = Date.now() - startedAt;
      const isTimeout =
        timedOut || (error instanceof DialectExecutionError && error.code === 'TIMEOUT');
      const isCancelled =
        !isTimeout &&
        (clientCancelled ||
          signal?.aborted === true ||
          (error instanceof DialectExecutionError && error.code === 'QUERY_CANCELLED'));
      const isReadOnly =
        error instanceof DialectExecutionError && error.code === 'READ_ONLY_VIOLATION';

      const executionStatus: ControlledQueryAuditExecutionStatus = isTimeout
        ? 'timeout'
        : isCancelled
          ? 'cancelled'
          : isReadOnly
            ? 'denied'
            : 'error';
      const outcome = isReadOnly ? 'denied' : 'failed';
      const errorCode =
        isTimeout
          ? 'TIMEOUT'
          : isCancelled
            ? 'QUERY_CANCELLED'
            : error instanceof DialectExecutionError
              ? error.code
              : 'QUERY_FAILED';
      const safeMessage =
        error instanceof Error ? redactSensitiveText(error.message) : 'Query execution failed';

      await this.recordQueryAudit(actor, meta, dataSourceId, outcome, {
        ...detailWithParams,
        executionStatus,
        errorCode,
        errorMessage: safeMessage.slice(0, 300),
        rowCount: 0,
        truncated: false,
        elapsedMs,
      });

      if (isTimeout) {
        throw new ServiceUnavailableException({
          errorCode: 'SERVICE_UNAVAILABLE',
          messageKey: 'controlledQuery.timeout',
        });
      }
      if (isCancelled) {
        throw new ConflictException({
          errorCode: 'CONFLICT',
          messageKey: 'controlledQuery.cancelled',
        });
      }
      if (isReadOnly) {
        throw new BadRequestException({
          errorCode: 'VALIDATION_ERROR',
          messageKey: 'controlledQuery.readOnlyViolation',
          message: safeMessage,
        });
      }
      if (error instanceof DialectExecutionError && error.code === 'QUERY_FAILED') {
        throw new BadRequestException({
          errorCode: 'VALIDATION_ERROR',
          messageKey: 'controlledQuery.failed',
          message: safeMessage,
          ...(error.sqlLocation ? { sqlLocation: error.sqlLocation } : {}),
        });
      }
      return mapDialectExecutionErrorToHttp(error);
    } finally {
      clearTimeout(timeoutHandle);
      signal?.removeEventListener('abort', onClientAbort);
      lease.release();
    }
  }

  private async recordQueryAudit(
    actor: AuthContext,
    meta: MutationAuditMeta,
    dataSourceId: string,
    outcome: 'allowed' | 'denied' | 'failed',
    detail: Record<string, unknown>,
  ): Promise<void> {
    await this.audit.recordOperationBestEffort({
      actorUserId: actor.userId,
      actorUsername: actor.username,
      action: 'data_source.controlled_query',
      resourceKind: 'data_source',
      resourceId: dataSourceId,
      outcome,
      httpMethod: meta.httpMethod,
      httpPath: meta.httpPath,
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
      detail,
    });
  }

  private async loadDataSourceOrThrow(dataSourceId: string): Promise<DataSourceQueryRow> {
    const rows = await this.db.query<DataSourceQueryRow>(
      `SELECT
         id, dialect, status, host, port, database_name, default_schema,
         username, tls_enabled, tls_allow_self_signed, connect_timeout_ms, pool_max
       FROM abi_data_source
       WHERE id = $1`,
      [dataSourceId],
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
}
