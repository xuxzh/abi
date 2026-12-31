-- M3-3: Private Conversations owned strictly by user
-- Reserved migration version 0006 per issue #22.

CREATE TABLE IF NOT EXISTS abi_agent_conversation (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_user_id UUID NOT NULL REFERENCES abi_user(id) ON DELETE CASCADE,
  client_creation_id UUID NOT NULL,
  title VARCHAR(200) NOT NULL DEFAULT '',
  status VARCHAR(16) NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  last_activity_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_abi_agent_conversation_owner_creation
  ON abi_agent_conversation (owner_user_id, client_creation_id);

CREATE INDEX IF NOT EXISTS idx_abi_agent_conversation_owner_activity
  ON abi_agent_conversation (owner_user_id, last_activity_at DESC, created_at DESC, id DESC);
