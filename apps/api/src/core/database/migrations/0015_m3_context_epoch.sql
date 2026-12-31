-- M3-13: Conversation context epoch start for persistent `current_turn_only` boundary
-- Reserved migration version 0015 per M3 coordination.
-- ADR 0004 Q37, Q38.

ALTER TABLE abi_agent_conversation
  ADD COLUMN IF NOT EXISTS context_start_task_id UUID NULL,
  ADD COLUMN IF NOT EXISTS context_start_at TIMESTAMPTZ NULL;
