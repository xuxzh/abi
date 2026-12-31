import {
  isSensitiveColumnName,
  mapDialectNativeType,
  type SnapshotTable,
} from '@abi/shared';
import type { DialectIntrospectResult } from '../dialect-adapter.js';
import { DialectExecutionError } from '../dialect-error.js';

const MAX_TABLES = 1_000;

interface QueryableClient {
  query<R = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ): Promise<{ rows: R[] }>;
}

export async function introspectPostgresqlSchema(
  client: QueryableClient,
  expectedDatabase: string,
): Promise<DialectIntrospectResult> {
  const dbRes = await client.query<{ name: string }>(
    'SELECT current_database() AS name',
  );
  const currentDatabase = dbRes.rows[0]?.name ?? expectedDatabase;
  if (currentDatabase !== expectedDatabase) {
    throw new DialectExecutionError(
      'DATABASE_NOT_FOUND',
      `Connected PostgreSQL database "${currentDatabase}" does not match configured database "${expectedDatabase}"`,
      'postgresql',
      'introspectSchema',
    );
  }

  const schemaFilter = `
    table_schema NOT IN ('information_schema', 'pg_catalog')
    AND table_schema NOT LIKE 'pg_toast%'
    AND table_schema NOT LIKE 'pg_temp_%'
    AND has_schema_privilege(table_schema, 'USAGE')
  `;

  const tableResult = await client.query<{
    table_schema: string;
    table_name: string;
    table_type: string;
  }>(
    `SELECT table_schema, table_name, table_type
       FROM information_schema.tables
      WHERE ${schemaFilter}
        AND table_type IN ('BASE TABLE', 'VIEW')
      ORDER BY table_schema, table_name
      LIMIT $1`,
    [MAX_TABLES + 1],
  );

  const truncated = tableResult.rows.length > MAX_TABLES;
  const selectedTables = truncated
    ? tableResult.rows.slice(0, MAX_TABLES)
    : tableResult.rows;

  const tablesByKey = new Map<string, SnapshotTable>();
  for (const row of selectedTables) {
    tablesByKey.set(`${row.table_schema}.${row.table_name}`, {
      database: currentDatabase,
      schema: row.table_schema,
      name: row.table_name,
      type: row.table_type === 'VIEW' ? 'view' : 'table',
      columns: [],
    });
  }

  if (tablesByKey.size === 0) {
    return {
      tables: [],
      truncated: false,
    };
  }

  const columnResult = await client.query<{
    table_schema: string;
    table_name: string;
    column_name: string;
    data_type: string;
    native_type: string;
    is_nullable: string;
    comment: string | null;
  }>(
    `SELECT c.table_schema,
            c.table_name,
            c.column_name,
            c.data_type,
            format_type(attr.atttypid, attr.atttypmod) AS native_type,
            c.is_nullable,
            desc_tbl.description AS comment
       FROM information_schema.columns c
       JOIN pg_catalog.pg_namespace ns
         ON ns.nspname = c.table_schema
       JOIN pg_catalog.pg_class cls
         ON cls.relnamespace = ns.oid
        AND cls.relname = c.table_name
       JOIN pg_catalog.pg_attribute attr
         ON attr.attrelid = cls.oid
        AND attr.attname = c.column_name
        AND attr.attnum > 0
        AND NOT attr.attisdropped
       LEFT JOIN pg_catalog.pg_description desc_tbl
         ON desc_tbl.objoid = cls.oid
        AND desc_tbl.objsubid = attr.attnum
      WHERE c.table_schema NOT IN ('information_schema', 'pg_catalog')
        AND c.table_schema NOT LIKE 'pg_toast%'
        AND c.table_schema NOT LIKE 'pg_temp_%'
        AND has_schema_privilege(c.table_schema, 'USAGE')
      ORDER BY c.table_schema, c.table_name, c.ordinal_position`,
  );

  for (const row of columnResult.rows) {
    const table = tablesByKey.get(`${row.table_schema}.${row.table_name}`);
    if (!table) {
      continue;
    }
    const comment = row.comment?.trim();
    const logicalType = mapDialectNativeType('postgresql', row.data_type, row.native_type);
    const sensitive = isSensitiveColumnName(row.column_name);
    table.columns.push({
      name: row.column_name,
      dataType: row.data_type,
      nativeType: row.native_type,
      logicalType,
      nullable: row.is_nullable === 'YES',
      ...(comment ? { comment } : {}),
      ...(sensitive ? { isSensitive: true } : {}),
    });
  }

  const pkResult = await client.query<{
    table_schema: string;
    table_name: string;
    columns: string[];
  }>(
    `SELECT ns.nspname AS table_schema,
            cls.relname AS table_name,
            array_agg(attr.attname::text ORDER BY key.ordinality) AS columns
       FROM pg_catalog.pg_index idx
       JOIN pg_catalog.pg_class cls
         ON cls.oid = idx.indrelid
       JOIN pg_catalog.pg_namespace ns
         ON ns.oid = cls.relnamespace
       JOIN unnest(idx.indkey) WITH ORDINALITY AS key(attnum, ordinality)
         ON true
       JOIN pg_catalog.pg_attribute attr
         ON attr.attrelid = cls.oid
        AND attr.attnum = key.attnum
      WHERE idx.indisprimary = true
        AND ns.nspname NOT IN ('information_schema', 'pg_catalog')
        AND ns.nspname NOT LIKE 'pg_toast%'
        AND ns.nspname NOT LIKE 'pg_temp_%'
        AND has_schema_privilege(ns.nspname, 'USAGE')
      GROUP BY ns.nspname, cls.relname`,
  );

  for (const row of pkResult.rows) {
    const table = tablesByKey.get(`${row.table_schema}.${row.table_name}`);
    if (table && Array.isArray(row.columns) && row.columns.length > 0) {
      table.primaryKey = row.columns;
    }
  }

  const tables = Array.from(tablesByKey.values()).sort(
    (left, right) =>
      left.schema.localeCompare(right.schema) || left.name.localeCompare(right.name),
  );

  return {
    tables,
    truncated,
    ...(truncated ? { truncatedBy: ['tables'] } : {}),
  };
}
