#!/usr/bin/env bash
set -euo pipefail

# Idempotent initialization for the physically isolated synthetic Demo Source database.
# Creates database `abi_demo` (REVOKE ALL FROM PUBLIC) with two least-privilege roles:
# - abi_demo_owner: owns abi_demo and rebuilds synthetic demo tables; ZERO access to platform DB
# - abi_demo_ro: read-only SELECT access on abi_demo only; ZERO access to platform DB
#
# Safe to run both from /docker-entrypoint-initdb.d/ and against an existing PG 18 volume.

platform_db="${ABI_APP_DB:-$POSTGRES_DB}"
demo_db="${ABI_DEMO_DB:-abi_demo}"
demo_owner="${ABI_DEMO_OWNER_USER:-abi_demo_owner}"
demo_ro="${ABI_DEMO_RO_USER:-abi_demo_ro}"

if [ -n "${ABI_DEMO_OWNER_PASSWORD_FILE:-}" ]; then
  demo_owner_password="$(cat "$ABI_DEMO_OWNER_PASSWORD_FILE")"
elif [ -n "${ABI_DEMO_OWNER_PASSWORD:-}" ]; then
  demo_owner_password="$ABI_DEMO_OWNER_PASSWORD"
else
  echo "[pg-demo-init] ABI_DEMO_OWNER_PASSWORD_FILE or ABI_DEMO_OWNER_PASSWORD must be set" >&2
  exit 1
fi

if [ -n "${ABI_DEMO_RO_PASSWORD_FILE:-}" ]; then
  demo_ro_password="$(cat "$ABI_DEMO_RO_PASSWORD_FILE")"
elif [ -n "${ABI_DEMO_RO_PASSWORD:-}" ]; then
  demo_ro_password="$ABI_DEMO_RO_PASSWORD"
else
  echo "[pg-demo-init] ABI_DEMO_RO_PASSWORD_FILE or ABI_DEMO_RO_PASSWORD must be set" >&2
  exit 1
fi

if [ "$demo_db" = "$platform_db" ]; then
  echo "[pg-demo-init] ABI_DEMO_DB must differ from platform database ($platform_db)" >&2
  exit 1
fi

PGDEMO_OWNER_PASSWORD="$demo_owner_password" \
PGDEMO_RO_PASSWORD="$demo_ro_password" \
psql -v ON_ERROR_STOP=1 \
  --username "$POSTGRES_USER" \
  --dbname "$POSTGRES_DB" \
  -v platform_db="$platform_db" \
  -v demo_db="$demo_db" \
  -v demo_owner="$demo_owner" \
  -v demo_ro="$demo_ro" <<'SQL'
\getenv demo_owner_password PGDEMO_OWNER_PASSWORD
\getenv demo_ro_password PGDEMO_RO_PASSWORD

SELECT format(
  'CREATE ROLE %I LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD %L',
  :'demo_owner',
  :'demo_owner_password'
)
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'demo_owner') \gexec

SELECT format(
  'ALTER ROLE %I WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD %L',
  :'demo_owner',
  :'demo_owner_password'
) \gexec

SELECT format(
  'CREATE ROLE %I LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD %L',
  :'demo_ro',
  :'demo_ro_password'
)
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'demo_ro') \gexec

SELECT format(
  'ALTER ROLE %I WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD %L',
  :'demo_ro',
  :'demo_ro_password'
) \gexec

SELECT format(
  'CREATE DATABASE %I OWNER %I',
  :'demo_db',
  :'demo_owner'
)
WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = :'demo_db') \gexec

SELECT format('ALTER DATABASE %I OWNER TO %I', :'demo_db', :'demo_owner') \gexec
SELECT format('REVOKE ALL ON DATABASE %I FROM PUBLIC', :'demo_db') \gexec
SELECT format('GRANT ALL PRIVILEGES ON DATABASE %I TO %I', :'demo_db', :'demo_owner') \gexec
SELECT format('GRANT CONNECT ON DATABASE %I TO %I', :'demo_db', :'demo_ro') \gexec

-- Guarantee demo roles have zero access to the platform database.
SELECT format('REVOKE ALL ON DATABASE %I FROM PUBLIC', :'platform_db') \gexec
SELECT format('REVOKE ALL ON DATABASE %I FROM %I, %I', :'platform_db', :'demo_owner', :'demo_ro') \gexec
SQL

psql -v ON_ERROR_STOP=1 \
  --username "$POSTGRES_USER" \
  --dbname "$demo_db" \
  -v demo_owner="$demo_owner" \
  -v demo_ro="$demo_ro" <<'SQL'
SELECT format('ALTER SCHEMA public OWNER TO %I', :'demo_owner') \gexec
SELECT format('REVOKE ALL ON SCHEMA public FROM PUBLIC') \gexec
SELECT format('GRANT USAGE, CREATE ON SCHEMA public TO %I', :'demo_owner') \gexec
SELECT format('GRANT USAGE ON SCHEMA public TO %I', :'demo_ro') \gexec
SELECT format('GRANT SELECT ON ALL TABLES IN SCHEMA public TO %I', :'demo_ro') \gexec
SELECT format('GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO %I', :'demo_ro') \gexec
SELECT format(
  'ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public GRANT SELECT ON TABLES TO %I',
  :'demo_owner',
  :'demo_ro'
) \gexec
SELECT format(
  'ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO %I',
  :'demo_owner',
  :'demo_ro'
) \gexec
SQL
