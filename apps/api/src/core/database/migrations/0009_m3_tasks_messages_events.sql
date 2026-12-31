-- M3-6: Agent tasks, messages, and persistent task events
-- Reserved migration version 0009 per issue #25.
-- ADR 0004 Q6, Q19-Q24, Q30, Q43, Q44.
-- Note: Receipt is projected directly from abi_agent_task (no separate receipt table).

CREATE TABLE IF NOT EXISTS abi_agent_task (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id UUID NOT NULL REFERENCES abi_agent_conversation(id) ON DELETE CASCADE,
  owner_user_id UUID NOT NULL REFERENCES abi_user(id) ON DELETE CASCADE,
  client_request_id UUID NOT NULL,
  request_fingerprint_version INTEGER NOT NULL DEFAULT 1 CHECK (request_fingerprint_version >= 1),
  request_fingerprint CHAR(64) NOT NULL,
  action VARCHAR(32) NOT NULL CHECK (action IN ('send', 'regenerate', 'continue')),
  related_task_id UUID NULL REFERENCES abi_agent_task(id) ON DELETE SET NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'accepted' CHECK (
    status IN ('accepted', 'running', 'cancelling', 'succeeded', 'failed', 'cancelled', 'interrupted')
  ),
  reason_code VARCHAR(64) NULL,
  termination_category VARCHAR(32) NULL CHECK (
    termination_category IS NULL
    OR termination_category IN ('normal', 'user_cancel', 'restart', 'network', 'security', 'error')
  ),
  model_id UUID NULL REFERENCES abi_model(id) ON DELETE SET NULL,
  provider_id UUID NULL REFERENCES abi_model_provider(id) ON DELETE SET NULL,
  skill_id VARCHAR(64) NULL,
  skill_version VARCHAR(32) NULL,
  execution_id UUID NULL,
  claimed_at TIMESTAMPTZ NULL,
  input_snapshot JSONB NOT NULL,
  config_snapshot JSONB NOT NULL,
  user_message_id UUID NULL,
  assistant_message_id UUID NULL,
  next_event_seq INTEGER NOT NULL DEFAULT 1 CHECK (next_event_seq >= 1),
  last_error_code VARCHAR(64) NULL,
  last_error_message_key VARCHAR(128) NULL,
  model_calls_used INTEGER NOT NULL DEFAULT 0 CHECK (model_calls_used >= 0),
  tool_calls_used INTEGER NOT NULL DEFAULT 0 CHECK (tool_calls_used >= 0),
  accepted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  started_at TIMESTAMPTZ NULL,
  cancelling_at TIMESTAMPTZ NULL,
  finished_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_abi_agent_task_conversation_request
  ON abi_agent_task (conversation_id, client_request_id);

-- Enforce at most one active task per conversation in PostgreSQL.
CREATE UNIQUE INDEX IF NOT EXISTS uq_abi_agent_task_active_conversation
  ON abi_agent_task (conversation_id)
  WHERE status IN ('accepted', 'running', 'cancelling');

CREATE INDEX IF NOT EXISTS idx_abi_agent_task_owner_active
  ON abi_agent_task (owner_user_id, status)
  WHERE status IN ('accepted', 'running', 'cancelling');

CREATE INDEX IF NOT EXISTS idx_abi_agent_task_global_active
  ON abi_agent_task (status)
  WHERE status IN ('accepted', 'running', 'cancelling');

CREATE INDEX IF NOT EXISTS idx_abi_agent_task_conversation_created
  ON abi_agent_task (conversation_id, created_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS abi_agent_message (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id UUID NOT NULL REFERENCES abi_agent_conversation(id) ON DELETE CASCADE,
  task_id UUID NOT NULL REFERENCES abi_agent_task(id) ON DELETE CASCADE,
  owner_user_id UUID NOT NULL REFERENCES abi_user(id) ON DELETE CASCADE,
  role VARCHAR(16) NOT NULL CHECK (role IN ('user', 'assistant')),
  status VARCHAR(16) NOT NULL CHECK (
    status IN ('pending', 'streaming', 'completed', 'partial', 'hidden', 'failed')
  ),
  content TEXT NOT NULL DEFAULT '',
  covered_event_seq INTEGER NOT NULL DEFAULT 0 CHECK (covered_event_seq >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_abi_agent_message_task_role
  ON abi_agent_message (task_id, role);

CREATE INDEX IF NOT EXISTS idx_abi_agent_message_conversation_created
  ON abi_agent_message (conversation_id, created_at ASC, id ASC);

CREATE TABLE IF NOT EXISTS abi_agent_task_event (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id UUID NOT NULL REFERENCES abi_agent_conversation(id) ON DELETE CASCADE,
  task_id UUID NOT NULL REFERENCES abi_agent_task(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL CHECK (seq >= 1),
  event_type VARCHAR(64) NOT NULL,
  payload JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_abi_agent_task_event_task_seq
  ON abi_agent_task_event (task_id, seq);

CREATE INDEX IF NOT EXISTS idx_abi_agent_task_event_task_created
  ON abi_agent_task_event (task_id, created_at ASC);
