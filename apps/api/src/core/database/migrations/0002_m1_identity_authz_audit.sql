-- M1 Baseline: Identity, Sessions, Invitations, Roles, Resource Grants, System Settings, and Two-Table Audit
-- Designed for PostgreSQL 18 least-privilege application role (no superuser extensions required).

CREATE TABLE IF NOT EXISTS abi_user (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  username VARCHAR(64) NOT NULL,
  display_name VARCHAR(128) NOT NULL,
  email VARCHAR(255) NULL,
  password_hash TEXT NOT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  locale VARCHAR(16) NULL CHECK (locale IS NULL OR locale IN ('zh-CN', 'en')),
  created_by UUID NULL REFERENCES abi_user(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_abi_user_username_lower
  ON abi_user (LOWER(username));

CREATE INDEX IF NOT EXISTS idx_abi_user_status
  ON abi_user (status);

ALTER TABLE abi_instance_meta
  ADD COLUMN IF NOT EXISTS bootstrapped_at TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS bootstrapped_by_user_id UUID NULL,
  ADD COLUMN IF NOT EXISTS bootstrap_token_hash CHAR(64) NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'fk_abi_instance_meta_bootstrapped_by_user'
  ) THEN
    ALTER TABLE abi_instance_meta
      ADD CONSTRAINT fk_abi_instance_meta_bootstrapped_by_user
      FOREIGN KEY (bootstrapped_by_user_id)
      REFERENCES abi_user(id)
      ON DELETE SET NULL;
  END IF;
END
$$;

UPDATE abi_instance_meta
SET schema_baseline = 'm1'
WHERE id = 1 AND schema_baseline = 'm0';

CREATE TABLE IF NOT EXISTS abi_user_session (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES abi_user(id) ON DELETE CASCADE,
  token_family_id UUID NOT NULL,
  refresh_token_hash CHAR(64) NOT NULL,
  previous_refresh_token_hash CHAR(64) NULL,
  ip_address VARCHAR(64) NULL,
  user_agent TEXT NULL,
  last_used_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ NULL,
  revoke_reason VARCHAR(64) NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_abi_user_session_refresh_hash
  ON abi_user_session (refresh_token_hash);

CREATE INDEX IF NOT EXISTS idx_abi_user_session_prev_refresh_hash
  ON abi_user_session (previous_refresh_token_hash)
  WHERE previous_refresh_token_hash IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_abi_user_session_user_id
  ON abi_user_session (user_id);

CREATE INDEX IF NOT EXISTS idx_abi_user_session_family_id
  ON abi_user_session (token_family_id);

CREATE TABLE IF NOT EXISTS abi_user_invitation (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash CHAR(64) NOT NULL,
  role_ids UUID[] NOT NULL,
  suggested_username VARCHAR(64) NULL,
  email VARCHAR(255) NULL,
  note TEXT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ NULL,
  used_by_user_id UUID NULL REFERENCES abi_user(id) ON DELETE SET NULL,
  revoked_at TIMESTAMPTZ NULL,
  revoked_by UUID NULL REFERENCES abi_user(id) ON DELETE SET NULL,
  created_by UUID NULL REFERENCES abi_user(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_abi_user_invitation_token_hash
  ON abi_user_invitation (token_hash);

CREATE INDEX IF NOT EXISTS idx_abi_user_invitation_expires_at
  ON abi_user_invitation (expires_at);

CREATE INDEX IF NOT EXISTS idx_abi_user_invitation_created_at
  ON abi_user_invitation (created_at DESC);

CREATE TABLE IF NOT EXISTS abi_role (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code VARCHAR(64) NOT NULL,
  name VARCHAR(128) NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  is_builtin BOOLEAN NOT NULL DEFAULT false,
  created_by UUID NULL REFERENCES abi_user(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_abi_role_code
  ON abi_role (code);

CREATE TABLE IF NOT EXISTS abi_role_permission (
  role_id UUID NOT NULL REFERENCES abi_role(id) ON DELETE CASCADE,
  permission_code VARCHAR(64) NOT NULL,
  PRIMARY KEY (role_id, permission_code)
);

CREATE TABLE IF NOT EXISTS abi_role_member (
  role_id UUID NOT NULL REFERENCES abi_role(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES abi_user(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (role_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_abi_role_member_user_id
  ON abi_role_member (user_id);

CREATE TABLE IF NOT EXISTS abi_resource_grant (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  subject_type VARCHAR(16) NOT NULL CHECK (subject_type IN ('role', 'user')),
  subject_id UUID NOT NULL,
  resource_kind VARCHAR(32) NOT NULL CHECK (resource_kind IN ('data_source', 'page')),
  resource_id VARCHAR(128) NULL,
  action VARCHAR(32) NOT NULL,
  created_by UUID NULL REFERENCES abi_user(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  revoked_at TIMESTAMPTZ NULL,
  revoked_by UUID NULL REFERENCES abi_user(id) ON DELETE SET NULL,
  revoke_reason TEXT NULL,
  CONSTRAINT chk_abi_resource_grant_kind_action CHECK (
    (resource_kind = 'data_source' AND action IN ('use', 'manage'))
    OR (resource_kind = 'page' AND action IN ('view', 'edit', 'publish', 'delete'))
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_abi_resource_grant_active
  ON abi_resource_grant (subject_type, subject_id, resource_kind, resource_id, action)
  NULLS NOT DISTINCT
  WHERE revoked_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_abi_resource_grant_subject
  ON abi_resource_grant (subject_type, subject_id)
  WHERE revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS abi_system_setting (
  key VARCHAR(64) PRIMARY KEY,
  value JSONB NOT NULL,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  updated_by UUID NULL REFERENCES abi_user(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS abi_operation_audit_log (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  trace_id VARCHAR(128) NULL,
  actor_user_id UUID NULL,
  actor_username VARCHAR(64) NULL,
  action VARCHAR(128) NOT NULL,
  resource_kind VARCHAR(64) NULL,
  resource_id VARCHAR(128) NULL,
  outcome VARCHAR(16) NOT NULL CHECK (outcome IN ('allowed', 'denied', 'failed')),
  http_method VARCHAR(16) NULL,
  http_path VARCHAR(255) NULL,
  ip_address VARCHAR(64) NULL,
  user_agent TEXT NULL,
  detail JSONB NULL
);

CREATE INDEX IF NOT EXISTS idx_abi_op_audit_occurred_at
  ON abi_operation_audit_log (occurred_at DESC);

CREATE INDEX IF NOT EXISTS idx_abi_op_audit_actor_user_id
  ON abi_operation_audit_log (actor_user_id, occurred_at DESC);

CREATE INDEX IF NOT EXISTS idx_abi_op_audit_action
  ON abi_operation_audit_log (action, occurred_at DESC);

CREATE INDEX IF NOT EXISTS idx_abi_op_audit_trace_id
  ON abi_operation_audit_log (trace_id)
  WHERE trace_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS abi_access_log (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  trace_id VARCHAR(128) NULL,
  event_type VARCHAR(64) NOT NULL,
  user_id UUID NULL,
  username_attempted VARCHAR(128) NULL,
  session_id UUID NULL,
  outcome VARCHAR(16) NOT NULL CHECK (outcome IN ('allowed', 'denied')),
  reason_code VARCHAR(64) NULL,
  ip_address VARCHAR(64) NULL,
  user_agent TEXT NULL
);

CREATE INDEX IF NOT EXISTS idx_abi_access_log_occurred_at
  ON abi_access_log (occurred_at DESC);

CREATE INDEX IF NOT EXISTS idx_abi_access_log_user_id
  ON abi_access_log (user_id, occurred_at DESC);

CREATE INDEX IF NOT EXISTS idx_abi_access_log_event_type
  ON abi_access_log (event_type, occurred_at DESC);

CREATE INDEX IF NOT EXISTS idx_abi_access_log_trace_id
  ON abi_access_log (trace_id)
  WHERE trace_id IS NOT NULL;

-- Seed 3 immutable builtin roles
INSERT INTO abi_role (id, code, name, description, is_builtin)
VALUES
  ('a1b00000-0000-4000-8000-000000000001', 'admin', 'Admin', 'Built-in platform administrator role', true),
  ('a1b00000-0000-4000-8000-000000000002', 'creator', 'Creator', 'Built-in content creator role', true),
  ('a1b00000-0000-4000-8000-000000000003', 'viewer', 'Viewer', 'Built-in read-only viewer role', true)
ON CONFLICT (code) DO NOTHING;

-- Seed builtin role permissions (resolved by role code for idempotency)
INSERT INTO abi_role_permission (role_id, permission_code)
SELECT r.id, p.code
FROM abi_role r
CROSS JOIN (
  VALUES
    ('user.manage'),
    ('role.manage'),
    ('system.settings.read'),
    ('system.settings.write'),
    ('audit.read'),
    ('chat.use'),
    ('page.view'),
    ('page.create'),
    ('page.publish'),
    ('data_source.use'),
    ('data_source.manage'),
    ('sql_workbench.use'),
    ('model.manage')
) AS p(code)
WHERE r.code = 'admin'
ON CONFLICT (role_id, permission_code) DO NOTHING;

INSERT INTO abi_role_permission (role_id, permission_code)
SELECT r.id, p.code
FROM abi_role r
CROSS JOIN (
  VALUES
    ('chat.use'),
    ('page.view'),
    ('page.create'),
    ('page.publish')
) AS p(code)
WHERE r.code = 'creator'
ON CONFLICT (role_id, permission_code) DO NOTHING;

INSERT INTO abi_role_permission (role_id, permission_code)
SELECT r.id, 'page.view'
FROM abi_role r
WHERE r.code = 'viewer'
ON CONFLICT (role_id, permission_code) DO NOTHING;

-- Seed 5 M1 system settings
INSERT INTO abi_system_setting (key, value, version)
VALUES
  ('instance.name', '"ABI"'::jsonb, 1),
  ('instance.defaultLocale', '"zh-CN"'::jsonb, 1),
  ('security.passwordPolicy', '{"minLength":8,"requireCharClasses":0,"forbiddenUsername":true}'::jsonb, 1),
  ('security.sessionTtlHours', '168'::jsonb, 1),
  ('audit.retentionDays', '90'::jsonb, 1)
ON CONFLICT (key) DO NOTHING;
