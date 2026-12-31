-- M3-7: Atomic request seal tombstones for unknown submissions
-- Reserved migration version 0010 per issue #26.
-- ADR 0004 Q53: Persists only necessary identifiers (no message body, no task, no receipt, no quota charge).
-- Retained until conversation deletion (ON DELETE CASCADE).

CREATE TABLE IF NOT EXISTS abi_agent_request_seal (
  conversation_id UUID NOT NULL REFERENCES abi_agent_conversation(id) ON DELETE CASCADE,
  client_request_id UUID NOT NULL,
  owner_user_id UUID NOT NULL REFERENCES abi_user(id) ON DELETE CASCADE,
  sealed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (conversation_id, client_request_id)
);
