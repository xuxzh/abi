-- M3-2: Model Providers, Encrypted Provider Credentials, and Models
-- Reserved migration version 0005 per ticket #21 (ADR 0004 Q3, Q4, Q10-Q12, Q16, Q17, Q46, Q50).
-- Designed for PostgreSQL 18 least-privilege application role (no superuser extensions required).

CREATE TABLE IF NOT EXISTS abi_model_provider (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name VARCHAR(128) NOT NULL,
  protocol VARCHAR(32) NOT NULL CHECK (protocol IN ('openai_chat_completions', 'anthropic_messages')),
  base_url VARCHAR(512) NOT NULL,
  auth_mode VARCHAR(16) NOT NULL DEFAULT 'api_key' CHECK (auth_mode IN ('api_key', 'none')),
  allow_private_http BOOLEAN NOT NULL DEFAULT false,
  extra_header_names JSONB NOT NULL DEFAULT '[]'::jsonb,
  status VARCHAR(16) NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled', 'archived')),
  config_version INTEGER NOT NULL DEFAULT 1 CHECK (config_version >= 1),
  created_by UUID NULL REFERENCES abi_user(id) ON DELETE SET NULL,
  updated_by UUID NULL REFERENCES abi_user(id) ON DELETE SET NULL,
  archived_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_abi_model_provider_status
  ON abi_model_provider (status);

CREATE INDEX IF NOT EXISTS idx_abi_model_provider_protocol
  ON abi_model_provider (protocol);

CREATE TABLE IF NOT EXISTS abi_model_provider_secret (
  provider_id UUID NOT NULL REFERENCES abi_model_provider(id) ON DELETE CASCADE,
  secret_kind VARCHAR(32) NOT NULL CHECK (secret_kind IN ('api_key', 'extra_headers')),
  key_version VARCHAR(16) NOT NULL DEFAULT 'v1',
  algorithm VARCHAR(32) NOT NULL DEFAULT 'aes-256-gcm' CHECK (algorithm = 'aes-256-gcm'),
  iv VARCHAR(64) NOT NULL,
  auth_tag VARCHAR(64) NOT NULL,
  ciphertext TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (provider_id, secret_kind)
);

CREATE TABLE IF NOT EXISTS abi_model (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  provider_id UUID NOT NULL REFERENCES abi_model_provider(id) ON DELETE CASCADE,
  upstream_model_id VARCHAR(128) NOT NULL,
  display_name VARCHAR(128) NOT NULL,
  context_window_tokens INTEGER NOT NULL CHECK (context_window_tokens >= 1),
  max_output_tokens INTEGER NOT NULL CHECK (max_output_tokens >= 1 AND max_output_tokens <= context_window_tokens),
  currency VARCHAR(3) NOT NULL CHECK (currency IN ('CNY', 'USD')),
  input_price_per_million NUMERIC(18, 6) NULL CHECK (input_price_per_million IS NULL OR input_price_per_million >= 0),
  output_price_per_million NUMERIC(18, 6) NULL CHECK (output_price_per_million IS NULL OR output_price_per_million >= 0),
  cache_read_price_per_million NUMERIC(18, 6) NULL CHECK (cache_read_price_per_million IS NULL OR cache_read_price_per_million >= 0),
  cache_write_price_per_million NUMERIC(18, 6) NULL CHECK (cache_write_price_per_million IS NULL OR cache_write_price_per_million >= 0),
  text_ready BOOLEAN NOT NULL DEFAULT false,
  streaming_ready BOOLEAN NOT NULL DEFAULT false,
  tool_calling_status VARCHAR(16) NOT NULL DEFAULT 'unknown' CHECK (tool_calling_status IN ('unknown', 'passed', 'failed')),
  usage_status VARCHAR(16) NOT NULL DEFAULT 'unknown' CHECK (usage_status IN ('unknown', 'passed', 'failed')),
  cancel_status VARCHAR(16) NOT NULL DEFAULT 'unknown' CHECK (cancel_status IN ('unknown', 'passed', 'failed')),
  probed_at TIMESTAMPTZ NULL,
  probed_config_version INTEGER NULL CHECK (probed_config_version IS NULL OR probed_config_version >= 1),
  status VARCHAR(16) NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled', 'archived')),
  config_version INTEGER NOT NULL DEFAULT 1 CHECK (config_version >= 1),
  created_by UUID NULL REFERENCES abi_user(id) ON DELETE SET NULL,
  updated_by UUID NULL REFERENCES abi_user(id) ON DELETE SET NULL,
  archived_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_abi_model_provider_id
  ON abi_model (provider_id);

CREATE INDEX IF NOT EXISTS idx_abi_model_status
  ON abi_model (status);
