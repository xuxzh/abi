import type {
  DemoSourceProvisionResponse,
  DemoSourceRemoveResponse,
  SnapshotTable,
} from '@abi/shared';
import { Inject, Injectable, ServiceUnavailableException } from '@nestjs/common';
import pg from 'pg';
import { CLOCK, type Clock } from '../core/clock/clock.js';
import { APP_CONFIG, type AppConfig, type DemoDbConfig } from '../core/config/app-config.js';
import { DataSourceApprovedColumnEntity } from '../core/database/entities/data-source-approved-column.entity.js';
import { DataSourceSecretEntity } from '../core/database/entities/data-source-secret.entity.js';
import { DataSourceEntity } from '../core/database/entities/data-source.entity.js';
import { ResourceGrantEntity } from '../core/database/entities/resource-grant.entity.js';
import { PlatformDatabaseService } from '../core/database/platform-database.service.js';
import type { MutationAuditMeta } from '../core/http/mutation-meta.js';
import { redactSensitiveText } from '../core/security/redact.js';
import { AuthorizationService, type AuthContext } from '../identity/index.js';
import { AuditWriteService } from '../system/audit/audit-write.service.js';
import { ConnectionSecurityGuardService } from './connection-security-guard.service.js';
import { computeSchemaFingerprint } from './data-source-schema.service.js';
import { DataSourceSecretService } from './data-source-secret.service.js';
import { toDataSourceSummary } from './data-source-summary.projection.js';
import { mapDialectExecutionErrorToHttp } from './data-sources.service.js';
import {
  DEMO_DROP_TABLES_SQL,
  DEMO_SCHEMA_DDL_SQL,
  DEMO_SOURCE_NAME,
  DEMO_SOURCE_TABLES,
  buildDemoDataset,
  quotePgIdentifier,
  selectDefaultDemoApprovedColumns,
} from './demo-source.dataset.js';
import type { DialectConnectionConfig } from './dialects/dialect-adapter.js';
import { DialectRegistryService } from './dialects/dialect-registry.service.js';
import { ExternalPoolManagerService } from './pool-manager/external-pool-manager.service.js';

const { Client } = pg;

@Injectable()
export class DemoSourceService {
  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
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

