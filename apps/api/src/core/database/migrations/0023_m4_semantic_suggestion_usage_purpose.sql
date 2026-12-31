-- M4-3: Allow 'semantic_suggestion' purpose in abi_model_usage.
-- Migration 0023 (0019, 0021, 0022 are reserved for concurrent M4 tickets #40, #44, #43).
-- ADR 0005 Q5, Q13 and ticket #42.
-- Idempotent and compatible with PostgreSQL 18 least-privilege application role.

DO $$
DECLARE
  constraint_name text;
BEGIN
  FOR constraint_name IN
    SELECT con.conname
    FROM pg_constraint con
    INNER JOIN pg_class rel ON rel.oid = con.conrelid
    INNER JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
    WHERE nsp.nspname = current_schema()
      AND rel.relname = 'abi_model_usage'
      AND con.contype = 'c'
      AND pg_get_constraintdef(con.oid) LIKE '%purpose%'
  LOOP
    EXECUTE format('ALTER TABLE abi_model_usage DROP CONSTRAINT %I', constraint_name);
  END LOOP;
END $$;

ALTER TABLE abi_model_usage
  ADD CONSTRAINT abi_model_usage_purpose_check
  CHECK (purpose IN ('capability_probe', 'chat', 'semantic_suggestion'));
