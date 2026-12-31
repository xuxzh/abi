-- M3-17: Tiered retention policy settings & indexes
-- Reserved migration version 0012 (0011 reserved for M3-8).
-- ADR 0004 Q49, Q50.

INSERT INTO abi_system_setting (key, value, version)
VALUES
  ('conversation.retentionDays', '180'::jsonb, 1),
  ('taskEvent.retentionDays', '30'::jsonb, 1),
  ('modelUsage.retentionDays', '365'::jsonb, 1)
ON CONFLICT (key) DO NOTHING;

CREATE INDEX IF NOT EXISTS idx_abi_agent_conversation_last_activity
  ON abi_agent_conversation (last_activity_at);

CREATE INDEX IF NOT EXISTS idx_abi_agent_task_finished_at
  ON abi_agent_task (finished_at)
  WHERE finished_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_abi_model_usage_finished_at
  ON abi_model_usage (finished_at)
  WHERE finished_at IS NOT NULL;
