import {
  isSensitiveColumnName,
  mapDialectNativeType,
  type SnapshotTable,
} from '@abi/shared';
import type { FieldPacket, PoolConnection, RowDataPacket } from 'mysql2/promise';
import type { DialectIntrospectResult } from '../dialect-adapter.js';
import { DialectExecutionError } from '../dialect-error.js';

const MAX_TABLES = 1_000;

export async function introspectMysqlSchema(
  connection: PoolConnection,
  expectedDatabase: string,
): Promise<DialectIntrospectResult> {
  const [dbRows] = await connection.query<RowDataPacket[]>(
    'SELECT DATABASE() AS current_db',
  );
  const currentDatabase =
    (dbRows[0] as { current_db?: string | null } | undefined)?.current_db ?? expectedDatabase;
  if (currentDatabase !== expectedDatabase) {
    throw new DialectExecutionError(
      'DATABASE_NOT_FOUND',
      `Connected MySQL database "${currentDatabase}" does not match configured database "${expectedDatabase}"`,
      'mysql',
      'introspectSchema',
    );
  }

  const [tableRows] = await connection.query<RowDataPacket[]>(
    `SELECT table_name AS name,
            table_type AS type
       FROM information_schema.tables
      WHERE table_schema = ?
        AND table_type IN ('BASE TABLE', 'VIEW')
      ORDER BY table_name
      LIMIT ?`,
    [currentDatabase, MAX_TABLES + 1],
  );

  const truncated = tableRows.length > MAX_TABLES;
  const selectedTables = truncated ? tableRows.slice(0, MAX_TABLES) : tableRows;

  const tablesByName = new Map<string, SnapshotTable>();
  for (const row of selectedTables as Array<{ name: string; type: string }>) {
    tablesByName.set(row.name, {
      database: currentDatabase,
      schema: currentDatabase,
      name: row.name,
      type: row.type === 'VIEW' ? 'view' : 'table',
      columns: [],
    });
  }

  if (tablesByName.size === 0) {
    return {
      tables: [],
      truncated: false,
    };
  }

  const [columnRows] = await connection.query<RowDataPacket[]>(
    `SELECT table_name AS table_name,
            column_name AS name,
            data_type AS data_type,
            column_type AS native_type,
            is_nullable AS is_nullable,
            column_comment AS comment
       FROM information_schema.columns
      WHERE table_schema = ?
      ORDER BY table_name, ordinal_position`,
    [currentDatabase],
  );

  for (const row of columnRows as Array<{
    table_name: string;
    name: string;
    data_type: string;
    native_type: string;
    is_nullable: string;
    comment: string | null;
  }>) {
    const table = tablesByName.get(row.table_name);
    if (!table) {
      continue;
    }
    const comment = row.comment?.trim();
    const logicalType = mapDialectNativeType('mysql', row.data_type, row.native_type);
    const sensitive = isSensitiveColumnName(row.name);
    table.columns.push({
      name: row.name,
      dataType: row.data_type,
      nativeType: row.native_type,
      logicalType,
      nullable: row.is_nullable === 'YES',
      ...(comment ? { comment } : {}),
      ...(sensitive ? { isSensitive: true } : {}),
    });
  }

  const [pkRows] = await connection.query<RowDataPacket[]>(
    `SELECT table_name AS table_name,
            column_name AS column_name
       FROM information_schema.key_column_usage
      WHERE table_schema = ?
        AND constraint_name = 'PRIMARY'
      ORDER BY table_name, ordinal_position`,
    [currentDatabase],
  );

  for (const row of pkRows as Array<{ table_name: string; column_name: string }>) {
    const table = tablesByName.get(row.table_name);
    if (!table) {
      continue;
    }
    table.primaryKey = [...(table.primaryKey ?? []), row.column_name];
  }

  const tables = Array.from(tablesByName.values()).sort((left, right) =>
    left.name.localeCompare(right.name),
  );

  return {
    tables,
    truncated,
    ...(truncated ? { truncatedBy: ['tables'] } : {}),
  };
}

const MYSQL_PROTOCOL_TYPE_NAMES: Readonly<Record<number, string>> = {
  0: 'DECIMAL',
  1: 'TINYINT',
  2: 'SMALLINT',
  3: 'INT',
  4: 'FLOAT',
  5: 'DOUBLE',
  7: 'TIMESTAMP',
  8: 'BIGINT',
  9: 'MEDIUMINT',
  10: 'DATE',
  11: 'TIME',
  12: 'DATETIME',
  13: 'YEAR',
  15: 'VARCHAR',
  16: 'BIT',
  245: 'JSON',
  246: 'DECIMAL',
  247: 'ENUM',
  248: 'SET',
  249: 'TINYTEXT',
  250: 'MEDIUMTEXT',
  251: 'LONGTEXT',
  252: 'TEXT',
  253: 'VARCHAR',
  254: 'CHAR',
  255: 'GEOMETRY',
};

export function mysqlNativeType(field: FieldPacket): string {
  if (field.typeName) {
    return field.typeName;
  }
  const code = Number(field.columnType ?? field.type ?? Number.NaN);
  if (code === 1 && field.columnLength === 1) {
    return 'TINYINT(1)';
  }
  if (code === 16 && field.columnLength === 1) {
    return 'BIT(1)';
  }
  return MYSQL_PROTOCOL_TYPE_NAMES[code] ?? String(field.columnType ?? field.type ?? '');
}
