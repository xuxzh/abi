#!/usr/bin/env bash
set -euo pipefail

# PostgreSQL 18 forbids removing SUPERUSER from the bootstrap role.
# Keep POSTGRES_USER as the bootstrap superuser and create a separate
# least-privilege application role that owns the ABI platform database.

app_user="${ABI_APP_USER:?ABI_APP_USER must be set}"
app_db="${ABI_APP_DB:-$POSTGRES_DB}"

if [ -n "${ABI_APP_PASSWORD_FILE:-}" ]; then
  app_password="$(cat "$ABI_APP_PASSWORD_FILE")"
elif [ -n "${ABI_APP_PASSWORD:-}" ]; then
  app_password="$ABI_APP_PASSWORD"
else
  echo "[pg-init] ABI_APP_PASSWORD_FILE or ABI_APP_PASSWORD must be set" >&2
  exit 1
fi

PGAPP_PASSWORD="$app_password" psql -v ON_ERROR_STOP=1 \
  --username "$POSTGRES_USER" \
  --dbname "$POSTGRES_DB" \
  -v app_user="$app_user" \
  -v app_db="$app_db" <<'SQL'
\getenv app_password PGAPP_PASSWORD
SELECT format(
  'CREATE ROLE %I LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD %L',
  :'app_user',
  :'app_password'
)
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'app_user') \gexec

SELECT format('ALTER DATABASE %I OWNER TO %I', :'app_db', :'app_user') \gexec
SELECT format('REVOKE ALL ON DATABASE %I FROM PUBLIC', :'app_db') \gexec
SELECT format('GRANT ALL PRIVILEGES ON DATABASE %I TO %I', :'app_db', :'app_user') \gexec
SQL

psql -v ON_ERROR_STOP=1 \
  --username "$POSTGRES_USER" \
  --dbname "$app_db" \
  -v app_user="$app_user" <<'SQL'
SELECT format('ALTER SCHEMA public OWNER TO %I', :'app_user') \gexec
SQL
