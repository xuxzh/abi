/**
 * Built-in PostgreSQL `pg_type.oid` → type name mapping.
 * Keeps `mapDialectNativeType('postgresql', ...)` aligned with `pg` field metadata.
 */
const POSTGRESQL_OID_TYPE_NAMES: Readonly<Record<number, string>> = {
  16: 'bool',
  17: 'bytea',
  18: 'char',
  19: 'name',
  20: 'int8',
  21: 'int2',
  23: 'int4',
  25: 'text',
  26: 'oid',
  114: 'json',
  142: 'xml',
  600: 'point',
  700: 'float4',
  701: 'float8',
  705: 'unknown',
  790: 'money',
  829: 'macaddr',
  869: 'inet',
  1042: 'bpchar',
  1043: 'varchar',
  1082: 'date',
  1083: 'time',
  1114: 'timestamp',
  1184: 'timestamptz',
  1186: 'interval',
  1266: 'timetz',
  1560: 'bit',
  1562: 'varbit',
  1700: 'numeric',
  1790: 'refcursor',
  2205: 'regclass',
  2206: 'regtype',
  2950: 'uuid',
  3220: 'pg_lsn',
  3614: 'tsvector',
  3615: 'tsquery',
  3802: 'jsonb',
};

export function postgresqlTypeName(oid: number | string | undefined | null): string {
  const numeric = typeof oid === 'string' ? Number.parseInt(oid, 10) : oid;
  if (numeric === undefined || numeric === null || !Number.isFinite(numeric)) {
    return '';
  }
  return POSTGRESQL_OID_TYPE_NAMES[numeric] ?? String(numeric);
}
