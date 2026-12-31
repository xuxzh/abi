import {
  type ApprovedScopeColumnRef,
  type ConfirmSemanticEntriesRequest,
  type ConfirmSemanticEntriesResponse,
  type ConfirmSemanticEntryTarget,
  type ConfirmedSemanticCatalogResponse,
  type CreateSemanticRelationRequest,
  type CreateSemanticTermRequest,
  type DataSourceDialect,
  type DataSourceStatus,
  type SemanticCatalogManageResponse,
  type SemanticColumnEntry,
  type SemanticColumnEnumValue,
  type SemanticColumnRef,
  type SemanticColumnRole,
  type SemanticEntryStatus,
  type SemanticRelationCardinality,
  type SemanticRelationEntry,
  type SemanticRelationJoinType,
  type SemanticSourceOrigin,
  type SemanticTableEntry,
  type SemanticTermEntry,
  type SemanticTermKind,
  type SnapshotTable,
  type UpdateSemanticRelationRequest,
  type UpdateSemanticTermRequest,
  type UpsertSemanticColumnRequest,
  type UpsertSemanticTableRequest,
} from '@abi/shared';
import {
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { CLOCK, type Clock } from '../core/clock/clock.js';
import { isPgUniqueViolation, toIsoString, unpackMutationRows } from '../core/database/pg-helpers.js';
import { PlatformDatabaseService } from '../core/database/platform-database.service.js';
import type { MutationAuditMeta } from '../core/http/mutation-meta.js';
import { AuthorizationService, type AuthContext } from '../identity/index.js';
import { AuditWriteService } from '../system/audit/audit-write.service.js';
import { buildDemoSemanticSeed } from './demo-source.semantics.js';
import {
  projectConfirmedSemanticCatalog,
  projectManageSemanticCatalog,
  type RawSemanticCatalogInput,
  type RawSemanticColumnRecord,
  type RawSemanticRelationRecord,
  type RawSemanticTableRecord,
  type RawSemanticTermRecord,
} from './semantic-drift.js';

interface DataSourceMetaRow {
  id: string;
  dialect: DataSourceDialect;
  status: DataSourceStatus;
}

interface SnapshotTablesRow {
  tables: SnapshotTable[];
}

interface ApprovedColumnRefRow {
  database_name: string;
  schema_name: string;
  table_name: string;
  column_name: string;
}

interface SemanticTableDbRow {
  id: string;
  data_source_id: string;
  database_name: string;
  schema_name: string;
  table_name: string;
  display_name: string;
  description: string;
  aliases: string[];
  status: SemanticEntryStatus;
  source_origin: SemanticSourceOrigin;
  confirmed_by: string | null;
  confirmed_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface SemanticColumnDbRow {
  id: string;
  data_source_id: string;
  database_name: string;
  schema_name: string;
  table_name: string;
  column_name: string;
  display_name: string;
  description: string;
  aliases: string[];
  semantic_role: SemanticColumnRole | null;
  unit: string | null;
  enum_values: SemanticColumnEnumValue[];
  status: SemanticEntryStatus;
  source_origin: SemanticSourceOrigin;
  confirmed_by: string | null;
  confirmed_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface SemanticRelationDbRow {
  id: string;
  data_source_id: string;
  source_database: string;
  source_schema: string;
  source_table: string;
  source_column: string;
  target_database: string;
  target_schema: string;
  target_table: string;
  target_column: string;
  join_type: SemanticRelationJoinType;
  cardinality: SemanticRelationCardinality;
  description: string;
  status: SemanticEntryStatus;
  source_origin: SemanticSourceOrigin;
  confirmed_by: string | null;
  confirmed_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface SemanticTermDbRow {
  id: string;
  data_source_id: string;
  kind: SemanticTermKind;
  code: string;
  name: string;
  aliases: string[];
  definition: string;
  filter_sql: string | null;
  aggregation_sql: string | null;
  referenced_columns: SemanticColumnRef[];
  unit: string | null;
  currency_note: string | null;
  status: SemanticEntryStatus;
  source_origin: SemanticSourceOrigin;
  confirmed_by: string | null;
  confirmed_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

function mapTableRow(row: SemanticTableDbRow): RawSemanticTableRecord {
  return {
    id: row.id,
    dataSourceId: row.data_source_id,
    database: row.database_name,
    schema: row.schema_name,
    table: row.table_name,
    displayName: row.display_name,
    description: row.description,
    aliases: Array.isArray(row.aliases) ? row.aliases : [],
    status: row.status,
    sourceOrigin: row.source_origin,
    confirmedBy: row.confirmed_by,
    confirmedAt: row.confirmed_at ? toIsoString(row.confirmed_at) : null,
    createdAt: toIsoString(row.created_at),
    updatedAt: toIsoString(row.updated_at),
  };
}

function mapColumnRow(row: SemanticColumnDbRow): RawSemanticColumnRecord {
  return {
    id: row.id,
    dataSourceId: row.data_source_id,
    database: row.database_name,
    schema: row.schema_name,
    table: row.table_name,
    column: row.column_name,
    displayName: row.display_name,
    description: row.description,
    aliases: Array.isArray(row.aliases) ? row.aliases : [],
    semanticRole: row.semantic_role,
    unit: row.unit,
    enumValues: Array.isArray(row.enum_values) ? row.enum_values : [],
    status: row.status,
    sourceOrigin: row.source_origin,
    confirmedBy: row.confirmed_by,
    confirmedAt: row.confirmed_at ? toIsoString(row.confirmed_at) : null,
    createdAt: toIsoString(row.created_at),
    updatedAt: toIsoString(row.updated_at),
  };
}

function mapRelationRow(row: SemanticRelationDbRow): RawSemanticRelationRecord {
  return {
    id: row.id,
    dataSourceId: row.data_source_id,
    source: {
      database: row.source_database,
      schema: row.source_schema,
      table: row.source_table,
      column: row.source_column,
    },
    target: {
      database: row.target_database,
      schema: row.target_schema,
      table: row.target_table,
      column: row.target_column,
    },
    joinType: row.join_type,
    cardinality: row.cardinality,
    description: row.description,
    status: row.status,
    sourceOrigin: row.source_origin,
    confirmedBy: row.confirmed_by,
    confirmedAt: row.confirmed_at ? toIsoString(row.confirmed_at) : null,
    createdAt: toIsoString(row.created_at),
    updatedAt: toIsoString(row.updated_at),
  };
}

function mapTermRow(row: SemanticTermDbRow): RawSemanticTermRecord {
  return {
    id: row.id,
    dataSourceId: row.data_source_id,
    kind: row.kind,
    code: row.code,
    name: row.name,
    aliases: Array.isArray(row.aliases) ? row.aliases : [],
    definition: row.definition,
    filterSql: row.filter_sql,
    aggregationSql: row.aggregation_sql,
    referencedColumns: Array.isArray(row.referenced_columns) ? row.referenced_columns : [],
    unit: row.unit,
    currencyNote: row.currency_note,
    status: row.status,
    sourceOrigin: row.source_origin,
    confirmedBy: row.confirmed_by,
    confirmedAt: row.confirmed_at ? toIsoString(row.confirmed_at) : null,
    createdAt: toIsoString(row.created_at),
    updatedAt: toIsoString(row.updated_at),
  };
}

const ENTRY_TYPE_TABLE: Record<ConfirmSemanticEntryTarget['entryType'], string> = {
  table: 'abi_semantic_table',
  column: 'abi_semantic_column',
  relation: 'abi_semantic_relation',
  term: 'abi_semantic_term',
};

export interface SeedDemoSemanticsParams {
  readonly db: PlatformDatabaseService;
  readonly manager: EntityManager;
  readonly dataSourceId: string;
  readonly database: string;
  readonly schema?: string;
  readonly actorUserId: string;
  readonly now: Date;
}

/**
 * Idempotently seeds confirmed sample semantics (`source_origin = 'demo_seed'`)
 * for the isolated Demo Source inside the caller's DB transaction.
 */
export async function seedDemoSemanticsInTx(
  params: SeedDemoSemanticsParams,
): Promise<{
  readonly tableCount: number;
  readonly columnCount: number;
  readonly relationCount: number;
  readonly termCount: number;
}> {
  const { db, manager, dataSourceId, database, schema = 'public', actorUserId, now } = params;
  const seed = buildDemoSemanticSeed(database, schema);

  await db.query(
    "DELETE FROM abi_semantic_table WHERE data_source_id = $1 AND source_origin = 'demo_seed'",
    [dataSourceId],
    manager,
  );
  await db.query(
    "DELETE FROM abi_semantic_column WHERE data_source_id = $1 AND source_origin = 'demo_seed'",
    [dataSourceId],
    manager,
  );
  await db.query(
    "DELETE FROM abi_semantic_relation WHERE data_source_id = $1 AND source_origin = 'demo_seed'",
    [dataSourceId],
    manager,
  );
  await db.query(
    "DELETE FROM abi_semantic_term WHERE data_source_id = $1 AND source_origin = 'demo_seed'",
    [dataSourceId],
    manager,
  );

  for (const t of seed.tables) {
    await db.query(
      `INSERT INTO abi_semantic_table (
         data_source_id, database_name, schema_name, table_name,
         display_name, description, aliases,
         status, source_origin, confirmed_by, confirmed_at, created_by, updated_by, created_at, updated_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, 'confirmed', 'demo_seed', $8, $9, $8, $8, $9, $9)
       ON CONFLICT (data_source_id, database_name, schema_name, table_name) DO UPDATE SET
         display_name = EXCLUDED.display_name,
         description = EXCLUDED.description,
         aliases = EXCLUDED.aliases,
         status = 'confirmed',
         source_origin = 'demo_seed',
         confirmed_by = EXCLUDED.confirmed_by,
         confirmed_at = EXCLUDED.confirmed_at,
         updated_by = EXCLUDED.updated_by,
         updated_at = EXCLUDED.updated_at`,
      [
        dataSourceId,
        t.database,
        t.schema,
        t.table,
        t.displayName,
        t.description,
        JSON.stringify(t.aliases),
        actorUserId,
        now,
      ],
      manager,
    );
  }

  for (const c of seed.columns) {
    await db.query(
      `INSERT INTO abi_semantic_column (
         data_source_id, database_name, schema_name, table_name, column_name,
         display_name, description, aliases, semantic_role, unit, enum_values,
         status, source_origin, confirmed_by, confirmed_at, created_by, updated_by, created_at, updated_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11::jsonb, 'confirmed', 'demo_seed', $12, $13, $12, $12, $13, $13)
       ON CONFLICT (data_source_id, database_name, schema_name, table_name, column_name) DO UPDATE SET
         display_name = EXCLUDED.display_name,
         description = EXCLUDED.description,
         aliases = EXCLUDED.aliases,
         semantic_role = EXCLUDED.semantic_role,
         unit = EXCLUDED.unit,
         enum_values = EXCLUDED.enum_values,
         status = 'confirmed',
         source_origin = 'demo_seed',
         confirmed_by = EXCLUDED.confirmed_by,
         confirmed_at = EXCLUDED.confirmed_at,
         updated_by = EXCLUDED.updated_by,
         updated_at = EXCLUDED.updated_at`,
      [
        dataSourceId,
        c.database,
        c.schema,
        c.table,
        c.column,
        c.displayName,
        c.description,
        JSON.stringify(c.aliases),
        c.semanticRole,
        c.unit,
        JSON.stringify(c.enumValues),
        actorUserId,
        now,
      ],
      manager,
    );
  }

  for (const r of seed.relations) {
    await db.query(
      `INSERT INTO abi_semantic_relation (
         data_source_id,
         source_database, source_schema, source_table, source_column,
         target_database, target_schema, target_table, target_column,
         join_type, cardinality, description,
         status, source_origin, confirmed_by, confirmed_at, created_by, updated_by, created_at, updated_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'confirmed', 'demo_seed', $13, $14, $13, $13, $14, $14)
       ON CONFLICT (
         data_source_id, source_database, source_schema, source_table, source_column,
         target_database, target_schema, target_table, target_column
       ) DO UPDATE SET
         join_type = EXCLUDED.join_type,
         cardinality = EXCLUDED.cardinality,
         description = EXCLUDED.description,
         status = 'confirmed',
         source_origin = 'demo_seed',
         confirmed_by = EXCLUDED.confirmed_by,
         confirmed_at = EXCLUDED.confirmed_at,
         updated_by = EXCLUDED.updated_by,
         updated_at = EXCLUDED.updated_at`,
      [
        dataSourceId,
        r.source.database,
        r.source.schema,
        r.source.table,
        r.source.column,
        r.target.database,
        r.target.schema,
        r.target.table,
        r.target.column,
        r.joinType,
        r.cardinality,
        r.description,
        actorUserId,
        now,
      ],
      manager,
    );
  }

  for (const term of seed.terms) {
    await db.query(
      `INSERT INTO abi_semantic_term (
         data_source_id, kind, code, name, aliases, definition,
         filter_sql, aggregation_sql, referenced_columns, unit, currency_note,
         status, source_origin, confirmed_by, confirmed_at, created_by, updated_by, created_at, updated_at
       )
       VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9::jsonb, $10, $11, 'confirmed', 'demo_seed', $12, $13, $12, $12, $13, $13)
       ON CONFLICT (data_source_id, code) DO UPDATE SET
         kind = EXCLUDED.kind,
         name = EXCLUDED.name,
         aliases = EXCLUDED.aliases,
         definition = EXCLUDED.definition,
         filter_sql = EXCLUDED.filter_sql,
         aggregation_sql = EXCLUDED.aggregation_sql,
         referenced_columns = EXCLUDED.referenced_columns,
         unit = EXCLUDED.unit,
         currency_note = EXCLUDED.currency_note,
         status = 'confirmed',
         source_origin = 'demo_seed',
         confirmed_by = EXCLUDED.confirmed_by,
         confirmed_at = EXCLUDED.confirmed_at,
         updated_by = EXCLUDED.updated_by,
         updated_at = EXCLUDED.updated_at`,
      [
        dataSourceId,
        term.kind,
        term.code,
        term.name,
        JSON.stringify(term.aliases),
        term.definition,
        term.filterSql,
        term.aggregationSql,
        JSON.stringify(term.referencedColumns),
        term.unit,
        term.currencyNote,
        actorUserId,
        now,
      ],
      manager,
    );
  }

  return {
    tableCount: seed.tables.length,
    columnCount: seed.columns.length,
    relationCount: seed.relations.length,
    termCount: seed.terms.length,
  };
}

@Injectable()
export class SemanticCatalogService {
  constructor(
    @Inject(PlatformDatabaseService) private readonly db: PlatformDatabaseService,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(AuthorizationService) private readonly authz: AuthorizationService,
    @Inject(AuditWriteService) private readonly audit: AuditWriteService,
  ) {}

  async getManageCatalog(
    dataSourceId: string,
    actor: AuthContext,
  ): Promise<SemanticCatalogManageResponse> {
    await this.assertManageAccessAndExists(
      dataSourceId,
      actor.userId,
      'semantic_catalog.read_manage',
    );
    return this.loadSemanticCatalogForManage(dataSourceId);
  }

  async getConfirmedCatalog(
    dataSourceId: string,
    actor: AuthContext,
  ): Promise<ConfirmedSemanticCatalogResponse> {
    await this.assertUseAccessAndActive(dataSourceId, actor.userId);
    return this.loadConfirmedSemanticCatalog(dataSourceId);
  }

  async upsertTable(
    dataSourceId: string,
    input: UpsertSemanticTableRequest,
    actor: AuthContext,
    meta: MutationAuditMeta,
  ): Promise<SemanticTableEntry> {
    await this.assertManageAccessAndExists(
      dataSourceId,
      actor.userId,
      'semantic_catalog.upsert_table',
    );
    const now = this.clock.now();
    const status: SemanticEntryStatus = input.status ?? 'draft';
    const confirmedBy = status === 'confirmed' ? actor.userId : null;
    const confirmedAt = status === 'confirmed' ? now : null;

    await this.db.runInTransaction(async (manager) => {
      const result = await this.db.query<SemanticTableDbRow>(
        `INSERT INTO abi_semantic_table (
           data_source_id, database_name, schema_name, table_name,
           display_name, description, aliases,
           status, source_origin, confirmed_by, confirmed_at, created_by, updated_by, created_at, updated_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, 'manual', $9, $10, $11, $11, $12, $12)
         ON CONFLICT (data_source_id, database_name, schema_name, table_name) DO UPDATE SET
           display_name = EXCLUDED.display_name,
           description = EXCLUDED.description,
           aliases = EXCLUDED.aliases,
           status = EXCLUDED.status,
           source_origin = 'manual',
           confirmed_by = EXCLUDED.confirmed_by,
           confirmed_at = EXCLUDED.confirmed_at,
           updated_by = EXCLUDED.updated_by,
           updated_at = EXCLUDED.updated_at
         RETURNING *`,
        [
          dataSourceId,
          input.database,
          input.schema,
          input.table,
          input.displayName,
          input.description,
          JSON.stringify(input.aliases),
          status,
          confirmedBy,
          confirmedAt,
          actor.userId,
          now,
        ],
        manager,
      );
      const saved = unpackMutationRows<SemanticTableDbRow>(result)[0]!;

      await this.audit.recordOperation(
        {
          actorUserId: actor.userId,
          actorUsername: actor.username,
          action: 'semantic_catalog.upsert_table',
          resourceKind: 'data_source',
          resourceId: dataSourceId,
          outcome: 'allowed',
          httpMethod: meta.httpMethod,
          httpPath: meta.httpPath,
          ipAddress: meta.ipAddress,
          userAgent: meta.userAgent,
          detail: {
            entryId: saved.id,
            tableRef: `${input.database}.${input.schema}.${input.table}`,
            status: saved.status,
          },
        },
        manager,
      );
    });

    const catalog = await this.loadSemanticCatalogForManage(dataSourceId);
    return catalog.tables.find(
      (t) =>
        t.database === input.database &&
        t.schema === input.schema &&
        t.table === input.table,
    )!;
  }

  async deleteTable(
    dataSourceId: string,
    entryId: string,
    actor: AuthContext,
    meta: MutationAuditMeta,
  ): Promise<{ id: string; deleted: true }> {
    return this.deleteEntry(dataSourceId, 'table', entryId, actor, meta);
  }

  async upsertColumn(
    dataSourceId: string,
    input: UpsertSemanticColumnRequest,
    actor: AuthContext,
    meta: MutationAuditMeta,
  ): Promise<SemanticColumnEntry> {
    await this.assertManageAccessAndExists(
      dataSourceId,
      actor.userId,
      'semantic_catalog.upsert_column',
    );
    const now = this.clock.now();
    const status: SemanticEntryStatus = input.status ?? 'draft';
    const confirmedBy = status === 'confirmed' ? actor.userId : null;
    const confirmedAt = status === 'confirmed' ? now : null;

    await this.db.runInTransaction(async (manager) => {
      const result = await this.db.query<SemanticColumnDbRow>(
        `INSERT INTO abi_semantic_column (
           data_source_id, database_name, schema_name, table_name, column_name,
           display_name, description, aliases, semantic_role, unit, enum_values,
           status, source_origin, confirmed_by, confirmed_at, created_by, updated_by, created_at, updated_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11::jsonb, $12, 'manual', $13, $14, $15, $15, $16, $16)
         ON CONFLICT (data_source_id, database_name, schema_name, table_name, column_name) DO UPDATE SET
           display_name = EXCLUDED.display_name,
           description = EXCLUDED.description,
           aliases = EXCLUDED.aliases,
           semantic_role = EXCLUDED.semantic_role,
           unit = EXCLUDED.unit,
           enum_values = EXCLUDED.enum_values,
           status = EXCLUDED.status,
           source_origin = 'manual',
           confirmed_by = EXCLUDED.confirmed_by,
           confirmed_at = EXCLUDED.confirmed_at,
           updated_by = EXCLUDED.updated_by,
           updated_at = EXCLUDED.updated_at
         RETURNING *`,
        [
          dataSourceId,
          input.database,
          input.schema,
          input.table,
          input.column,
          input.displayName,
          input.description,
          JSON.stringify(input.aliases),
          input.semanticRole ?? null,
          input.unit ?? null,
          JSON.stringify(input.enumValues),
          status,
          confirmedBy,
          confirmedAt,
          actor.userId,
          now,
        ],
        manager,
      );
      const saved = unpackMutationRows<SemanticColumnDbRow>(result)[0]!;

      await this.audit.recordOperation(
        {
          actorUserId: actor.userId,
          actorUsername: actor.username,
          action: 'semantic_catalog.upsert_column',
          resourceKind: 'data_source',
          resourceId: dataSourceId,
          outcome: 'allowed',
          httpMethod: meta.httpMethod,
          httpPath: meta.httpPath,
          ipAddress: meta.ipAddress,
          userAgent: meta.userAgent,
          detail: {
            entryId: saved.id,
            columnRef: `${input.database}.${input.schema}.${input.table}.${input.column}`,
            status: saved.status,
          },
        },
        manager,
      );
    });

    const catalog = await this.loadSemanticCatalogForManage(dataSourceId);
    return catalog.columns.find(
      (c) =>
        c.database === input.database &&
        c.schema === input.schema &&
        c.table === input.table &&
        c.column === input.column,
    )!;
  }

  async deleteColumn(
    dataSourceId: string,
    entryId: string,
    actor: AuthContext,
    meta: MutationAuditMeta,
  ): Promise<{ id: string; deleted: true }> {
    return this.deleteEntry(dataSourceId, 'column', entryId, actor, meta);
  }

  async createRelation(
    dataSourceId: string,
    input: CreateSemanticRelationRequest,
    actor: AuthContext,
    meta: MutationAuditMeta,
  ): Promise<SemanticRelationEntry> {
    await this.assertManageAccessAndExists(
      dataSourceId,
      actor.userId,
      'semantic_catalog.create_relation',
    );
    const now = this.clock.now();
    const status: SemanticEntryStatus = input.status ?? 'draft';
    const confirmedBy = status === 'confirmed' ? actor.userId : null;
    const confirmedAt = status === 'confirmed' ? now : null;

    let entryId: string;
    try {
      entryId = await this.db.runInTransaction(async (manager) => {
        const result = await this.db.query<SemanticRelationDbRow>(
          `INSERT INTO abi_semantic_relation (
             data_source_id,
             source_database, source_schema, source_table, source_column,
             target_database, target_schema, target_table, target_column,
             join_type, cardinality, description,
             status, source_origin, confirmed_by, confirmed_at, created_by, updated_by, created_at, updated_at
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'manual', $14, $15, $16, $16, $17, $17)
           RETURNING *`,
          [
            dataSourceId,
            input.source.database,
            input.source.schema,
            input.source.table,
            input.source.column,
            input.target.database,
            input.target.schema,
            input.target.table,
            input.target.column,
            input.joinType,
            input.cardinality,
            input.description,
            status,
            confirmedBy,
            confirmedAt,
            actor.userId,
            now,
          ],
          manager,
        );
        const saved = unpackMutationRows<SemanticRelationDbRow>(result)[0]!;

        await this.audit.recordOperation(
          {
            actorUserId: actor.userId,
            actorUsername: actor.username,
            action: 'semantic_catalog.create_relation',
            resourceKind: 'data_source',
            resourceId: dataSourceId,
            outcome: 'allowed',
            httpMethod: meta.httpMethod,
            httpPath: meta.httpPath,
            ipAddress: meta.ipAddress,
            userAgent: meta.userAgent,
            detail: {
              entryId: saved.id,
              source: `${input.source.database}.${input.source.schema}.${input.source.table}.${input.source.column}`,
              target: `${input.target.database}.${input.target.schema}.${input.target.table}.${input.target.column}`,
              status: saved.status,
            },
          },
          manager,
        );
        return saved.id;
      });
    } catch (error) {
      if (isPgUniqueViolation(error)) {
        throw new ConflictException({
          errorCode: 'CONFLICT',
          messageKey: 'semanticCatalog.duplicateRelation',
        });
      }
      throw error;
    }

    const catalog = await this.loadSemanticCatalogForManage(dataSourceId);
    return catalog.relations.find((r) => r.id === entryId)!;
  }

  async updateRelation(
    dataSourceId: string,
    entryId: string,
    input: UpdateSemanticRelationRequest,
    actor: AuthContext,
    meta: MutationAuditMeta,
  ): Promise<SemanticRelationEntry> {
    await this.assertManageAccessAndExists(
      dataSourceId,
      actor.userId,
      'semantic_catalog.update_relation',
    );
    const now = this.clock.now();

    try {
      await this.db.runInTransaction(async (manager) => {
        const existingRows = await this.db.query<SemanticRelationDbRow>(
          'SELECT * FROM abi_semantic_relation WHERE id = $1 AND data_source_id = $2 FOR UPDATE',
          [entryId, dataSourceId],
          manager,
        );
        const existing = existingRows[0];
        if (!existing) {
          throw new NotFoundException({
            errorCode: 'NOT_FOUND',
            messageKey: 'semanticCatalog.entryNotFound',
          });
        }

        const nextSource = input.source ?? {
          database: existing.source_database,
          schema: existing.source_schema,
          table: existing.source_table,
          column: existing.source_column,
        };
        const nextTarget = input.target ?? {
          database: existing.target_database,
          schema: existing.target_schema,
          table: existing.target_table,
          column: existing.target_column,
        };
        const nextStatus = input.status ?? existing.status;
        const confirmedBy =
          nextStatus === 'confirmed'
            ? existing.confirmed_by ?? actor.userId
            : null;
        const confirmedAt =
          nextStatus === 'confirmed'
            ? existing.confirmed_at
              ? new Date(existing.confirmed_at)
              : now
            : null;

        await this.db.query(
          `UPDATE abi_semantic_relation
           SET
             source_database = $1,
             source_schema = $2,
             source_table = $3,
             source_column = $4,
             target_database = $5,
             target_schema = $6,
             target_table = $7,
             target_column = $8,
             join_type = $9,
             cardinality = $10,
             description = $11,
             status = $12,
             source_origin = 'manual',
             confirmed_by = $13,
             confirmed_at = $14,
             updated_by = $15,
             updated_at = $16
           WHERE id = $17 AND data_source_id = $18`,
          [
            nextSource.database,
            nextSource.schema,
            nextSource.table,
            nextSource.column,
            nextTarget.database,
            nextTarget.schema,
            nextTarget.table,
            nextTarget.column,
            input.joinType ?? existing.join_type,
            input.cardinality ?? existing.cardinality,
            input.description ?? existing.description,
            nextStatus,
            confirmedBy,
            confirmedAt,
            actor.userId,
            now,
            entryId,
            dataSourceId,
          ],
          manager,
        );

        await this.audit.recordOperation(
          {
            actorUserId: actor.userId,
            actorUsername: actor.username,
            action: 'semantic_catalog.update_relation',
            resourceKind: 'data_source',
            resourceId: dataSourceId,
            outcome: 'allowed',
            httpMethod: meta.httpMethod,
            httpPath: meta.httpPath,
            ipAddress: meta.ipAddress,
            userAgent: meta.userAgent,
            detail: { entryId, status: nextStatus },
          },
          manager,
        );
      });
    } catch (error) {
      if (isPgUniqueViolation(error)) {
        throw new ConflictException({
          errorCode: 'CONFLICT',
          messageKey: 'semanticCatalog.duplicateRelation',
        });
      }
      throw error;
    }

    const catalog = await this.loadSemanticCatalogForManage(dataSourceId);
    return catalog.relations.find((r) => r.id === entryId)!;
  }

  async deleteRelation(
    dataSourceId: string,
    entryId: string,
    actor: AuthContext,
    meta: MutationAuditMeta,
  ): Promise<{ id: string; deleted: true }> {
    return this.deleteEntry(dataSourceId, 'relation', entryId, actor, meta);
  }

  async createTerm(
    dataSourceId: string,
    input: CreateSemanticTermRequest,
    actor: AuthContext,
    meta: MutationAuditMeta,
  ): Promise<SemanticTermEntry> {
    await this.assertManageAccessAndExists(
      dataSourceId,
      actor.userId,
      'semantic_catalog.create_term',
    );
    const now = this.clock.now();
    const status: SemanticEntryStatus = input.status ?? 'draft';
    const confirmedBy = status === 'confirmed' ? actor.userId : null;
    const confirmedAt = status === 'confirmed' ? now : null;

    let entryId: string;
    try {
      entryId = await this.db.runInTransaction(async (manager) => {
        const result = await this.db.query<SemanticTermDbRow>(
          `INSERT INTO abi_semantic_term (
             data_source_id, kind, code, name, aliases, definition,
             filter_sql, aggregation_sql, referenced_columns, unit, currency_note,
             status, source_origin, confirmed_by, confirmed_at, created_by, updated_by, created_at, updated_at
           )
           VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9::jsonb, $10, $11, $12, 'manual', $13, $14, $15, $15, $16, $16)
           RETURNING *`,
          [
            dataSourceId,
            input.kind,
            input.code,
            input.name,
            JSON.stringify(input.aliases),
            input.definition,
            input.filterSql ?? null,
            input.aggregationSql ?? null,
            JSON.stringify(input.referencedColumns),
            input.unit ?? null,
            input.currencyNote ?? null,
            status,
            confirmedBy,
            confirmedAt,
            actor.userId,
            now,
          ],
          manager,
        );
        const saved = unpackMutationRows<SemanticTermDbRow>(result)[0]!;

        await this.audit.recordOperation(
          {
            actorUserId: actor.userId,
            actorUsername: actor.username,
            action: 'semantic_catalog.create_term',
            resourceKind: 'data_source',
            resourceId: dataSourceId,
            outcome: 'allowed',
            httpMethod: meta.httpMethod,
            httpPath: meta.httpPath,
            ipAddress: meta.ipAddress,
            userAgent: meta.userAgent,
            detail: {
              entryId: saved.id,
              kind: saved.kind,
              code: saved.code,
              status: saved.status,
            },
          },
          manager,
        );
        return saved.id;
      });
    } catch (error) {
      if (isPgUniqueViolation(error)) {
        throw new ConflictException({
          errorCode: 'CONFLICT',
          messageKey: 'semanticCatalog.duplicateTermCode',
        });
      }
      throw error;
    }

    const catalog = await this.loadSemanticCatalogForManage(dataSourceId);
    return catalog.terms.find((t) => t.id === entryId)!;
  }

  async updateTerm(
    dataSourceId: string,
    entryId: string,
    input: UpdateSemanticTermRequest,
    actor: AuthContext,
    meta: MutationAuditMeta,
  ): Promise<SemanticTermEntry> {
    await this.assertManageAccessAndExists(
      dataSourceId,
      actor.userId,
      'semantic_catalog.update_term',
    );
    const now = this.clock.now();

    try {
      await this.db.runInTransaction(async (manager) => {
        const existingRows = await this.db.query<SemanticTermDbRow>(
          'SELECT * FROM abi_semantic_term WHERE id = $1 AND data_source_id = $2 FOR UPDATE',
          [entryId, dataSourceId],
          manager,
        );
        const existing = existingRows[0];
        if (!existing) {
          throw new NotFoundException({
            errorCode: 'NOT_FOUND',
            messageKey: 'semanticCatalog.entryNotFound',
          });
        }

        const nextStatus = input.status ?? existing.status;
        const confirmedBy =
          nextStatus === 'confirmed'
            ? existing.confirmed_by ?? actor.userId
            : null;
        const confirmedAt =
          nextStatus === 'confirmed'
            ? existing.confirmed_at
              ? new Date(existing.confirmed_at)
              : now
            : null;

        await this.db.query(
          `UPDATE abi_semantic_term
           SET
             kind = $1,
             code = $2,
             name = $3,
             aliases = $4::jsonb,
             definition = $5,
             filter_sql = $6,
             aggregation_sql = $7,
             referenced_columns = $8::jsonb,
             unit = $9,
             currency_note = $10,
             status = $11,
             source_origin = 'manual',
             confirmed_by = $12,
             confirmed_at = $13,
             updated_by = $14,
             updated_at = $15
           WHERE id = $16 AND data_source_id = $17`,
          [
            input.kind ?? existing.kind,
            input.code ?? existing.code,
            input.name ?? existing.name,
            JSON.stringify(input.aliases ?? existing.aliases),
            input.definition ?? existing.definition,
            input.filterSql !== undefined ? input.filterSql : existing.filter_sql,
            input.aggregationSql !== undefined ? input.aggregationSql : existing.aggregation_sql,
            JSON.stringify(input.referencedColumns ?? existing.referenced_columns),
            input.unit !== undefined ? input.unit : existing.unit,
            input.currencyNote !== undefined ? input.currencyNote : existing.currency_note,
            nextStatus,
            confirmedBy,
            confirmedAt,
            actor.userId,
            now,
            entryId,
            dataSourceId,
          ],
          manager,
        );

        await this.audit.recordOperation(
          {
            actorUserId: actor.userId,
            actorUsername: actor.username,
            action: 'semantic_catalog.update_term',
            resourceKind: 'data_source',
            resourceId: dataSourceId,
            outcome: 'allowed',
            httpMethod: meta.httpMethod,
            httpPath: meta.httpPath,
            ipAddress: meta.ipAddress,
            userAgent: meta.userAgent,
            detail: {
              entryId,
              kind: input.kind ?? existing.kind,
              code: input.code ?? existing.code,
              status: nextStatus,
            },
          },
          manager,
        );
      });
    } catch (error) {
      if (isPgUniqueViolation(error)) {
        throw new ConflictException({
          errorCode: 'CONFLICT',
          messageKey: 'semanticCatalog.duplicateTermCode',
        });
      }
      throw error;
    }

    const catalog = await this.loadSemanticCatalogForManage(dataSourceId);
    return catalog.terms.find((t) => t.id === entryId)!;
  }

  async deleteTerm(
    dataSourceId: string,
    entryId: string,
    actor: AuthContext,
    meta: MutationAuditMeta,
  ): Promise<{ id: string; deleted: true }> {
    return this.deleteEntry(dataSourceId, 'term', entryId, actor, meta);
  }

  async confirmEntries(
    dataSourceId: string,
    input: ConfirmSemanticEntriesRequest,
    actor: AuthContext,
    meta: MutationAuditMeta,
  ): Promise<ConfirmSemanticEntriesResponse> {
    await this.assertManageAccessAndExists(
      dataSourceId,
      actor.userId,
      'semantic_catalog.confirm',
    );
    const now = this.clock.now();

    const confirmedEntries = await this.db.runInTransaction(async (manager) => {
      const seen = new Set<string>();
      const confirmed: ConfirmSemanticEntryTarget[] = [];

      for (const target of input.entries) {
        const key = `${target.entryType}:${target.id}`;
        if (seen.has(key)) continue;
        seen.add(key);

        const tableName = ENTRY_TYPE_TABLE[target.entryType];
        const result = await this.db.query<{ id: string }>(
          `UPDATE ${tableName}
           SET
             status = 'confirmed',
             confirmed_by = $1,
             confirmed_at = $2,
             updated_by = $1,
             updated_at = $2
           WHERE id = $3 AND data_source_id = $4
           RETURNING id`,
          [actor.userId, now, target.id, dataSourceId],
          manager,
        );
        const rows = unpackMutationRows<{ id: string }>(result);
        if (rows.length === 0) {
          throw new NotFoundException({
            errorCode: 'NOT_FOUND',
            messageKey: 'semanticCatalog.entryNotFound',
          });
        }
        confirmed.push(target);
      }

      await this.audit.recordOperation(
        {
          actorUserId: actor.userId,
          actorUsername: actor.username,
          action: 'semantic_catalog.confirm',
          resourceKind: 'data_source',
          resourceId: dataSourceId,
          outcome: 'allowed',
          httpMethod: meta.httpMethod,
          httpPath: meta.httpPath,
          ipAddress: meta.ipAddress,
          userAgent: meta.userAgent,
          detail: {
            confirmedCount: confirmed.length,
            entries: confirmed.map((e) => `${e.entryType}:${e.id}`),
          },
        },
        manager,
      );

      return confirmed;
    });

    return {
      dataSourceId,
      confirmedCount: confirmedEntries.length,
      confirmedEntries,
    };
  }

  /**
   * Reusable internal loader for manage-facing services (e.g., ticket #42 AI semantic suggestions).
   * Callers MUST enforce `data_source.manage` ∩ `Resource Grant(manage)` first.
   */
  async loadSemanticCatalogForManage(
    dataSourceId: string,
    manager?: EntityManager,
  ): Promise<SemanticCatalogManageResponse> {
    const [raw, snapshotTables, approvedRefs] = await Promise.all([
      this.loadRawCatalog(dataSourceId, manager),
      this.loadSnapshotTables(dataSourceId, manager),
      this.loadApprovedRefs(dataSourceId, manager),
    ]);
    return projectManageSemanticCatalog(raw, snapshotTables, approvedRefs);
  }

  /**
   * Reusable internal loader for consumer-facing services (e.g., ticket #45 exploration tools).
   * Callers MUST enforce `data_source.use` ∩ `Resource Grant(use)` and active status first.
   */
  async loadConfirmedSemanticCatalog(
    dataSourceId: string,
    manager?: EntityManager,
  ): Promise<ConfirmedSemanticCatalogResponse> {
    const [raw, snapshotTables, approvedRefs] = await Promise.all([
      this.loadRawCatalog(dataSourceId, manager),
      this.loadSnapshotTables(dataSourceId, manager),
      this.loadApprovedRefs(dataSourceId, manager),
    ]);
    return projectConfirmedSemanticCatalog(raw, snapshotTables, approvedRefs);
  }

  private async deleteEntry(
    dataSourceId: string,
    entryType: ConfirmSemanticEntryTarget['entryType'],
    entryId: string,
    actor: AuthContext,
    meta: MutationAuditMeta,
  ): Promise<{ id: string; deleted: true }> {
    const action = `semantic_catalog.delete_${entryType}`;
    await this.assertManageAccessAndExists(dataSourceId, actor.userId, action);
    const tableName = ENTRY_TYPE_TABLE[entryType];

    await this.db.runInTransaction(async (manager) => {
      const result = await this.db.query<{ id: string }>(
        `DELETE FROM ${tableName} WHERE id = $1 AND data_source_id = $2 RETURNING id`,
        [entryId, dataSourceId],
        manager,
      );
      const rows = unpackMutationRows<{ id: string }>(result);
      if (rows.length === 0) {
        throw new NotFoundException({
          errorCode: 'NOT_FOUND',
          messageKey: 'semanticCatalog.entryNotFound',
        });
      }

      await this.audit.recordOperation(
        {
          actorUserId: actor.userId,
          actorUsername: actor.username,
          action,
          resourceKind: 'data_source',
          resourceId: dataSourceId,
          outcome: 'allowed',
          httpMethod: meta.httpMethod,
          httpPath: meta.httpPath,
          ipAddress: meta.ipAddress,
          userAgent: meta.userAgent,
          detail: { entryType, entryId },
        },
        manager,
      );
    });

    return { id: entryId, deleted: true };
  }

  private async assertManageAccessAndExists(
    dataSourceId: string,
    userId: string,
    auditAction: string,
  ): Promise<DataSourceMetaRow> {
    // Check authorization BEFORE existence lookup so callers cannot distinguish 403 vs 404.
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

    const rows = await this.db.query<DataSourceMetaRow>(
      'SELECT id, dialect, status FROM abi_data_source WHERE id = $1',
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

  private async assertUseAccessAndActive(
    dataSourceId: string,
    userId: string,
  ): Promise<DataSourceMetaRow> {
    // Check authorization BEFORE existence lookup so callers cannot distinguish 403 vs 404.
    const canUse = await this.authz.hasResourceAccess({
      userId,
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
          action: 'semantic_catalog.read_catalog',
          resourceKind: 'data_source',
          resourceId: dataSourceId,
        },
      });
    }

    const rows = await this.db.query<DataSourceMetaRow>(
      'SELECT id, dialect, status FROM abi_data_source WHERE id = $1',
      [dataSourceId],
    );
    const row = rows[0];
    if (!row) {
      throw new NotFoundException({
        errorCode: 'NOT_FOUND',
        messageKey: 'dataSource.notFound',
      });
    }
    if (row.status !== 'active') {
      throw new ConflictException({
        errorCode: 'CONFLICT',
        messageKey: 'dataSource.disabled',
      });
    }
    return row;
  }

  private async loadRawCatalog(
    dataSourceId: string,
    manager?: EntityManager,
  ): Promise<RawSemanticCatalogInput> {
    const [tables, columns, relations, terms] = await Promise.all([
      this.db.query<SemanticTableDbRow>(
        `SELECT * FROM abi_semantic_table
         WHERE data_source_id = $1
         ORDER BY database_name ASC, schema_name ASC, table_name ASC`,
        [dataSourceId],
        manager,
      ),
      this.db.query<SemanticColumnDbRow>(
        `SELECT * FROM abi_semantic_column
         WHERE data_source_id = $1
         ORDER BY database_name ASC, schema_name ASC, table_name ASC, column_name ASC`,
        [dataSourceId],
        manager,
      ),
      this.db.query<SemanticRelationDbRow>(
        `SELECT * FROM abi_semantic_relation
         WHERE data_source_id = $1
         ORDER BY source_database ASC, source_schema ASC, source_table ASC, source_column ASC, target_table ASC, target_column ASC`,
        [dataSourceId],
        manager,
      ),
      this.db.query<SemanticTermDbRow>(
        `SELECT * FROM abi_semantic_term
         WHERE data_source_id = $1
         ORDER BY kind ASC, code ASC`,
        [dataSourceId],
        manager,
      ),
    ]);

    return {
      dataSourceId,
      tables: tables.map(mapTableRow),
      columns: columns.map(mapColumnRow),
      relations: relations.map(mapRelationRow),
      terms: terms.map(mapTermRow),
    };
  }

  private async loadSnapshotTables(
    dataSourceId: string,
    manager?: EntityManager,
  ): Promise<SnapshotTable[] | null> {
    const rows = await this.db.query<SnapshotTablesRow>(
      'SELECT tables FROM abi_data_source_schema_snapshot WHERE data_source_id = $1',
      [dataSourceId],
      manager,
    );
    const row = rows[0];
    if (!row) return null;
    return Array.isArray(row.tables) ? row.tables : [];
  }

  private async loadApprovedRefs(
    dataSourceId: string,
    manager?: EntityManager,
  ): Promise<ApprovedScopeColumnRef[]> {
    const rows = await this.db.query<ApprovedColumnRefRow>(
      `SELECT database_name, schema_name, table_name, column_name
       FROM abi_data_source_approved_column
       WHERE data_source_id = $1`,
      [dataSourceId],
      manager,
    );
    return rows.map((r) => ({
      database: r.database_name,
      schema: r.schema_name,
      table: r.table_name,
      column: r.column_name,
    }));
  }
}