  async provision(
    actor: AuthContext,
    meta: MutationAuditMeta,
    signal?: AbortSignal,
  ): Promise<DemoSourceProvisionResponse> {
    const demoDb = this.requireDemoDb();

    await this.securityGuard.validateTarget({
      host: demoDb.host,
      port: demoDb.port,
      database: demoDb.database,
      defaultSchema: 'public',
      username: demoDb.roUser,
    });

    const adapter = this.dialectRegistry.getAdapter('postgresql');
    if (!adapter || !adapter.introspectSchema || !adapter.testConnection) {
      throw new ServiceUnavailableException({
        errorCode: 'SERVICE_UNAVAILABLE',
        messageKey: 'dataSource.driverUnavailable',
      });
    }

    const existingBefore = await this.db.query<{ id: string }>(
      'SELECT id FROM abi_data_source WHERE is_demo = true LIMIT 1',
    );
    const previousDemoId = existingBefore[0]?.id ?? null;

    try {
      await this.rebuildDemoDatabase(demoDb);
    } catch (error) {
      await this.audit.recordOperationBestEffort({
        actorUserId: actor.userId,
        actorUsername: actor.username,
        action: 'data_source.demo_provision',
        resourceKind: 'data_source',
        resourceId: previousDemoId ?? 'demo',
        outcome: 'failed',
        httpMethod: meta.httpMethod,
        httpPath: meta.httpPath,
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
        detail: {
          mode: previousDemoId ? 'rebuild' : 'enable',
          errorMessage: error instanceof Error ? redactSensitiveText(error.message) : 'Demo DB rebuild failed',
        },
      });
      throw new ServiceUnavailableException({
        errorCode: 'DATABASE_UNAVAILABLE',
        messageKey: 'dataSource.connectionFailed',
      });
    }

    if (previousDemoId) {
      await this.poolManager.invalidateDataSource(previousDemoId);
    }

    const roConnConfig: DialectConnectionConfig = {
      host: demoDb.host,
      port: demoDb.port,
      database: demoDb.database,
      defaultSchema: 'public',
      username: demoDb.roUser,
      password: demoDb.roPassword,
      tlsEnabled: false,
      tlsAllowSelfSigned: false,
      connectTimeoutMs: 10_000,
      poolMax: 5,
    };

    const testResult = await adapter.testConnection(roConnConfig, signal);
    if (!testResult.ok) {
      await this.audit.recordOperationBestEffort({
        actorUserId: actor.userId,
        actorUsername: actor.username,
        action: 'data_source.demo_provision',
        resourceKind: 'data_source',
        resourceId: previousDemoId ?? 'demo',
        outcome: 'failed',
        httpMethod: meta.httpMethod,
        httpPath: meta.httpPath,
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
        detail: {
          mode: previousDemoId ? 'rebuild' : 'enable',
          errorCode: testResult.errorCode,
        },
      });
      throw new ServiceUnavailableException({
        errorCode: 'DATABASE_UNAVAILABLE',
        messageKey: 'dataSource.connectionFailed',
      });
    }

    let introspected;
    try {
      introspected = await this.poolManager.withPool(
        previousDemoId ?? 'demo-bootstrap',
        'postgresql',
        roConnConfig,
        async (pool, resolvedAdapter) => resolvedAdapter.introspectSchema!(pool, roConnConfig, signal),
      );
    } catch (error) {
      mapDialectExecutionErrorToHttp(error);
    } finally {
      if (!previousDemoId) {
        await this.poolManager.invalidateDataSource('demo-bootstrap');
      }
    }

    const snapshotTables: SnapshotTable[] = introspected.tables;
    const schemaFingerprint = computeSchemaFingerprint(snapshotTables);
    const scopeSelection = selectDefaultDemoApprovedColumns(snapshotTables);
    const now = this.clock.now();

    const persisted = await this.db.runInTransaction(async (manager) => {
      const lockedRows = await this.db.query<{ id: string }>(
        'SELECT id FROM abi_data_source WHERE is_demo = true FOR UPDATE',
        [],
        manager,
      );
      const existingId = lockedRows[0]?.id ?? null;
      const dsRepo = manager.getRepository(DataSourceEntity);
      let demoId: string;
      let created = false;

      if (!existingId) {
        const entity = await dsRepo.save(
          dsRepo.create({
            name: DEMO_SOURCE_NAME,
            dialect: 'postgresql',
            status: 'active',
            isDemo: true,
            host: demoDb.host,
            port: demoDb.port,
            databaseName: demoDb.database,
            defaultSchema: 'public',
            username: demoDb.roUser,
            tlsEnabled: false,
            tlsAllowSelfSigned: false,
            connectTimeoutMs: 10_000,
            poolMax: 5,
            readOnlyVerified: true,
            connectionVerificationStatus: 'verified',
            lastTestedAt: now,
            lastTestDurationMs: testResult.durationMs,
            lastTestServerVersion: testResult.serverVersion,
            lastTestErrorCode: null,
            lastSyncedAt: now,
            configVersion: 1,
            createdBy: actor.userId,
            updatedBy: actor.userId,
            createdAt: now,
            updatedAt: now,
          }),
        );
        demoId = entity.id;
        created = true;

        // Same strict rule as normal Data Sources: grant creator `manage` ONLY (never auto-grant `use`).
        const grantRepo = manager.getRepository(ResourceGrantEntity);
        await grantRepo.save(
          grantRepo.create({
            subjectType: 'user',
            subjectId: actor.userId,
            resourceKind: 'data_source',
            resourceId: demoId,
            action: 'manage',
            createdBy: actor.userId,
            createdAt: now,
            revokedAt: null,
            revokedBy: null,
            revokeReason: null,
          }),
        );
      } else {
        demoId = existingId;
        await this.db.query(
          `UPDATE abi_data_source
           SET
             name = $1,
             status = 'active',
             host = $2,
             port = $3,
             database_name = $4,
             default_schema = 'public',
             username = $5,
             tls_enabled = false,
             tls_allow_self_signed = false,
             read_only_verified = true,
             connection_verification_status = 'verified',
             last_tested_at = $6,
             last_test_duration_ms = $7,
             last_test_server_version = $8,
             last_test_error_code = NULL,
             last_synced_at = $6,
             config_version = config_version + 1,
             updated_by = $9,
             updated_at = $6
           WHERE id = $10`,
          [
            DEMO_SOURCE_NAME,
            demoDb.host,
            demoDb.port,
            demoDb.database,
            demoDb.roUser,
            now,
            testResult.durationMs,
            testResult.serverVersion,
            actor.userId,
            demoId,
          ],
          manager,
        );
      }

      const encrypted = this.secrets.encrypt(demoId, demoDb.roPassword, 'database_password');
      await manager.getRepository(DataSourceSecretEntity).upsert(
        {
          dataSourceId: demoId,
          secretKind: 'database_password',
          keyVersion: encrypted.keyVersion,
          algorithm: encrypted.algorithm,
          iv: encrypted.iv,
          authTag: encrypted.authTag,
          ciphertext: encrypted.ciphertext,
          updatedAt: now,
        },
        ['dataSourceId'],
      );

      await this.db.query(
        `INSERT INTO abi_data_source_schema_snapshot (
           data_source_id, database_name, schema_fingerprint, status, truncated, truncated_by, tables, synced_by, synced_at
         )
         VALUES ($1, $2, $3, 'ok', false, NULL, $4::jsonb, $5, $6)
         ON CONFLICT (data_source_id) DO UPDATE SET
           database_name = EXCLUDED.database_name,
           schema_fingerprint = EXCLUDED.schema_fingerprint,
           status = EXCLUDED.status,
           truncated = EXCLUDED.truncated,
           truncated_by = EXCLUDED.truncated_by,
           tables = EXCLUDED.tables,
           synced_by = EXCLUDED.synced_by,
           synced_at = EXCLUDED.synced_at`,
        [demoId, demoDb.database, schemaFingerprint, JSON.stringify(snapshotTables), actor.userId, now],
        manager,
      );

      await this.db.query(
        'DELETE FROM abi_data_source_approved_column WHERE data_source_id = $1',
        [demoId],
        manager,
      );
      const approvedRepo = manager.getRepository(DataSourceApprovedColumnEntity);
      if (scopeSelection.approvedColumns.length > 0) {
        await approvedRepo.insert(
          scopeSelection.approvedColumns.map((ref) => ({
            dataSourceId: demoId,
            databaseName: ref.database,
            schemaName: ref.schema,
            tableName: ref.table,
            columnName: ref.column,
            approvedBy: actor.userId,
            approvedAt: now,
          })),
        );
      }

      await this.audit.recordOperation(
        {
          actorUserId: actor.userId,
          actorUsername: actor.username,
          action: 'data_source.demo_provision',
          resourceKind: 'data_source',
          resourceId: demoId,
          outcome: 'allowed',
          httpMethod: meta.httpMethod,
          httpPath: meta.httpPath,
          ipAddress: meta.ipAddress,
          userAgent: meta.userAgent,
          detail: {
            mode: created ? 'enable' : 'rebuild',
            tableCount: snapshotTables.length,
            approvedColumnCount: scopeSelection.approvedColumns.length,
            excludedSensitiveColumnCount: scopeSelection.excludedColumns.length,
            excludedColumns: scopeSelection.excludedColumns.map((c) => `${c.table}.${c.column}`),
          },
        },
        manager,
      );

      const finalEntity = await dsRepo.findOneByOrFail({ id: demoId });
      return { entity: finalEntity, created };
    });

    await this.poolManager.invalidateDataSource(persisted.entity.id);

    const [canManage, canUse, cap] = await Promise.all([
      this.authz.hasResourceAccess({
        userId: actor.userId,
        requiredPermission: 'data_source.manage',
        resourceKind: 'data_source',
        resourceId: persisted.entity.id,
        action: 'manage',
      }),
      this.authz.hasResourceAccess({
        userId: actor.userId,
        requiredPermission: 'data_source.use',
        resourceKind: 'data_source',
        resourceId: persisted.entity.id,
        action: 'use',
      }),
      this.dialectRegistry.getCapabilities('postgresql'),
    ]);

    return {
      dataSource: toDataSourceSummary(persisted.entity, {
        hasPassword: true,
        canManage,
        canUse,
        dialectAvailable: cap.available,
        dialectUnavailableReasonCode: cap.available ? null : (cap.reasonCode ?? null),
      }),
      created: persisted.created,
      rebuilt: !persisted.created,
      tableCount: snapshotTables.length,
      approvedColumnCount: scopeSelection.approvedColumns.length,
      excludedSensitiveColumnCount: scopeSelection.excludedColumns.length,
    };
  }

