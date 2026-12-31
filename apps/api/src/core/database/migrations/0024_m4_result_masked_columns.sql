-- M4 code-review fix: store per-column effective egress mode and masking rule snapshot
-- on exploration query results so multi-turn history revalidation catches inherit -> masked
-- tightenings and masking rule changes (fail-closed when absent on legacy rows).
-- Designed for PostgreSQL 18 least-privilege application role (idempotent, no superuser extensions).

ALTER TABLE abi_exploration_query_result
  ADD COLUMN IF NOT EXISTS egress_modes_applied JSONB NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'chk_abi_exploration_result_egress_modes_applied'
      AND conrelid = 'abi_exploration_query_result'::regclass
  ) THEN
    ALTER TABLE abi_exploration_query_result
      ADD CONSTRAINT chk_abi_exploration_result_egress_modes_applied
      CHECK (egress_modes_applied IS NULL OR jsonb_typeof(egress_modes_applied) = 'object');
  END IF;
END
$$;
