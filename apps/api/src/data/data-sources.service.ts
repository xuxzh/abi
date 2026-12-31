import {
  DEFAULT_DATA_SOURCE_EGRESS_POLICY,
  defaultDialectSchema,
  type ConnectionVerificationStatus,
  type CreateDataSourceRequest,
  type DataSourceDialect,
  type DataSourceEgressPolicy,
  type DataSourceListQuery,
  type DataSourceListResponse,
  type DataSourceStatus,
  type DataSourceSummary,
  type DialectCapabilities,
  type DialectErrorCode,
  type TestDataSourceConnectionRequest,
  type TestDataSourceConnectionResponse,
  type UpdateDataSourceRequest,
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
import type { EntityManager } from 'typeorm';
import { CLOCK, type Clock } from '../core/clock/clock.js';
import { DataSourceSecretEntity } from '../core/database/entities/data-source-secret.entity.js';
import { DataSourceEntity } from '../core/database/entities/data-source.entity.js';
import { ResourceGrantEntity } from '../core/database/entities/resource-grant.entity.js';
import { PlatformDatabaseService } from '../core/database/platform-database.service.js';
import type { MutationAuditMeta } from '../core/http/mutation-meta.js';
import { redactSensitiveText } from '../core/security/redact.js';
import {
  AuthorizationService,
  RateLimitService,
  type AuthContext,
} from '../identity/index.js';
import { AuditWriteService } from '../system/audit/audit-write.service.js';
import { ConnectionSecurityGuardService } from './connection-security-guard.service.js';
import { deleteDataSourceCascadeInTx } from './data-source-cascade.js';
import { DataSourceSecretService } from './data-source-secret.service.js';
import {
  toDataSourceSummary,
  type DataSourceSummarySource,
} from './data-source-summary.projection.js';
import { DialectExecutionError } from './dialects/dialect-error.js';
import type { DialectConnectionConfig } from './dialects/dialect-adapter.js';
import { DialectRegistryService } from './dialects/dialect-registry.service.js';
import { ExternalPoolManagerService } from './pool-manager/external-pool-manager.service.js';

interface DataSourceDbRow {
  id: string;
  name: string;
  dialect: DataSourceDialect;
  status: DataSourceStatus;
  is_demo: boolean;
  egress_policy: DataSourceEgressPolicy;
  allow_export: boolean;
  host: string;
  port: number;
  database_name: string;
  default_schema: string | null;
  username: string;
  tls_enabled: boolean;
  tls_allow_self_signed: boolean;
  connect_timeout_ms: number;
  pool_max: number;
  read_only_verified: boolean;
  connection_verification_status: ConnectionVerificationStatus;
  last_tested_at: Date | string | null;
  last_test_duration_ms: number | null;
  last_test_server_version: string | null;
  last_test_error_code: DialectErrorCode | null;
  last_synced_at: Date | string | null;
  config_version: number;
  created_at: Date | string;
  updated_at: Date | string;
  has_password: boolean;
  has_manage_grant?: boolean;
  has_use_grant?: boolean;
}

export interface DeleteDataSourceResponse {
  readonly id: string;
  readonly deleted: true;
  readonly revokedGrantCount: number;
}

export class DataSourceRateLimitException extends HttpException {
  constructor(readonly retryAfterSeconds: number) {
    super(
      {
        errorCode: 'RATE_LIMITED',
        messageKey: 'dataSource.rateLimited',
      },
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }
}

/**
 * Maps dialect-level execution errors to controlled HTTP exceptions without
 * leaking credentials or raw driver stack traces.
 */
export function mapDialectExecutionErrorToHttp(error: unknown): never {
  if (error instanceof DialectExecutionError) {
    switch (error.code) {
      case 'DRIVER_UNAVAILABLE':
        throw new ServiceUnavailableException({
          errorCode: 'SERVICE_UNAVAILABLE',
          messageKey: 'dataSource.driverUnavailable',
        });
      case 'PERMISSION_DENIED':
        throw new ForbiddenException({
          errorCode: 'FORBIDDEN',
          messageKey: 'dataSource.permissionDenied',
        });
      case 'CONCURRENCY_LIMITED':
        throw new HttpException(
          {
            errorCode: 'RATE_LIMITED',
            messageKey: 'controlledQuery.concurrencyLimited',
          },
          HttpStatus.TOO_MANY_REQUESTS,
        );
      case 'CONNECTION_FAILED':
        throw new ServiceUnavailableException({
          errorCode: 'DATABASE_UNAVAILABLE',
          messageKey: 'dataSource.connectionFailed',
        });
      case 'AUTH_FAILED':
        throw new ServiceUnavailableException({
          errorCode: 'DATABASE_UNAVAILABLE',
          messageKey: 'dataSource.authFailed',
        });
      case 'TLS_FAILED':
        throw new ServiceUnavailableException({
          errorCode: 'DATABASE_UNAVAILABLE',
          messageKey: 'dataSource.tlsFailed',
        });
      case 'TIMEOUT':
        throw new ServiceUnavailableException({
          errorCode: 'SERVICE_UNAVAILABLE',
          messageKey: 'dataSource.timeout',
        });
      case 'DATABASE_NOT_FOUND':
        throw new ServiceUnavailableException({
          errorCode: 'DATABASE_UNAVAILABLE',
          messageKey: 'dataSource.databaseNotFound',
        });
      case 'QUERY_CANCELLED':
        throw new ConflictException({
          errorCode: 'CONFLICT',
          messageKey: 'controlledQuery.cancelled',
        });
      case 'READ_ONLY_VIOLATION':
        throw new BadRequestException({
          errorCode: 'VALIDATION_ERROR',
          messageKey: 'controlledQuery.readOnlyViolation',
        });
      default:
        break;
    }
  }
  throw error;
}

const DATA_SOURCE_COLUMNS = `
  ds.id,
  ds.name,
  ds.dialect,
  ds.status,
  ds.is_demo,
  ds.egress_policy,
  ds.allow_export,
  ds.host,
  ds.port,
  ds.database_name,
  ds.default_schema,
  ds.username,
  ds.tls_enabled,
  ds.tls_allow_self_signed,
  ds.connect_timeout_ms,
  ds.pool_max,
  ds.read_only_verified,
  ds.connection_verification_status,
  ds.last_tested_at,
  ds.last_test_duration_ms,
  ds.last_test_server_version,
  ds.last_test_error_code,
  ds.last_synced_at,
  ds.config_version,
  ds.created_at,
  ds.updated_at,
  EXISTS (
    SELECT 1 FROM abi_data_source_secret s WHERE s.data_source_id = ds.id
  ) AS has_password
`;

function rowToSummarySource(row: DataSourceDbRow): DataSourceSummarySource {
  return {
    id: row.id,
    name: row.name,
    dialect: row.dialect,
    status: row.status,
    isDemo: row.is_demo,
    egressPolicy: row.egress_policy,
    allowExport: Boolean(row.allow_export),
    host: row.host,
    port: row.port,
    databaseName: row.database_name,
    defaultSchema: row.default_schema,
    username: row.username,
    tlsEnabled: row.tls_enabled,
    tlsAllowSelfSigned: row.tls_allow_self_signed,
    connectTimeoutMs: row.connect_timeout_ms,
    poolMax: row.pool_max,
    readOnlyVerified: row.read_only_verified,
    connectionVerificationStatus: row.connection_verification_status,
    lastTestedAt: row.last_tested_at,
    lastTestServerVersion: row.last_test_server_version,
    lastTestErrorCode: row.last_test_error_code,
    lastSyncedAt: row.last_synced_at,
    configVersion: row.config_version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function entityToSummarySource(entity: DataSourceEntity): DataSourceSummarySource {
  return {
    id: entity.id,
    name: entity.name,
    dialect: entity.dialect,
    status: entity.status,
    isDemo: entity.isDemo,
    egressPolicy: entity.egressPolicy,
    allowExport: entity.allowExport,
    host: entity.host,
    port: entity.port,
    databaseName: entity.databaseName,
    defaultSchema: entity.defaultSchema,
    username: entity.username,
    tlsEnabled: entity.tlsEnabled,
    tlsAllowSelfSigned: entity.tlsAllowSelfSigned,
    connectTimeoutMs: entity.connectTimeoutMs,
    poolMax: entity.poolMax,
    readOnlyVerified: entity.readOnlyVerified,
    connectionVerificationStatus: entity.connectionVerificationStatus,
    lastTestedAt: entity.lastTestedAt,
    lastTestServerVersion: entity.lastTestServerVersion,
    lastTestErrorCode: entity.lastTestErrorCode,
    lastSyncedAt: entity.lastSyncedAt,
    configVersion: entity.configVersion,
    createdAt: entity.createdAt,
    updatedAt: entity.updatedAt,
  };
}

function buildCapabilityMap(
  capabilities: readonly DialectCapabilities[],
): Map<DataSourceDialect, DialectCapabilities> {
  const map = new Map<DataSourceDialect, DialectCapabilities>();
  for (const cap of capabilities) {
    map.set(cap.dialect, cap);
  }
  return map;
}

function escapeLikePattern(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_');
}

@Injectable()
export class DataSourcesService {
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
    @Inject(RateLimitService) private readonly rateLimits: RateLimitService,
    @Inject(AuditWriteService) private readonly audit: AuditWriteService,
  ) {}

  async list(query: DataSourceListQuery, actor: AuthContext): Promise<DataSourceListResponse> {
    const permissions = new Set(await this.authz.getEffectivePermissions(actor.userId));
    const hasManagePerm = permissions.has('data_source.manage');
    const hasUsePerm = permissions.has('data_source.use');

    if (!hasManagePerm && !hasUsePerm) {
      return {
        items: [],
        total: 0,
        page: query.page,
        pageSize: query.pageSize,
      };
    }

    const manageGrantExists = `EXISTS (
      SELECT 1 FROM abi_resource_grant rg
      WHERE rg.revoked_at IS NULL
        AND rg.resource_kind = 'data_source'
        AND rg.action = 'manage'
        AND (rg.resource_id IS NULL OR rg.resource_id = ds.id::text)
        AND (
          (rg.subject_type = 'user' AND rg.subject_id = $1)
          OR (
            rg.subject_type = 'role'
            AND rg.subject_id IN (SELECT rm.role_id FROM abi_role_member rm WHERE rm.user_id = $1)
          )
        )
    )`;

    const useGrantExists = `EXISTS (
      SELECT 1 FROM abi_resource_grant rg
      WHERE rg.revoked_at IS NULL
        AND rg.resource_kind = 'data_source'
        AND rg.action = 'use'
        AND (rg.resource_id IS NULL OR rg.resource_id = ds.id::text)
        AND (
          (rg.subject_type = 'user' AND rg.subject_id = $1)
          OR (
            rg.subject_type = 'role'
            AND rg.subject_id IN (SELECT rm.role_id FROM abi_role_member rm WHERE rm.user_id = $1)
          )
        )
    )`;

    const params: unknown[] = [actor.userId, hasManagePerm, hasUsePerm];
    const conditions: string[] = [
      `(($2::boolean AND ${manageGrantExists}) OR ($3::boolean AND ds.status = 'active' AND ${useGrantExists}))`,
    ];

    if (query.dialect) {
      params.push(query.dialect);
      conditions.push(`ds.dialect = $${params.length}`);
    }
    if (query.status) {
      params.push(query.status);
      conditions.push(`ds.status = $${params.length}`);
    }
    if (query.isDemo !== undefined) {
      params.push(query.isDemo);
      conditions.push(`ds.is_demo = $${params.length}`);
    }
    if (query.search && query.search.trim().length > 0) {
      params.push(`%${escapeLikePattern(query.search.trim())}%`);
      const idx = params.length;
      conditions.push(
        `(ds.name ILIKE $${idx} ESCAPE '\\' OR ds.host ILIKE $${idx} ESCAPE '\\' OR ds.database_name ILIKE $${idx} ESCAPE '\\')`,
      );
    }

    const whereClause = `WHERE ${conditions.join(' AND ')}`;

    const countRows = await this.db.query<{ total: number }>(
      `SELECT COUNT(*)::int AS total FROM abi_data_source ds ${whereClause}`,
      params,
    );
    const total = Number(countRows[0]?.total ?? 0);

    const offset = (query.page - 1) * query.pageSize;
    const rows = await this.db.query<DataSourceDbRow>(
      `SELECT
        ${DATA_SOURCE_COLUMNS},
        ${manageGrantExists} AS has_manage_grant,
        ${useGrantExists} AS has_use_grant
       FROM abi_data_source ds
       ${whereClause}
       ORDER BY ds.updated_at DESC, ds.id ASC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, query.pageSize, offset],
    );

    const capMap = buildCapabilityMap(await this.dialectRegistry.listCapabilities());
    const items = rows.map((row) => {
      const cap = capMap.get(row.dialect);
      return toDataSourceSummary(rowToSummarySource(row), {
        hasPassword: Boolean(row.has_password),
        canManage: hasManagePerm && Boolean(row.has_manage_grant),
        canUse: hasUsePerm && Boolean(row.has_use_grant),
        dialectAvailable: cap?.available ?? false,
        dialectUnavailableReasonCode: cap?.available ? null : (cap?.reasonCode ?? null),
      });
    });

    return {
      items,
      total,
      page: query.page,
      pageSize: query.pageSize,
    };
  }

  async getById(id: string, actor: AuthContext): Promise<DataSourceSummary> {
    const row = await this.loadRowOrThrow(id);
    const [canManage, canUse] = await Promise.all([
      this.authz.hasResourceAccess({
        userId: actor.userId,
        requiredPermission: 'data_source.manage',
        resourceKind: 'data_source',
        resourceId: id,
        action: 'manage',
      }),
      this.authz.hasResourceAccess({
        userId: actor.userId,
        requiredPermission: 'data_source.use',
        resourceKind: 'data_source',
        resourceId: id,
        action: 'use',
      }),
    ]);

    if (!canManage && (!canUse || row.status !== 'active')) {
      throw new ForbiddenException({
        errorCode: 'FORBIDDEN',
        messageKey: 'dataSource.permissionDenied',
        auditContext: {
          action: 'data_source.read',
          resourceKind: 'data_source',
          resourceId: id,
        },
      });
    }

    const cap = await this.dialectRegistry.getCapabilities(row.dialect);
    return toDataSourceSummary(rowToSummarySource(row), {
      hasPassword: Boolean(row.has_password),
      canManage,
      canUse,
      dialectAvailable: cap.available,
      dialectUnavailableReasonCode: cap.available ? null : (cap.reasonCode ?? null),
    });
  }

  async create(
    input: CreateDataSourceRequest,
    actor: AuthContext,
    meta: MutationAuditMeta,
  ): Promise<DataSourceSummary> {
    await this.securityGuard.validateTarget(input.connectionConfig);
    const now = this.clock.now();
    const resolvedDefaultSchema =
      input.connectionConfig.defaultSchema !== undefined
        ? input.connectionConfig.defaultSchema
        : defaultDialectSchema(input.dialect, input.connectionConfig.database);
    const hasPassword = input.password !== undefined;

    const saved = await this.db.runInTransaction(async (manager) => {
      const dsRepo = manager.getRepository(DataSourceEntity);
      const created = await dsRepo.save(
        dsRepo.create({
          name: input.name,
          dialect: input.dialect,
          status: 'active',
          isDemo: false,
          egressPolicy: input.egressPolicy ?? DEFAULT_DATA_SOURCE_EGRESS_POLICY,
          allowExport: input.allowExport ?? true,
          host: input.connectionConfig.host,
          port: input.connectionConfig.port,
          databaseName: input.connectionConfig.database,
          defaultSchema: resolvedDefaultSchema,
          username: input.connectionConfig.username,
          tlsEnabled: input.connectionConfig.tlsEnabled,
          tlsAllowSelfSigned: input.connectionConfig.tlsAllowSelfSigned,
          connectTimeoutMs: input.connectionConfig.connectTimeoutMs,
          poolMax: input.connectionConfig.poolMax,
          readOnlyVerified: false,
          connectionVerificationStatus: 'unverified',
          lastTestedAt: null,
          lastTestDurationMs: null,
          lastTestServerVersion: null,
          lastTestErrorCode: null,
          lastSyncedAt: null,
          configVersion: 1,
          createdBy: actor.userId,
          updatedBy: actor.userId,
          createdAt: now,
          updatedAt: now,
        }),
      );

      if (input.password !== undefined) {
        const encrypted = this.secrets.encrypt(created.id, input.password, 'database_password');
        const secretRepo = manager.getRepository(DataSourceSecretEntity);
        await secretRepo.save(
          secretRepo.create({
            dataSourceId: created.id,
            secretKind: 'database_password',
            keyVersion: encrypted.keyVersion,
            algorithm: encrypted.algorithm,
            iv: encrypted.iv,
            authTag: encrypted.authTag,
            ciphertext: encrypted.ciphertext,
            updatedAt: now,
          }),
        );
      }

      // Same TX: grant creator personal `manage` ONLY (never automatically grant `use`).
      const grantRepo = manager.getRepository(ResourceGrantEntity);
      await grantRepo.save(
        grantRepo.create({
          subjectType: 'user',
          subjectId: actor.userId,
          resourceKind: 'data_source',
          resourceId: created.id,
          action: 'manage',
          createdBy: actor.userId,
          createdAt: now,
          revokedAt: null,
          revokedBy: null,
          revokeReason: null,
        }),
      );

      await this.audit.recordOperation(
        {
          actorUserId: actor.userId,
          actorUsername: actor.username,
          action: 'data_source.create',
          resourceKind: 'data_source',
          resourceId: created.id,
          outcome: 'allowed',
          httpMethod: meta.httpMethod,
          httpPath: meta.httpPath,
          ipAddress: meta.ipAddress,
          userAgent: meta.userAgent,
          detail: {
            name: created.name,
            dialect: created.dialect,
            host: created.host,
            port: created.port,
            database: created.databaseName,
            defaultSchema: created.defaultSchema,
            username: created.username,
            tlsEnabled: created.tlsEnabled,
            tlsAllowSelfSigned: created.tlsAllowSelfSigned,
            connectTimeoutMs: created.connectTimeoutMs,
            poolMax: created.poolMax,
            egressPolicy: created.egressPolicy,
            allowExport: created.allowExport,
            hasPassword,
          },
        },
        manager,
      );

      return created;
    });

    const [canUse, cap] = await Promise.all([
      this.authz.hasResourceAccess({
        userId: actor.userId,
        requiredPermission: 'data_source.use',
        resourceKind: 'data_source',
        resourceId: saved.id,
        action: 'use',
      }),
      this.dialectRegistry.getCapabilities(saved.dialect),
    ]);

    return toDataSourceSummary(entityToSummarySource(saved), {
      hasPassword,
      canManage: true,
      canUse,
      dialectAvailable: cap.available,
      dialectUnavailableReasonCode: cap.available ? null : (cap.reasonCode ?? null),
    });
  }

  async update(
    id: string,
    input: UpdateDataSourceRequest,
    actor: AuthContext,
    meta: MutationAuditMeta,
  ): Promise<DataSourceSummary> {
    await this.assertManageAccess(id, actor.userId, 'data_source.update');

    if (input.connectionConfig) {
      await this.securityGuard.validateTarget(input.connectionConfig);
    }

    const now = this.clock.now();
    const passwordUpdated = input.password !== undefined;
    const connectionChanged = input.connectionConfig !== undefined;
    const shouldDrainPool = passwordUpdated || connectionChanged;

    const result = await this.db.runInTransaction(async (manager) => {
      const existingRows = await this.db.query<DataSourceDbRow>(
        `SELECT ${DATA_SOURCE_COLUMNS}
         FROM abi_data_source ds
         WHERE ds.id = $1
         FOR UPDATE OF ds`,
        [id],
        manager,
      );
      const existing = existingRows[0];
      if (!existing) {
        throw new NotFoundException({
          errorCode: 'NOT_FOUND',
          messageKey: 'dataSource.notFound',
        });
      }

      const changedFields: string[] = [];
      const nextName = input.name ?? existing.name;
      if (input.name !== undefined) changedFields.push('name');

      const nextHost = input.connectionConfig?.host ?? existing.host;
      const nextPort = input.connectionConfig?.port ?? existing.port;
      const nextDatabase = input.connectionConfig?.database ?? existing.database_name;
      const nextDefaultSchema =
        input.connectionConfig !== undefined
          ? input.connectionConfig.defaultSchema !== undefined
            ? input.connectionConfig.defaultSchema
            : defaultDialectSchema(existing.dialect, input.connectionConfig.database)
          : existing.default_schema;
      const nextUsername = input.connectionConfig?.username ?? existing.username;
      const nextTlsEnabled = input.connectionConfig?.tlsEnabled ?? existing.tls_enabled;
      const nextTlsAllowSelfSigned =
        input.connectionConfig?.tlsAllowSelfSigned ?? existing.tls_allow_self_signed;
      const nextConnectTimeoutMs =
        input.connectionConfig?.connectTimeoutMs ?? existing.connect_timeout_ms;
      const nextPoolMax = input.connectionConfig?.poolMax ?? existing.pool_max;
      const nextEgressPolicy = input.egressPolicy ?? existing.egress_policy;
      const nextAllowExport = input.allowExport ?? Boolean(existing.allow_export);
      const egressPolicyChanged =
        input.egressPolicy !== undefined && input.egressPolicy !== existing.egress_policy;
      const allowExportChanged =
        input.allowExport !== undefined && input.allowExport !== Boolean(existing.allow_export);
      if (connectionChanged) changedFields.push('connectionConfig');
      if (passwordUpdated) changedFields.push('password');
      if (egressPolicyChanged) changedFields.push('egressPolicy');
      if (allowExportChanged) changedFields.push('allowExport');

      await this.db.query(
        `UPDATE abi_data_source
         SET
           name = $1,
           host = $2,
           port = $3,
           database_name = $4,
           default_schema = $5,
           username = $6,
           tls_enabled = $7,
           tls_allow_self_signed = $8,
           connect_timeout_ms = $9,
           pool_max = $10,
           egress_policy = $11,
           allow_export = $12,
           config_version = config_version + 1,
           connection_verification_status = CASE WHEN $13::boolean THEN 'unverified' ELSE connection_verification_status END,
           last_test_error_code = CASE WHEN $13::boolean THEN NULL ELSE last_test_error_code END,
           read_only_verified = CASE WHEN $13::boolean THEN false ELSE read_only_verified END,
           updated_by = $14,
           updated_at = $15
         WHERE id = $16`,
        [
          nextName,
          nextHost,
          nextPort,
          nextDatabase,
          nextDefaultSchema,
          nextUsername,
          nextTlsEnabled,
          nextTlsAllowSelfSigned,
          nextConnectTimeoutMs,
          nextPoolMax,
          nextEgressPolicy,
          nextAllowExport,
          shouldDrainPool,
          actor.userId,
          now,
          id,
        ],
        manager,
      );

      if (input.password !== undefined) {
        const encrypted = this.secrets.encrypt(id, input.password, 'database_password');
        await this.db.query(
          `INSERT INTO abi_data_source_secret (
             data_source_id, secret_kind, key_version, algorithm, iv, auth_tag, ciphertext, updated_at
           )
           VALUES ($1, 'database_password', $2, $3, $4, $5, $6, $7)
           ON CONFLICT (data_source_id) DO UPDATE SET
             secret_kind = EXCLUDED.secret_kind,
             key_version = EXCLUDED.key_version,
             algorithm = EXCLUDED.algorithm,
             iv = EXCLUDED.iv,
             auth_tag = EXCLUDED.auth_tag,
             ciphertext = EXCLUDED.ciphertext,
             updated_at = EXCLUDED.updated_at`,
          [
            id,
            encrypted.keyVersion,
            encrypted.algorithm,
            encrypted.iv,
            encrypted.authTag,
            encrypted.ciphertext,
            now,
          ],
          manager,
        );
      }

      await this.audit.recordOperation(
        {
          actorUserId: actor.userId,
          actorUsername: actor.username,
          action: 'data_source.update',
          resourceKind: 'data_source',
          resourceId: id,
          outcome: 'allowed',
          httpMethod: meta.httpMethod,
          httpPath: meta.httpPath,
          ipAddress: meta.ipAddress,
          userAgent: meta.userAgent,
          detail: {
            name: nextName,
            dialect: existing.dialect,
            changedFields,
            passwordUpdated,
            ...(egressPolicyChanged
              ? {
                  previousEgressPolicy: existing.egress_policy,
                  nextEgressPolicy,
                }
              : {}),
            ...(allowExportChanged
              ? {
                  previousAllowExport: Boolean(existing.allow_export),
                  nextAllowExport,
                }
              : {}),
            ...(connectionChanged
              ? {
                  host: nextHost,
                  port: nextPort,
                  database: nextDatabase,
                  defaultSchema: nextDefaultSchema,
                  username: nextUsername,
                  tlsEnabled: nextTlsEnabled,
                  tlsAllowSelfSigned: nextTlsAllowSelfSigned,
                }
              : nextTlsAllowSelfSigned
                ? { tlsAllowSelfSigned: true }
                : {}),
          },
        },
        manager,
      );

      return this.loadRowOrThrow(id, manager);
    });

    if (shouldDrainPool) {
      await this.poolManager.invalidateDataSource(id);
    }

    const [canUse, cap] = await Promise.all([
      this.authz.hasResourceAccess({
        userId: actor.userId,
        requiredPermission: 'data_source.use',
        resourceKind: 'data_source',
        resourceId: id,
        action: 'use',
      }),
      this.dialectRegistry.getCapabilities(result.dialect),
    ]);

    return toDataSourceSummary(rowToSummarySource(result), {
      hasPassword: Boolean(result.has_password),
      canManage: true,
      canUse,
      dialectAvailable: cap.available,
      dialectUnavailableReasonCode: cap.available ? null : (cap.reasonCode ?? null),
    });
  }

  async setStatus(
    id: string,
    targetStatus: DataSourceStatus,
    actor: AuthContext,
    meta: MutationAuditMeta,
  ): Promise<DataSourceSummary> {
    const auditAction = targetStatus === 'active' ? 'data_source.enable' : 'data_source.disable';
    await this.assertManageAccess(id, actor.userId, auditAction);
    const now = this.clock.now();

    const updated = await this.db.runInTransaction(async (manager) => {
      const existing = await this.loadRowForUpdateOrThrow(id, manager);

      await this.db.query(
        `UPDATE abi_data_source
         SET status = $1, updated_by = $2, updated_at = $3
         WHERE id = $4`,
        [targetStatus, actor.userId, now, id],
        manager,
      );

      await this.audit.recordOperation(
        {
          actorUserId: actor.userId,
          actorUsername: actor.username,
          action: auditAction,
          resourceKind: 'data_source',
          resourceId: id,
          outcome: 'allowed',
          httpMethod: meta.httpMethod,
          httpPath: meta.httpPath,
          ipAddress: meta.ipAddress,
          userAgent: meta.userAgent,
          detail: {
            name: existing.name,
            dialect: existing.dialect,
            previousStatus: existing.status,
            nextStatus: targetStatus,
          },
        },
        manager,
      );

      return this.loadRowOrThrow(id, manager);
    });

    if (targetStatus === 'disabled') {
      await this.poolManager.invalidateDataSource(id);
    }

    const [canUse, cap] = await Promise.all([
      this.authz.hasResourceAccess({
        userId: actor.userId,
        requiredPermission: 'data_source.use',
        resourceKind: 'data_source',
        resourceId: id,
        action: 'use',
      }),
      this.dialectRegistry.getCapabilities(updated.dialect),
    ]);

    return toDataSourceSummary(rowToSummarySource(updated), {
      hasPassword: Boolean(updated.has_password),
      canManage: true,
      canUse,
      dialectAvailable: cap.available,
      dialectUnavailableReasonCode: cap.available ? null : (cap.reasonCode ?? null),
    });
  }

  async delete(
    id: string,
    actor: AuthContext,
    meta: MutationAuditMeta,
  ): Promise<DeleteDataSourceResponse> {
    await this.assertManageAccess(id, actor.userId, 'data_source.delete');
    const now = this.clock.now();

    const deleted = await this.db.runInTransaction(async (manager) => {
      const existing = await this.loadRowForUpdateOrThrow(id, manager);

      const { revokedGrantCount } = await deleteDataSourceCascadeInTx({
        db: this.db,
        manager,
        dataSourceId: id,
        revokedBy: actor.userId,
        revokedAt: now,
        revokeReason: 'data_source_deleted',
      });

      await this.audit.recordOperation(
        {
          actorUserId: actor.userId,
          actorUsername: actor.username,
          action: 'data_source.delete',
          resourceKind: 'data_source',
          resourceId: id,
          outcome: 'allowed',
          httpMethod: meta.httpMethod,
          httpPath: meta.httpPath,
          ipAddress: meta.ipAddress,
          userAgent: meta.userAgent,
          detail: {
            name: existing.name,
            dialect: existing.dialect,
            revokedGrantCount,
          },
        },
        manager,
      );

      return { revokedGrantCount };
    });

    // Drain pools only after transaction commits.
    await this.poolManager.invalidateDataSource(id);

    return {
      id,
      deleted: true,
      revokedGrantCount: deleted.revokedGrantCount,
    };
  }

  async testConnection(
    input: TestDataSourceConnectionRequest,
    actor: AuthContext,
    meta: MutationAuditMeta,
    signal?: AbortSignal,
  ): Promise<TestDataSourceConnectionResponse> {
    const bucketKey = `data_source:test_connection:${actor.userId}`;
    const rateCheck = this.rateLimits.check(bucketKey);
    if (!rateCheck.allowed) {
      await this.audit.recordOperationBestEffort({
        actorUserId: actor.userId,
        actorUsername: actor.username,
        action: 'data_source.test_connection',
        resourceKind: 'data_source',
        resourceId: input.dataSourceId ?? 'draft',
        outcome: 'denied',
        httpMethod: meta.httpMethod,
        httpPath: meta.httpPath,
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
        detail: {
          dialect: input.dialect,
          reasonCode: 'RATE_LIMITED',
          retryAfterSeconds: rateCheck.retryAfterSeconds,
          tlsAllowSelfSigned: input.connectionConfig.tlsAllowSelfSigned,
        },
      });
      throw new DataSourceRateLimitException(rateCheck.retryAfterSeconds);
    }
    // Count every probe attempt (success or failure) in the sliding window.
    this.rateLimits.recordFailure(bucketKey);

    let resolvedPassword: string | null = input.password ?? null;
    if (input.dataSourceId) {
      await this.assertManageAccess(input.dataSourceId, actor.userId, 'data_source.test_connection');
      const existing = await this.loadRowOrThrow(input.dataSourceId);
      if (existing.dialect !== input.dialect) {
        throw new BadRequestException({
          errorCode: 'VALIDATION_ERROR',
          messageKey: 'dataSource.invalidConnectionConfig',
        });
      }
      if (input.password === undefined) {
        const hostMatches =
          existing.host.trim().toLowerCase() === input.connectionConfig.host.trim().toLowerCase();
        const portMatches = existing.port === input.connectionConfig.port;
        const usernameMatches = existing.username === input.connectionConfig.username;
        const tlsDowngraded = existing.tls_enabled === true && input.connectionConfig.tlsEnabled === false;
        if (!hostMatches || !portMatches || !usernameMatches || tlsDowngraded) {
          throw new BadRequestException({
            errorCode: 'VALIDATION_ERROR',
            messageKey: 'dataSource.reenterPasswordOnTargetChange',
          });
        }
        resolvedPassword = await this.secrets.loadDecryptedPassword(input.dataSourceId);
      }
    }

    await this.securityGuard.validateTarget(input.connectionConfig);

    const adapter = this.dialectRegistry.getAdapter(input.dialect);
    if (!adapter || !adapter.testConnection) {
      await this.recordTestAudit(input, actor, meta, {
        outcome: 'failed',
        ok: false,
        durationMs: 0,
        serverVersion: null,
        errorCode: 'DRIVER_UNAVAILABLE',
        errorMessage: null,
      });
      throw new ServiceUnavailableException({
        errorCode: 'SERVICE_UNAVAILABLE',
        messageKey: 'dataSource.driverUnavailable',
      });
    }

    const connConfig: DialectConnectionConfig = {
      host: input.connectionConfig.host,
      port: input.connectionConfig.port,
      database: input.connectionConfig.database,
      defaultSchema:
        input.connectionConfig.defaultSchema !== undefined
          ? input.connectionConfig.defaultSchema
          : defaultDialectSchema(input.dialect, input.connectionConfig.database),
      username: input.connectionConfig.username,
      password: resolvedPassword,
      tlsEnabled: input.connectionConfig.tlsEnabled,
      tlsAllowSelfSigned: input.connectionConfig.tlsAllowSelfSigned,
      connectTimeoutMs: input.connectionConfig.connectTimeoutMs,
      poolMax: input.connectionConfig.poolMax,
    };

    const result = await adapter.testConnection(connConfig, signal);
    const safeErrorMessage = result.errorMessage ? redactSensitiveText(result.errorMessage) : null;

    if (!result.ok && result.errorCode === 'DRIVER_UNAVAILABLE') {
      await this.recordTestAudit(input, actor, meta, {
        outcome: 'failed',
        ok: false,
        durationMs: result.durationMs,
        serverVersion: null,
        errorCode: 'DRIVER_UNAVAILABLE',
        errorMessage: safeErrorMessage,
      });
      throw new ServiceUnavailableException({
        errorCode: 'SERVICE_UNAVAILABLE',
        messageKey: 'dataSource.driverUnavailable',
      });
    }

    if (input.dataSourceId) {
      await this.db.query(
        `UPDATE abi_data_source
         SET
           connection_verification_status = $1,
           last_tested_at = $2,
           last_test_duration_ms = $3,
           last_test_server_version = $4,
           last_test_error_code = $5
         WHERE id = $6`,
        [
          result.ok ? 'verified' : 'failed',
          this.clock.now(),
          result.durationMs,
          result.serverVersion,
          result.errorCode,
          input.dataSourceId,
        ],
      );
    }

    await this.recordTestAudit(input, actor, meta, {
      outcome: result.ok ? 'allowed' : 'failed',
      ok: result.ok,
      durationMs: result.durationMs,
      serverVersion: result.serverVersion,
      errorCode: result.errorCode,
      errorMessage: safeErrorMessage,
    });

    return {
      ok: result.ok,
      dialect: input.dialect,
      durationMs: result.durationMs,
      serverVersion: result.serverVersion,
      errorCode: result.errorCode,
      errorMessage: safeErrorMessage,
    };
  }

  private async recordTestAudit(
    input: TestDataSourceConnectionRequest,
    actor: AuthContext,
    meta: MutationAuditMeta,
    summary: {
      readonly outcome: 'allowed' | 'failed';
      readonly ok: boolean;
      readonly durationMs: number;
      readonly serverVersion: string | null;
      readonly errorCode: DialectErrorCode | null;
      readonly errorMessage: string | null;
    },
  ): Promise<void> {
    await this.audit.recordOperationBestEffort({
      actorUserId: actor.userId,
      actorUsername: actor.username,
      action: 'data_source.test_connection',
      resourceKind: 'data_source',
      resourceId: input.dataSourceId ?? 'draft',
      outcome: summary.outcome,
      httpMethod: meta.httpMethod,
      httpPath: meta.httpPath,
      ipAddress: meta.ipAddress,
      userAgent: meta.userAgent,
      detail: {
        dialect: input.dialect,
        host: input.connectionConfig.host,
        port: input.connectionConfig.port,
        database: input.connectionConfig.database,
        tlsEnabled: input.connectionConfig.tlsEnabled,
        tlsAllowSelfSigned: input.connectionConfig.tlsAllowSelfSigned,
        isDraft: !input.dataSourceId,
        ok: summary.ok,
        durationMs: summary.durationMs,
        serverVersion: summary.serverVersion,
        errorCode: summary.errorCode,
        ...(summary.errorMessage ? { errorMessage: summary.errorMessage } : {}),
      },
    });
  }

  private async assertManageAccess(
    id: string,
    userId: string,
    auditAction: string,
  ): Promise<void> {
    const canManage = await this.authz.hasResourceAccess({
      userId,
      requiredPermission: 'data_source.manage',
      resourceKind: 'data_source',
      resourceId: id,
      action: 'manage',
    });
    if (!canManage) {
      throw new ForbiddenException({
        errorCode: 'FORBIDDEN',
        messageKey: 'dataSource.permissionDenied',
        auditContext: {
          action: auditAction,
          resourceKind: 'data_source',
          resourceId: id,
        },
      });
    }

    const existsRows = await this.db.query<{ id: string }>(
      'SELECT id FROM abi_data_source WHERE id = $1',
      [id],
    );
    if (existsRows.length === 0) {
      throw new NotFoundException({
        errorCode: 'NOT_FOUND',
        messageKey: 'dataSource.notFound',
      });
    }
  }

  private async loadRowOrThrow(id: string, manager?: EntityManager): Promise<DataSourceDbRow> {
    const rows = await this.db.query<DataSourceDbRow>(
      `SELECT ${DATA_SOURCE_COLUMNS} FROM abi_data_source ds WHERE ds.id = $1`,
      [id],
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

  private async loadRowForUpdateOrThrow(
    id: string,
    manager: EntityManager,
  ): Promise<DataSourceDbRow> {
    const rows = await this.db.query<DataSourceDbRow>(
      `SELECT ${DATA_SOURCE_COLUMNS}
       FROM abi_data_source ds
       WHERE ds.id = $1
       FOR UPDATE OF ds`,
      [id],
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
}