  async remove(
    actor: AuthContext,
    meta: MutationAuditMeta,
  ): Promise<DemoSourceRemoveResponse> {
    const demoDb = this.requireDemoDb();

    let tablesDropped = 0;
    try {
      tablesDropped = await this.dropDemoDatabaseTables(demoDb);
    } catch (error) {
      await this.audit.recordOperationBestEffort({
        actorUserId: actor.userId,
        actorUsername: actor.username,
        action: 'data_source.demo_remove',
        resourceKind: 'data_source',
        resourceId: 'demo',
        outcome: 'failed',
        httpMethod: meta.httpMethod,
        httpPath: meta.httpPath,
        ipAddress: meta.ipAddress,
        userAgent: meta.userAgent,
        detail: {
          errorMessage: error instanceof Error ? redactSensitiveText(error.message) : 'Demo DB cleanup failed',
        },
      });
      throw new ServiceUnavailableException({
        errorCode: 'DATABASE_UNAVAILABLE',
        messageKey: 'dataSource.connectionFailed',
      });
    }

    const now = this.clock.now();
    const removedResult = await this.db.runInTransaction(async (manager) => {
      const lockedRows = await this.db.query<{ id: string }>(
        'SELECT id FROM abi_data_source WHERE is_demo = true FOR UPDATE',
        [],
        manager,
      );
      const demoId = lockedRows[0]?.id ?? null;

      if (!demoId) {
        await this.audit.recordOperation(
          {
            actorUserId: actor.userId,
            actorUsername: actor.username,
            action: 'data_source.demo_remove',
            resourceKind: 'data_source',
            resourceId: 'demo',
            outcome: 'allowed',
            httpMethod: meta.httpMethod,
            httpPath: meta.httpPath,
            ipAddress: meta.ipAddress,
            userAgent: meta.userAgent,
            detail: {
              removed: false,
              tablesDropped,
            },
          },
          manager,
        );
        return { removed: false, dataSourceId: null, revokedGrantCount: 0 };
      }

      await this.db.query(
        'DELETE FROM abi_data_source_approved_column WHERE data_source_id = $1',
        [demoId],
        manager,
      );
      await this.db.query(
        'DELETE FROM abi_data_source_schema_snapshot WHERE data_source_id = $1',
        [demoId],
        manager,
      );
      await this.db.query(
        'DELETE FROM abi_data_source_secret WHERE data_source_id = $1',
        [demoId],
        manager,
      );
      const revokedRows = await this.db.query<{ id: string }>(
        `UPDATE abi_resource_grant
         SET revoked_at = $1, revoked_by = $2, revoke_reason = $3
         WHERE resource_kind = 'data_source'
           AND resource_id = $4
           AND revoked_at IS NULL
         RETURNING id`,
        [now, actor.userId, 'demo_source_removed', demoId],
        manager,
      );
      await this.db.query('DELETE FROM abi_data_source WHERE id = $1', [demoId], manager);

      await this.audit.recordOperation(
        {
          actorUserId: actor.userId,
          actorUsername: actor.username,
          action: 'data_source.demo_remove',
          resourceKind: 'data_source',
          resourceId: demoId,
          outcome: 'allowed',
          httpMethod: meta.httpMethod,
          httpPath: meta.httpPath,
          ipAddress: meta.ipAddress,
          userAgent: meta.userAgent,
          detail: {
            removed: true,
            revokedGrantCount: revokedRows.length,
            tablesDropped,
          },
        },
        manager,
      );

      return {
        removed: true,
        dataSourceId: demoId,
        revokedGrantCount: revokedRows.length,
      };
    });

    if (removedResult.dataSourceId) {
      await this.poolManager.invalidateDataSource(removedResult.dataSourceId);
    }

    return {
      removed: removedResult.removed,
      dataSourceId: removedResult.dataSourceId,
      revokedGrantCount: removedResult.revokedGrantCount,
      tablesDropped,
    };
  }

