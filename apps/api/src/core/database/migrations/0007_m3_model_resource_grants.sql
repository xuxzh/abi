-- M3-4: Model Resource Grants & Default Model Setting
-- Reserved migration version 0007 per ticket #23 (ADR 0004 Q5, Q13, Q15-Q17, Q50).
-- Extends abi_resource_grant to support resource_kind = 'model' with strict
-- role-only, concrete UUID resource_id, and 'use'-only action constraints,
-- and seeds the model.defaultModelId system setting.

DO $$
DECLARE
  v_conname TEXT;
BEGIN
  -- Drop any existing CHECK constraint on abi_resource_grant that references resource_kind
  FOR v_conname IN
    SELECT c.conname
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    WHERE t.relname = 'abi_resource_grant'
      AND c.contype = 'c'
      AND pg_get_constraintdef(c.oid) LIKE '%resource_kind%'
  LOOP
    EXECUTE format('ALTER TABLE abi_resource_grant DROP CONSTRAINT %I', v_conname);
  END LOOP;
END
$$;

ALTER TABLE abi_resource_grant
  ADD CONSTRAINT chk_abi_resource_grant_resource_kind
  CHECK (resource_kind IN ('data_source', 'page', 'model'));

ALTER TABLE abi_resource_grant
  ADD CONSTRAINT chk_abi_resource_grant_kind_action
  CHECK (
    (resource_kind = 'data_source' AND action IN ('use', 'manage'))
    OR (resource_kind = 'page' AND action IN ('view', 'edit', 'publish', 'delete'))
    OR (resource_kind = 'model' AND action = 'use')
  );

ALTER TABLE abi_resource_grant
  ADD CONSTRAINT chk_abi_resource_grant_model_rules
  CHECK (
    resource_kind <> 'model'
    OR (
      subject_type = 'role'
      AND resource_id IS NOT NULL
      AND btrim(resource_id) <> ''
      AND resource_id <> '*'
      AND resource_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      AND action = 'use'
    )
  );

INSERT INTO abi_system_setting (key, value, version)
VALUES ('model.defaultModelId', 'null'::jsonb, 1)
ON CONFLICT (key) DO NOTHING;
