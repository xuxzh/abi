-- M2 Baseline: Data Sources, Encrypted Credentials, Schema Snapshots, and Explicit Column-Level Approved Scope
-- Designed for PostgreSQL 18 least-privilege application role (no superuser extensions required).

CREATE TABLE IF NOT EXISTS abi_data_source (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name VARCHAR(128) NOT NULL,
  dialect VARCHAR(16) NOT NULL CHECK (dialect IN ('postgresql', 'mysql', 'mssql', 'dmdb')),
  status VARCHAR(16) NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  is_demo BOOLEAN NOT NULL DEFAULT false,
  host VARCHAR(253) NOT NULL,
  port INTEGER NOT NULL CHECK (port >= 1 AND port <= 65535),
  database_name VARCHAR(128) NOT NULL,
  default_schema VARCHAR(128) NULL,
  username VARCHAR(128) NOT NULL,
  tls_enabled BOOLEAN NOT NULL DEFAULT false,
  tls_allow_self_signed BOOLEAN NOT NULL DEFAULT false,
  connect_timeout_ms INTEGER NOT NULL DEFAULT 10000 CHECK (connect_timeout_ms >= 1000 AND connect_timeout_ms <= 30000),
  pool_max INTEGER NOT NULL DEFAULT 5 CHECK (pool_max >= 1 AND pool_max <= 20),
  read_only_verified BOOLEAN NOT NULL DEFAULT false,
  connection_verification_status VARCHAR(16) NOT NULL DEFAULT 'unverified' CHECK (connection_verification_status IN ('unverified', 'verified', 'failed')),
  last_tested_at TIMESTAMPTZ NULL,
  last_test_duration_ms INTEGER NULL,
  last_test_server_version VARCHAR(255) NULL,
  last_test_error_code VARCHAR(64) NULL,
  last_synced_at TIMESTAMPTZ NULL,
  config_version INTEGER NOT NULL DEFAULT 1 CHECK (config_version >= 1),
  created_by UUID NULL REFERENCES abi_user(id) ON DELETE SET NULL,
  updated_by UUID NULL REFERENCES abi_user(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_abi_data_source_status
  ON abi_data_source (status);

CREATE INDEX IF NOT EXISTS idx_abi_data_source_dialect
  ON abi_data_source (dialect);

CREATE UNIQUE INDEX IF NOT EXISTS uq_abi_data_source_single_demo
  ON abi_data_source (is_demo)
  WHERE is_demo = true;

CREATE TABLE IF NOT EXISTS abi_data_source_secret (
  data_source_id UUID PRIMARY KEY REFERENCES abi_data_source(id) ON DELETE CASCADE,
  secret_kind VARCHAR(32) NOT NULL DEFAULT 'database_password' CHECK (secret_kind IN ('database_password', 'tls_private_key')),
  key_version VARCHAR(16) NOT NULL DEFAULT 'v1',
  algorithm VARCHAR(32) NOT NULL DEFAULT 'aes-256-gcm' CHECK (algorithm = 'aes-256-gcm'),
  iv VARCHAR(64) NOT NULL,
  auth_tag VARCHAR(64) NOT NULL,
  ciphertext TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS abi_data_source_schema_snapshot (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  data_source_id UUID NOT NULL REFERENCES abi_data_source(id) ON DELETE CASCADE,
  database_name VARCHAR(128) NOT NULL,
  schema_fingerprint CHAR(64) NOT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'ok' CHECK (status IN ('ok', 'partial', 'failed')),
  truncated BOOLEAN NOT NULL DEFAULT false,
  truncated_by JSONB NULL,
  tables JSONB NOT NULL DEFAULT '[]'::jsonb,
  synced_by UUID NULL REFERENCES abi_user(id) ON DELETE SET NULL,
  synced_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_abi_ds_schema_snapshot_ds
  ON abi_data_source_schema_snapshot (data_source_id);

CREATE TABLE IF NOT EXISTS abi_data_source_approved_column (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  data_source_id UUID NOT NULL REFERENCES abi_data_source(id) ON DELETE CASCADE,
  database_name VARCHAR(128) NOT NULL,
  schema_name VARCHAR(128) NOT NULL,
  table_name VARCHAR(128) NOT NULL,
  column_name VARCHAR(128) NOT NULL,
  approved_by UUID NULL REFERENCES abi_user(id) ON DELETE SET NULL,
  approved_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_abi_ds_approved_column
  ON abi_data_source_approved_column (data_source_id, database_name, schema_name, table_name, column_name);

CREATE INDEX IF NOT EXISTS idx_abi_ds_approved_column_ds_table
  ON abi_data_source_approved_column (data_source_id, database_name, schema_name, table_name);

UPDATE abi_instance_meta
SET schema_baseline = 'm2'
WHERE id = 1 AND schema_baseline = 'm1';
