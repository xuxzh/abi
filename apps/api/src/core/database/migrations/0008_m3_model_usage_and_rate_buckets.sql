-- M3-5: Model invocation usage records and persistent rate limit buckets
-- Reserved migration version 0008 per ticket #24 (leaving 0007 reserved for M3-4).
-- ADR 0004 Q30, Q44, Q46, Q48.

CREATE TABLE IF NOT EXISTS abi_model_usage (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  purpose VARCHAR(32) NOT NULL CHECK (purpose IN ('capability_probe', 'chat')),
  model_id UUID NULL REFERENCES abi_model(id) ON DELETE SET NULL,
  provider_id UUID NULL REFERENCES abi_model_provider(id) ON DELETE SET NULL,
  actor_user_id UUID NULL REFERENCES abi_user(id) ON DELETE SET NULL,
  provider_config_version INTEGER NOT NULL CHECK (provider_config_version >= 1),
  model_config_version INTEGER NOT NULL CHECK (model_config_version >= 1),
  model_display_name VARCHAR(128) NOT NULL,
  upstream_model_id VARCHAR(128) NOT NULL,
  protocol VARCHAR(32) NOT NULL CHECK (protocol IN ('openai_chat_completions', 'anthropic_messages')),
  probe_id UUID NULL,
  task_id UUID NULL,
  attempt_number INTEGER NOT NULL DEFAULT 1 CHECK (attempt_number >= 1),
  status VARCHAR(16) NOT NULL CHECK (status IN ('pending', 'succeeded', 'failed', 'cancelled', 'interrupted', 'unknown')),
  usage_available BOOLEAN NOT NULL DEFAULT false,
  input_tokens INTEGER NULL CHECK (input_tokens IS NULL OR input_tokens >= 0),
  output_tokens INTEGER NULL CHECK (output_tokens IS NULL OR output_tokens >= 0),
  cache_read_tokens INTEGER NULL CHECK (cache_read_tokens IS NULL OR cache_read_tokens >= 0),
  cache_write_tokens INTEGER NULL CHECK (cache_write_tokens IS NULL OR cache_write_tokens >= 0),
  currency VARCHAR(3) NOT NULL CHECK (currency IN ('CNY', 'USD')),
  input_price_per_million NUMERIC(18, 6) NULL CHECK (input_price_per_million IS NULL OR input_price_per_million >= 0),
  output_price_per_million NUMERIC(18, 6) NULL CHECK (output_price_per_million IS NULL OR output_price_per_million >= 0),
  cache_read_price_per_million NUMERIC(18, 6) NULL CHECK (cache_read_price_per_million IS NULL OR cache_read_price_per_million >= 0),
  cache_write_price_per_million NUMERIC(18, 6) NULL CHECK (cache_write_price_per_million IS NULL OR cache_write_price_per_million >= 0),
  estimated_cost NUMERIC(18, 8) NULL CHECK (estimated_cost IS NULL OR estimated_cost >= 0),
  started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at TIMESTAMPTZ NULL,
  duration_ms INTEGER NULL CHECK (duration_ms IS NULL OR duration_ms >= 0),
  error_code VARCHAR(64) NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_abi_model_usage_purpose_created
  ON abi_model_usage (purpose, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_abi_model_usage_model_created
  ON abi_model_usage (model_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_abi_model_usage_probe_id
  ON abi_model_usage (probe_id)
  WHERE probe_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS abi_agent_rate_bucket (
  scope VARCHAR(64) NOT NULL,
  subject_key VARCHAR(128) NOT NULL,
  window_start TIMESTAMPTZ NOT NULL,
  count INTEGER NOT NULL DEFAULT 0 CHECK (count >= 0),
  expires_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (scope, subject_key, window_start)
);

CREATE INDEX IF NOT EXISTS idx_abi_agent_rate_bucket_expires_at
  ON abi_agent_rate_bucket (expires_at);