  private requireDemoDb(): DemoDbConfig {
    const demoDb = this.config.demoDb ?? null;
    if (!demoDb) {
      throw new ServiceUnavailableException({
        errorCode: 'SERVICE_UNAVAILABLE',
        messageKey: 'dataSource.demoNotConfigured',
      });
    }
    return demoDb;
  }

  private async rebuildDemoDatabase(demoDb: DemoDbConfig): Promise<void> {
    const dataset = buildDemoDataset();
    const client = new Client({
      host: demoDb.host,
      port: demoDb.port,
      database: demoDb.database,
      user: demoDb.ownerUser,
      password: demoDb.ownerPassword,
      connectionTimeoutMillis: 10_000,
    });
    await client.connect();
    try {
      await client.query('BEGIN');
      await client.query(DEMO_DROP_TABLES_SQL);
      await client.query(DEMO_SCHEMA_DDL_SQL);

      for (const customer of dataset.customers) {
        await client.query(
          `INSERT INTO public.customers (id, customer_code, full_name, segment, region, phone, email, address, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [
            customer.id,
            customer.customerCode,
            customer.fullName,
            customer.segment,
            customer.region,
            customer.phone,
            customer.email,
            customer.address,
            customer.createdAt,
          ],
        );
      }

      for (const product of dataset.products) {
        await client.query(
          `INSERT INTO public.products (id, product_code, name, category, unit_price, active)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [
            product.id,
            product.productCode,
            product.name,
            product.category,
            product.unitPrice,
            product.active,
          ],
        );
      }

      for (const order of dataset.orders) {
        await client.query(
          `INSERT INTO public.orders (id, order_no, customer_id, order_date, status, subtotal_amount, discount_amount, total_amount, currency)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [
            order.id,
            order.orderNo,
            order.customerId,
            order.orderDate,
            order.status,
            order.subtotalAmount,
            order.discountAmount,
            order.totalAmount,
            order.currency,
          ],
        );
      }

      for (const item of dataset.orderItems) {
        await client.query(
          `INSERT INTO public.order_items (id, order_id, product_id, quantity, unit_price, line_amount)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [
            item.id,
            item.orderId,
            item.productId,
            item.quantity,
            item.unitPrice,
            item.lineAmount,
          ],
        );
      }

      const roIdent = quotePgIdentifier(demoDb.roUser);
      await client.query(
        `GRANT SELECT ON TABLE public.customers, public.products, public.orders, public.order_items TO ${roIdent}`,
      );
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      await client.end().catch(() => undefined);
    }
  }

  private async dropDemoDatabaseTables(demoDb: DemoDbConfig): Promise<number> {
    const client = new Client({
      host: demoDb.host,
      port: demoDb.port,
      database: demoDb.database,
      user: demoDb.ownerUser,
      password: demoDb.ownerPassword,
      connectionTimeoutMillis: 10_000,
    });
    await client.connect();
    try {
      await client.query('BEGIN');
      const existing = await client.query<{ tablename: string }>(
        `SELECT tablename
         FROM pg_tables
         WHERE schemaname = 'public'
           AND tablename = ANY($1::text[])`,
        [DEMO_SOURCE_TABLES],
      );
      await client.query(DEMO_DROP_TABLES_SQL);
      await client.query('COMMIT');
      return existing.rows.length;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      await client.end().catch(() => undefined);
    }
  }
}
