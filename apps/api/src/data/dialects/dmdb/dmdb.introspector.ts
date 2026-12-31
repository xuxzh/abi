import {
  isSensitiveColumnName,
  mapDialectNativeType,
  type SnapshotTable,
} from '@abi/shared';
import type {
  DialectConnectionConfig,
  DialectIntrospectResult,
} from '../dialect-adapter.js';
import type { DmdbConnectionLike, DmdbDriverModule } from './dmdb-module-loader.js';

const MAX_TABLES = 1_000;
const DMDB_SYSTEM_OWNERS = new Set(['SYS', 'SYSAUDITOR', 'SYSSSO', 'CTISYS']);

function rowField(row: Record<string, unknown>, key: string): unknown {
  if (Object.prototype.hasOwnProperty.call(row, key)) {
    return row[key];
  }
  const lower = key.toLowerCase();
  const matched = Object.keys(row).find((k) => k.toLowerCase() === lower);
  return matched ? row[matched] : undefined;
}

function asString(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'bigint') return value.toString();
  return null;
}

function asNullable(value: unknown): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'string') {
    const normalized = value.trim().toUpperCase();
    return normalized === 'Y' || normalized === 'YES' || normalized === 'TRUE' || normalized === '1';
  }
  return true;
}

export async function introspectDmdbSchema(
  connection: DmdbConnectionLike,
  config: DialectConnectionConfig,
  driver: DmdbDriverModule,
): Promise<DialectIntrospectResult> {
  const executeOpts = {
    outFormat: driver.OUT_FORMAT_OBJECT,
    extendedMetaData: true,
  };

  let owner = config.defaultSchema?.trim() || '';
  if (!owner) {
    const currentUser = await connection.execute('SELECT USER AS CURRENT_USER FROM DUAL', [], executeOpts);
    const detected = currentUser.rows?.[0]
      ? asString(rowField(currentUser.rows[0], 'CURRENT_USER'))
      : null;
    owner = detected?.trim() || config.username.trim();
  }

  if (!owner || DMDB_SYSTEM_OWNERS.has(owner.toUpperCase())) {
    return { tables: [], truncated: false };
  }

  const databaseLabel = config.database || owner;

  const objectsResult = await connection.execute(
    `SELECT OBJECT_NAME AS NAME, OBJECT_TYPE AS OBJECT_TYPE
       FROM ALL_OBJECTS
      WHERE OWNER = ?
        AND OBJECT_TYPE IN ('TABLE', 'VIEW')
      ORDER BY OBJECT_NAME`,
    [owner],
    executeOpts,
  );
  const rawTables = objectsResult.rows ?? [];
  const truncated = rawTables.length > MAX_TABLES;
  const selectedTables = truncated ? rawTables.slice(0, MAX_TABLES) : rawTables;

  const tablesByName = new Map<string, SnapshotTable>();
  for (const row of selectedTables) {
    const name = asString(rowField(row, 'NAME'));
    if (!name) continue;
    const objType = asString(rowField(row, 'OBJECT_TYPE'))?.toUpperCase();
    tablesByName.set(name, {
      database: databaseLabel,
      schema: owner,
      name,
      type: objType === 'VIEW' ? 'view' : 'table',
      columns: [],
    });
  }

  if (tablesByName.size === 0) {
    return { tables: [], truncated: false };
  }

  const columnsResult = await connection.execute(
    `SELECT TABLE_NAME AS TABLE_NAME,
            COLUMN_NAME AS NAME,
            DATA_TYPE AS DATA_TYPE,
            NULLABLE AS IS_NULLABLE
       FROM ALL_TAB_COLUMNS
      WHERE OWNER = ?
      ORDER BY TABLE_NAME, COLUMN_ID`,
    [owner],
    executeOpts,
  );

  // Best-effort column comments lookup; skip gracefully if restricted by account privileges.
  const commentMap = new Map<string, string>();
  try {
    const commentResult = await connection.execute(
      `SELECT TABLE_NAME AS TABLE_NAME,
              COLUMN_NAME AS COLUMN_NAME,
              COMMENTS AS COMMENTS
         FROM ALL_COL_COMMENTS
        WHERE OWNER = ?
          AND COMMENTS IS NOT NULL`,
      [owner],
      executeOpts,
    );
    for (const row of commentResult.rows ?? []) {
      const tableName = asString(rowField(row, 'TABLE_NAME'));
      const colName = asString(rowField(row, 'COLUMN_NAME'));
      const comment = asString(rowField(row, 'COMMENTS'))?.trim();
      if (tableName && colName && comment) {
        commentMap.set(`${tableName}.${colName}`, comment);
      }
    }
  } catch {
    // Degrade gracefully when dictionary comment views are restricted.
  }

  for (const row of columnsResult.rows ?? []) {
    const tableName = asString(rowField(row, 'TABLE_NAME'));
    const colName = asString(rowField(row, 'NAME'));
    const dataType = asString(rowField(row, 'DATA_TYPE')) ?? 'unknown';
    if (!tableName || !colName) continue;
    const table = tablesByName.get(tableName);
    if (!table) continue;
    const comment = commentMap.get(`${tableName}.${colName}`);
    const logicalType = mapDialectNativeType('dmdb', dataType, dataType);
    const sensitive = isSensitiveColumnName(colName);
    table.columns.push({
      name: colName,
      dataType,
      nativeType: dataType,
      logicalType,
      nullable: asNullable(rowField(row, 'IS_NULLABLE')),
      ...(comment ? { comment } : {}),
      ...(sensitive ? { isSensitive: true } : {}),
    });
  }

  try {
    const pkResult = await connection.execute(
      `SELECT ic.TABLE_NAME AS TABLE_NAME,
              ic.COLUMN_NAME AS COLUMN_NAME
         FROM ALL_CONSTRAINTS c
         JOIN ALL_CONS_COLUMNS ic
           ON c.OWNER = ic.OWNER
          AND c.CONSTRAINT_NAME = ic.CONSTRAINT_NAME
        WHERE c.OWNER = ?
          AND c.CONSTRAINT_TYPE = 'P'
        ORDER BY ic.TABLE_NAME, ic.POSITION`,
      [owner],
      executeOpts,
    );
    for (const row of pkResult.rows ?? []) {
      const tableName = asString(rowField(row, 'TABLE_NAME'));
      const colName = asString(rowField(row, 'COLUMN_NAME'));
      if (!tableName || !colName) continue;
      const table = tablesByName.get(tableName);
      if (!table) continue;
      table.primaryKey = [...(table.primaryKey ?? []), colName];
    }
  } catch {
    // Primary key lookup is optional metadata.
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
