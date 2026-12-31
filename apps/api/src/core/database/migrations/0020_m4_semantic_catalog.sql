-- M4-2: Semantic Catalog tables (tables, columns, relations, terms & metrics)
-- Reserved migration version 0020 per ADR 0005 Q10 and issue #41.
-- Designed for PostgreSQL 18 least-privilege application role (no superuser extensions).

CREATE TABLE IF NOT EXISTS abi_semantic_table (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  data_source_id UUID NOT NULL REFERENCES abi_data_source(id) ON DELETE CASCADE,
  database_name VARCHAR(128) NOT NULL,
  schema_name VARCHAR(128) NOT NULL,
  table_name VARCHAR(128) NOT NULL,
  display_name VARCHAR(128) NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  aliases JSONB NOT NULL DEFAULT '[]'::jsonb,
  status VARCHAR(16) NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'confirmed')),
  source_origin VARCHAR(24) NOT NULL DEFAULT 'manual' CHECK (source_origin IN ('manual', 'ai_suggested', 'demo_seed')),
  confirmed_by UUID NULL REFERENCES abi_user(id) ON DELETE SET NULL,
  confirmed_at TIMESTAMPTZ NULL,
  created_by UUID NULL REFERENCES abi_user(id) ON DELETE SET NULL,
  updated_by UUID NULL REFERENCES abi_user(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (jsonb_typeof(aliases) = 'array')
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_abi_semantic_table_ds_ref
  ON abi_semantic_table (data_source_id, database_name, schema_name, table_name);

CREATE INDEX IF NOT EXISTS idx_abi_semantic_table_ds_status
  ON abi_semantic_table (data_source_id, status);

CREATE TABLE IF NOT EXISTS abi_semantic_column (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  data_source_id UUID NOT NULL REFERENCES abi_data_source(id) ON DELETE CASCADE,
  database_name VARCHAR(128) NOT NULL,
  schema_name VARCHAR(128) NOT NULL,
  table_name VARCHAR(128) NOT NULL,
  column_name VARCHAR(128) NOT NULL,
  display_name VARCHAR(128) NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  aliases JSONB NOT NULL DEFAULT '[]'::jsonb,
  semantic_role VARCHAR(32) NULL CHECK (semantic_role IS NULL OR semantic_role IN ('dimension', 'measure', 'time', 'identifier', 'currency', 'status', 'attribute')),
  unit VARCHAR(64) NULL,
  enum_values JSONB NOT NULL DEFAULT '[]'::jsonb,
  status VARCHAR(16) NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'confirmed')),
  source_origin VARCHAR(24) NOT NULL DEFAULT 'manual' CHECK (source_origin IN ('manual', 'ai_suggested', 'demo_seed')),
  confirmed_by UUID NULL REFERENCES abi_user(id) ON DELETE SET NULL,
  confirmed_at TIMESTAMPTZ NULL,
  created_by UUID NULL REFERENCES abi_user(id) ON DELETE SET NULL,
  updated_by UUID NULL REFERENCES abi_user(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (jsonb_typeof(aliases) = 'array'),
  CHECK (jsonb_typeof(enum_values) = 'array')
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_abi_semantic_column_ds_ref
  ON abi_semantic_column (data_source_id, database_name, schema_name, table_name, column_name);

CREATE INDEX IF NOT EXISTS idx_abi_semantic_column_ds_status
  ON abi_semantic_column (data_source_id, status);

CREATE TABLE IF NOT EXISTS abi_semantic_relation (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  data_source_id UUID NOT NULL REFERENCES abi_data_source(id) ON DELETE CASCADE,
  source_database VARCHAR(128) NOT NULL,
  source_schema VARCHAR(128) NOT NULL,
  source_table VARCHAR(128) NOT NULL,
  source_column VARCHAR(128) NOT NULL,
  target_database VARCHAR(128) NOT NULL,
  target_schema VARCHAR(128) NOT NULL,
  target_table VARCHAR(128) NOT NULL,
  target_column VARCHAR(128) NOT NULL,
  join_type VARCHAR(16) NOT NULL DEFAULT 'inner' CHECK (join_type IN ('inner', 'left', 'right', 'full')),
  cardinality VARCHAR(24) NOT NULL DEFAULT 'many_to_one' CHECK (cardinality IN ('one_to_one', 'one_to_many', 'many_to_one', 'many_to_many')),
  description TEXT NOT NULL DEFAULT '',
  status VARCHAR(16) NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'confirmed')),
  source_origin VARCHAR(24) NOT NULL DEFAULT 'manual' CHECK (source_origin IN ('manual', 'ai_suggested', 'demo_seed')),
  confirmed_by UUID NULL REFERENCES abi_user(id) ON DELETE SET NULL,
  confirmed_at TIMESTAMPTZ NULL,
  created_by UUID NULL REFERENCES abi_user(id) ON DELETE SET NULL,
  updated_by UUID NULL REFERENCES abi_user(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_abi_semantic_relation_ds_endpoints
  ON abi_semantic_relation (
    data_source_id,
    source_database,
    source_schema,
    source_table,
    source_column,
    target_database,
    target_schema,
    target_table,
    target_column
  );

CREATE INDEX IF NOT EXISTS idx_abi_semantic_relation_ds_status
  ON abi_semantic_relation (data_source_id, status);

CREATE TABLE IF NOT EXISTS abi_semantic_term (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  data_source_id UUID NOT NULL REFERENCES abi_data_source(id) ON DELETE CASCADE,
  kind VARCHAR(16) NOT NULL CHECK (kind IN ('term', 'metric')),
  code VARCHAR(64) NOT NULL,
  name VARCHAR(128) NOT NULL,
  aliases JSONB NOT NULL DEFAULT '[]'::jsonb,
  definition TEXT NOT NULL,
  filter_sql TEXT NULL,
  aggregation_sql TEXT NULL,
  referenced_columns JSONB NOT NULL DEFAULT '[]'::jsonb,
  unit VARCHAR(64) NULL,
  currency_note TEXT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'confirmed')),
  source_origin VARCHAR(24) NOT NULL DEFAULT 'manual' CHECK (source_origin IN ('manual', 'ai_suggested', 'demo_seed')),
  confirmed_by UUID NULL REFERENCES abi_user(id) ON DELETE SET NULL,
  confirmed_at TIMESTAMPTZ NULL,
  created_by UUID NULL REFERENCES abi_user(id) ON DELETE SET NULL,
  updated_by UUID NULL REFERENCES abi_user(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (jsonb_typeof(aliases) = 'array'),
  CHECK (jsonb_typeof(referenced_columns) = 'array')
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_abi_semantic_term_ds_code
  ON abi_semantic_term (data_source_id, code);

CREATE INDEX IF NOT EXISTS idx_abi_semantic_term_ds_status
  ON abi_semantic_term (data_source_id, status);
