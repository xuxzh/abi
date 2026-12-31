-- M4-4: Exploration egress limits, result retention, export limits, and M4 task budget defaults.
-- Reserved migration version 0022 per ticket #43 (ADR 0005 Q2, Q3, Q10, Q11, Q12, Q15, Q16).
-- Idempotent and safe for PostgreSQL 18 least-privilege application role (no superuser extensions).

INSERT INTO abi_system_setting (key, value, version)
VALUES
  ('explorationResult.retentionDays', '7'::jsonb, 1),
  ('exploration.maxModelRows', '50'::jsonb, 1),
  ('exploration.maxModelBytes', '16384'::jsonb, 1),
  ('exploration.maxModelCellChars', '256'::jsonb, 1),
  ('exploration.exportMaxRows', '5000'::jsonb, 1),
  ('exploration.exportMaxBytes', '10485760'::jsonb, 1),
  ('exploration.exportRateLimitPerUserPerMinute', '5'::jsonb, 1)
ON CONFLICT (key) DO NOTHING;

-- Advance untouched M3 defaults (version = 1, updated_by IS NULL) to M4 exploration budgets
-- without overwriting explicit administrator customizations.
UPDATE abi_system_setting
SET value = '10'::jsonb
WHERE key = 'agent.maxModelCallsPerTask'
  AND version = 1
  AND updated_by IS NULL
  AND value = '6'::jsonb;

UPDATE abi_system_setting
SET value = '15'::jsonb
WHERE key = 'agent.maxToolCallsPerTask'
  AND version = 1
  AND updated_by IS NULL
  AND value = '10'::jsonb;
