-- M4-5: Exploration runtime persistence on conversations and exploration result/presentation/clarification tables.
-- Reserved migration version 0021 per ticket #44 (ADR 0005 Q8, Q10, Q15).
-- Designed for PostgreSQL 18 least-privilege application role (idempotent, no superuser extensions).

ALTER TABLE abi_agent_conversation
  ADD COLUMN IF NOT EXISTS active_data_source_mode VARCHAR(24) NOT NULL DEFAULT 'none',
  ADD COLUMN IF NOT EXISTS active_data_source_id UUID NULL REFERENCES abi_data_source(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS confirmed_context JSONB NOT NULL DEFAULT '{}'::jsonb;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'chk_abi_agent_conversation_ds_mode'
      AND conrelid = 'abi_agent_conversation'::regclass
  ) THEN
    ALTER TABLE abi_agent_conversation
      ADD CONSTRAINT chk_abi_agent_conversation_ds_mode
      CHECK (active_data_source_mode IN ('none', 'single', 'authorized_all'));
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'chk_abi_agent_conversation_confirmed_context'
      AND conrelid = 'abi_agent_conversation'::regclass
  ) THEN
    ALTER TABLE abi_agent_conversation
      ADD CONSTRAINT chk_abi_agent_conversation_confirmed_context
      CHECK (jsonb_typeof(confirmed_context) = 'object');
  END IF;
END
$$;

CREATE TABLE IF NOT EXISTS abi_exploration_query_result (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id UUID NOT NULL REFERENCES abi_agent_conversation(id) ON DELETE CASCADE,
  task_id UUID NOT NULL REFERENCES abi_agent_task(id) ON DELETE CASCADE,
  owner_user_id UUID NOT NULL REFERENCES abi_user(id) ON DELETE CASCADE,
  data_source_id UUID NULL REFERENCES abi_data_source(id) ON DELETE SET NULL,
  data_source_name VARCHAR(128) NOT NULL DEFAULT '',
  dialect VARCHAR(16) NOT NULL CHECK (dialect IN ('postgresql', 'mysql', 'mssql', 'dmdb')),
  sql_text TEXT NOT NULL,
  sql_fingerprint CHAR(64) NOT NULL,
  param_names JSONB NOT NULL DEFAULT '[]'::jsonb,
  referenced_columns JSONB NOT NULL DEFAULT '[]'::jsonb,
  columns JSONB NOT NULL DEFAULT '[]'::jsonb,
  rows JSONB NULL,
  row_count INTEGER NOT NULL DEFAULT 0 CHECK (row_count >= 0),
  rows_byte_size INTEGER NOT NULL DEFAULT 0 CHECK (rows_byte_size >= 0),
  truncated BOOLEAN NOT NULL DEFAULT false,
  truncation_reason VARCHAR(32) NULL CHECK (truncation_reason IS NULL OR truncation_reason IN ('source_limit', 'row_limit', 'byte_limit')),
  duration_ms INTEGER NOT NULL DEFAULT 0 CHECK (duration_ms >= 0),
  egress_policy_applied VARCHAR(32) NOT NULL CHECK (egress_policy_applied IN ('metadata_only', 'controlled_aggregate', 'controlled_detail')),
  egress_decision VARCHAR(32) NOT NULL CHECK (egress_decision IN ('metadata_only', 'aggregate_allowed', 'detail_allowed', 'downgraded_to_user_only', 'blocked')),
  rows_purged_at TIMESTAMPTZ NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (jsonb_typeof(param_names) = 'array'),
  CHECK (jsonb_typeof(referenced_columns) = 'array'),
  CHECK (jsonb_typeof(columns) = 'array'),
  CHECK (rows IS NULL OR jsonb_typeof(rows) = 'array')
);

CREATE INDEX IF NOT EXISTS idx_abi_exploration_result_expires
  ON abi_exploration_query_result (expires_at, id)
  WHERE rows_purged_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_abi_exploration_result_conversation
  ON abi_exploration_query_result (conversation_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_abi_exploration_result_task
  ON abi_exploration_query_result (task_id, created_at ASC, id ASC);

CREATE INDEX IF NOT EXISTS idx_abi_exploration_result_owner
  ON abi_exploration_query_result (owner_user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS abi_exploration_presentation (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id UUID NOT NULL REFERENCES abi_agent_conversation(id) ON DELETE CASCADE,
  task_id UUID NOT NULL REFERENCES abi_agent_task(id) ON DELETE CASCADE,
  owner_user_id UUID NOT NULL REFERENCES abi_user(id) ON DELETE CASCADE,
  title VARCHAR(200) NOT NULL,
  period_label VARCHAR(128) NULL,
  caveats JSONB NOT NULL DEFAULT '[]'::jsonb,
  disclosures JSONB NOT NULL DEFAULT '{}'::jsonb,
  blocks JSONB NOT NULL DEFAULT '[]'::jsonb,
  validated_result_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (jsonb_typeof(caveats) = 'array'),
  CHECK (jsonb_typeof(disclosures) = 'object'),
  CHECK (jsonb_typeof(blocks) = 'array'),
  CHECK (jsonb_typeof(validated_result_ids) = 'array')
);

CREATE INDEX IF NOT EXISTS idx_abi_exploration_presentation_conversation
  ON abi_exploration_presentation (conversation_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_abi_exploration_presentation_task
  ON abi_exploration_presentation (task_id, created_at ASC, id ASC);

CREATE TABLE IF NOT EXISTS abi_exploration_clarification (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id UUID NOT NULL REFERENCES abi_agent_conversation(id) ON DELETE CASCADE,
  task_id UUID NOT NULL REFERENCES abi_agent_task(id) ON DELETE CASCADE,
  owner_user_id UUID NOT NULL REFERENCES abi_user(id) ON DELETE CASCADE,
  question VARCHAR(500) NOT NULL,
  ambiguity_tags JSONB NOT NULL DEFAULT '[]'::jsonb,
  options JSONB NOT NULL DEFAULT '[]'::jsonb,
  allow_free_text BOOLEAN NOT NULL DEFAULT true,
  context_summary VARCHAR(500) NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'answered', 'superseded', 'dismissed')),
  answered_by_task_id UUID NULL REFERENCES abi_agent_task(id) ON DELETE SET NULL,
  response_payload JSONB NULL,
  answered_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (jsonb_typeof(ambiguity_tags) = 'array'),
  CHECK (jsonb_typeof(options) = 'array'),
  CHECK (response_payload IS NULL OR jsonb_typeof(response_payload) = 'object')
);

CREATE INDEX IF NOT EXISTS idx_abi_exploration_clarification_conversation
  ON abi_exploration_clarification (conversation_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_abi_exploration_clarification_task
  ON abi_exploration_clarification (task_id, created_at ASC, id ASC);

CREATE INDEX IF NOT EXISTS idx_abi_exploration_clarification_open
  ON abi_exploration_clarification (conversation_id, status)
  WHERE status = 'open';
