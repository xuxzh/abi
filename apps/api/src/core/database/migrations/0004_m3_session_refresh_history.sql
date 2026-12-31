-- M3 Q42: Keep stable session id (sid) across normal refreshes while retaining rotated refresh token hashes for replay detection.
-- Designed for PostgreSQL 18 least-privilege application role (no superuser extensions required).

CREATE TABLE IF NOT EXISTS abi_user_session_refresh_history (
  refresh_token_hash CHAR(64) PRIMARY KEY,
  session_id UUID NOT NULL REFERENCES abi_user_session(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES abi_user(id) ON DELETE CASCADE,
  token_family_id UUID NOT NULL,
  rotated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_abi_user_session_refresh_history_family_id
  ON abi_user_session_refresh_history (token_family_id);

CREATE INDEX IF NOT EXISTS idx_abi_user_session_refresh_history_session_id
  ON abi_user_session_refresh_history (session_id);

-- Backfill rotated M1 session refresh token hashes so replay detection survives upgrade.
INSERT INTO abi_user_session_refresh_history (
  refresh_token_hash,
  session_id,
  user_id,
  token_family_id,
  rotated_at
)
SELECT
  refresh_token_hash,
  id,
  user_id,
  token_family_id,
  COALESCE(revoked_at, last_used_at, created_at)
FROM abi_user_session
WHERE revoked_at IS NOT NULL
  AND revoke_reason = 'rotated'
ON CONFLICT (refresh_token_hash) DO NOTHING;
