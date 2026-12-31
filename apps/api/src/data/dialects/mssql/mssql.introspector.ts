import {
  isSensitiveColumnName,
  mapDialectNativeType,
  type SnapshotTable,
} from '@abi/shared';
import type { ConnectionPool } from 'mssql';
import type { DialectIntrospectResult } from '../dialect-adapter.js';

const MAX_TABLES = 1_000;
const SYSTEM_SCHEMAS = new Set(['sys', 'INFORMATION_SCHEMA', 'guest']);

export async function introspectMssqlSchema(
  pool: ConnectionPool,
  database: string,
): Promise<DialectIntrospectResult> {
  const tableResult = await pool.request().query<{
    schema_name: string;
    name: string;
    type: string;
  }>(`
    SELECT TOP (${MAX_TABLES + 1})
           s.name AS schema_name,
           o.name AS name,
           CASE WHEN o.type = 'V' THEN 'VIEW' ELSE 'BASE TABLE' END AS type
      FROM sys.objects o
      JOIN sys.schemas s ON o.schema_id = s.schema_id
     WHERE o.type IN ('U', 'V')
       AND o.is_ms_shipped = 0
       AND s.name NOT IN ('sys', 'INFORMATION_SCHEMA', 'guest')
     ORDER BY s.name, o.name
  `);

  const rawTables = tableResult.recordset ?? [];
  const truncated = rawTables.length > MAX_TABLES;
  const selectedTables = truncated ? rawTables.slice(0, MAX_TABLES) : rawTables;

  const tablesByKey = new Map<string, SnapshotTable>();
  for (const row of selectedTables) {
    if (SYSTEM_SCHEMAS.has(row.schema_name)) continue;
    const key = `${row.schema_name}.${row.name}`;
    tablesByKey.set(key, {
      database,
      schema: row.schema_name,
      name: row.name,
      type: row.type === 'VIEW' ? 'view' : 'table',
      columns: [],
    });
  }

  if (tablesByKey.size === 0) {
    return { tables: [], truncated: false };
  }

  const colResult = await pool.request().query<{
    schema_name: string;
    table_name: string;
    name: string;
    data_type: string;
    is_nullable: boolean;
  }>(`
    SELECT s.name AS schema_name,
           o.name AS table_name,
           c.name AS name,
           ty.name AS data_type,
           c.is_nullable AS is_nullable
      FROM sys.columns c
      JOIN sys.objects o ON c.object_id = o.object_id
      JOIN sys.schemas s ON o.schema_id = s.schema_id
      JOIN sys.types ty ON c.user_type_id = ty.user_type_id
     WHERE o.type IN ('U', 'V')
       AND o.is_ms_shipped = 0
       AND s.name NOT IN ('sys', 'INFORMATION_SCHEMA', 'guest')
     ORDER BY s.name, o.name, c.column_id
  `);

  // Best-effort MS_Description comments; degrade gracefully if denied on restricted accounts.
  const commentIndex = new Map<string, string>();
  try {
    const commentResult = await pool.request().query<{
      schema_name: string;
      table_name: string;
      column_name: string;
      comment: string | null;
    }>(`
      SELECT s.name AS schema_name,
             o.name AS table_name,
             c.name AS column_name,
             CONVERT(nvarchar(4000), ep.value) AS comment
        FROM sys.extended_properties ep
        JOIN sys.objects o ON ep.major_id = o.object_id
        JOIN sys.schemas s ON o.schema_id = s.schema_id
        JOIN sys.columns c ON ep.major_id = c.object_id AND ep.minor_id = c.column_id
       WHERE ep.class = 1
         AND ep.name = 'MS_Description'
         AND o.type IN ('U', 'V')
         AND o.is_ms_shipped = 0
         AND s.name NOT IN ('sys', 'INFORMATION_SCHEMA', 'guest')
    `);
    for (const row of commentResult.recordset ?? []) {
      const trimmed = row.comment?.trim();
      if (trimmed) {
        commentIndex.set(`${row.schema_name}.${row.table_name}.${row.column_name}`, trimmed);
      }
    }
  } catch {
    // Extended property reads may be denied or slow on restricted accounts.
  }

  for (const row of colResult.recordset ?? []) {
    const table = tablesByKey.get(`${row.schema_name}.${row.table_name}`);
    if (!table) continue;
    const comment = commentIndex.get(`${row.schema_name}.${row.table_name}.${row.name}`);
    const logicalType = mapDialectNativeType('mssql', row.data_type, row.data_type);
    const sensitive = isSensitiveColumnName(row.name);
    table.columns.push({
      name: row.name,
      dataType: row.data_type,
      nativeType: row.data_type,
      logicalType,
      nullable: Boolean(row.is_nullable),
      ...(comment ? { comment } : {}),
      ...(sensitive ? { isSensitive: true } : {}),
    });
  }

  try {
    const pkResult = await pool.request().query<{
      schema_name: string;
      table_name: string;
      column_name: string;
    }>(`
      SELECT s.name AS schema_name,
             t.name AS table_name,
             c.name AS column_name
        FROM sys.indexes i
        JOIN sys.index_columns ic
          ON i.object_id = ic.object_id AND i.index_id = ic.index_id
        JOIN sys.columns c
          ON ic.object_id = c.object_id AND ic.column_id = c.column_id
        JOIN sys.tables t ON i.object_id = t.object_id
        JOIN sys.schemas s ON t.schema_id = s.schema_id
       WHERE i.is_primary_key = 1
         AND t.is_ms_shipped = 0
         AND s.name NOT IN ('sys', 'INFORMATION_SCHEMA', 'guest')
       ORDER BY s.name, t.name, ic.key_ordinal
    `);
    for (const row of pkResult.recordset ?? []) {
      const table = tablesByKey.get(`${row.schema_name}.${row.table_name}`);
      if (!table) continue;
      table.primaryKey = [...(table.primaryKey ?? []), row.column_name];
    }
  } catch {
    // Primary key lookup is optional metadata.
  }

  const tables = Array.from(tablesByKey.values()).sort((left, right) => {
    const schemaDiff = left.schema.localeCompare(right.schema);
    return schemaDiff !== 0 ? schemaDiff : left.name.localeCompare(right.name);
  });

  return {
    tables,
    truncated,
    ...(truncated ? { truncatedBy: ['tables'] } : {}),
  };
}
