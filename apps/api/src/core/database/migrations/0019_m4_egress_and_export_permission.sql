-- M4-1: Data source three-tier egress policy, export toggle, column-level egress mode/masking rule,
-- and built-in admin export.use permission (creator and viewer remain ungranted by default).
-- Reserved migration version 0019 per ticket #40 (ADR 0005 Q2, Q7, Q10).
-- Designed for PostgreSQL 18 least-privilege application role (idempotent, no superuser extensions).

ALTER TABLE abi_data_source
  ADD COLUMN IF NOT EXISTS egress_policy VARCHAR(32) NOT NULL DEFAULT 'controlled_aggregate',
  ADD COLUMN IF NOT EXISTS allow_export BOOLEAN NOT NULL DEFAULT true;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'chk_abi_data_source_egress_policy'
      AND conrelid = 'abi_data_source'::regclass
  ) THEN
    ALTER TABLE abi_data_source
      ADD CONSTRAINT chk_abi_data_source_egress_policy
      CHECK (egress_policy IN ('metadata_only', 'controlled_aggregate', 'controlled_detail'));
  END IF;
END
$$;

ALTER TABLE abi_data_source_approved_column
  ADD COLUMN IF NOT EXISTS egress_mode VARCHAR(24) NOT NULL DEFAULT 'inherit',
  ADD COLUMN IF NOT EXISTS masking_rule VARCHAR(32) NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'chk_abi_ds_approved_col_egress_mode'
      AND conrelid = 'abi_data_source_approved_column'::regclass
  ) THEN
    ALTER TABLE abi_data_source_approved_column
      ADD CONSTRAINT chk_abi_ds_approved_col_egress_mode
      CHECK (egress_mode IN ('inherit', 'masked', 'block_egress'));
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'chk_abi_ds_approved_col_masking_rule'
      AND conrelid = 'abi_data_source_approved_column'::regclass
  ) THEN
    ALTER TABLE abi_data_source_approved_column
      ADD CONSTRAINT chk_abi_ds_approved_col_masking_rule
      CHECK (masking_rule IS NULL OR masking_rule IN ('partial_mask', 'hash', 'redact'));
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'chk_abi_ds_approved_col_masking_consistency'
      AND conrelid = 'abi_data_source_approved_column'::regclass
  ) THEN
    ALTER TABLE abi_data_source_approved_column
      ADD CONSTRAINT chk_abi_ds_approved_col_masking_consistency
      CHECK (egress_mode = 'masked' OR masking_rule IS NULL);
  END IF;
END
$$;

-- Grant export.use to built-in admin role only; creator and viewer default to ungranted.
INSERT INTO abi_role_permission (role_id, permission_code)
SELECT r.id, 'export.use'
FROM abi_role r
WHERE r.code = 'admin' AND r.is_builtin = true
ON CONFLICT (role_id, permission_code) DO NOTHING;
