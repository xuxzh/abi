#!/bin/sh
set -eu

# Idempotent secret bootstrap for ABI Compose deployments.
# Runs as root in a one-shot init container and exits 0.
# Existing non-empty secret files are never overwritten.

DB_DIR="/secrets/db"
APP_DIR="/secrets/app"

mkdir -p "$DB_DIR" "$APP_DIR"

# DB password is read by postgres (uid 999) and migrate/api (node gid 1000).
chown 999:1000 "$DB_DIR"
chmod 0750 "$DB_DIR"

# App secrets are read only by api (node uid 1000).
chown 1000:1000 "$APP_DIR"
chmod 0700 "$APP_DIR"

ensure_secret() {
  target="$1"
  mode="$2"
  owner="$3"
  kind="$4"

  if [ -s "$target" ]; then
    chown "$owner" "$target"
    chmod "$mode" "$target"
    echo "[init] kept existing secret: $(basename "$target")"
    return 0
  fi

  tmp="${target}.tmp.$$"
  case "$kind" in
    hex32)
      od -An -tx1 -N32 /dev/urandom | tr -d ' \n' > "$tmp"
      ;;
    b64_32)
      head -c 32 /dev/urandom | base64 | tr -d '\n' > "$tmp"
      ;;
    *)
      echo "[init] unknown secret kind: $kind" >&2
      rm -f "$tmp"
      exit 1
      ;;
  esac
  printf '\n' >> "$tmp"
  chown "$owner" "$tmp"
  chmod "$mode" "$tmp"
  mv "$tmp" "$target"
  echo "[init] generated secret: $(basename "$target")"
}

ensure_secret "$DB_DIR/postgres_superuser_password" 0600 "999:999" hex32
ensure_secret "$DB_DIR/postgres_password" 0640 "999:1000" hex32
ensure_secret "$DB_DIR/demo_owner_password" 0640 "999:1000" hex32
ensure_secret "$DB_DIR/demo_ro_password" 0640 "999:1000" hex32
ensure_secret "$APP_DIR/jwt_secret" 0600 "1000:1000" hex32
ensure_secret "$APP_DIR/data_source_secret_key" 0600 "1000:1000" b64_32
ensure_secret "$APP_DIR/model_secret_key" 0600 "1000:1000" b64_32
ensure_secret "$APP_DIR/bootstrap_admin_token" 0600 "1000:1000" hex32

echo "[init] secrets ready"
