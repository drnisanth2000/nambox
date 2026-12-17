#!/usr/bin/env bash
# Nightly encrypted Postgres dump to Oracle Object Storage or Cloudflare R2 (ticket F3, #72).
# Retention: 14 nightly + 8 weekly backups. Secrets come from the host environment
# or an untracked env file (never from tracked files or CLI arguments).
set -euo pipefail
umask 077

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd -P)"

CALLER_POSTGRES_USER="${POSTGRES_USER:-}"
CALLER_POSTGRES_DB="${POSTGRES_DB:-}"
if [[ -r "$SCRIPT_DIR/.env" ]]; then
  set -a
  # shellcheck disable=SC1091
  source "$SCRIPT_DIR/.env"
  set +a
fi

if [[ -n "${NAMBOX_ENV_FILE:-}" ]]; then
  if [[ ! -r "${NAMBOX_ENV_FILE}" ]]; then
    echo "error: NAMBOX_ENV_FILE is not readable: ${NAMBOX_ENV_FILE}" >&2
    exit 1
  fi
  set -a
  # shellcheck disable=SC1090
  source "${NAMBOX_ENV_FILE}"
  set +a
fi

COMPOSE_FILE="${NAMBOX_COMPOSE_FILE:-$SCRIPT_DIR/compose.yml}"
SERVER_DIR="${NAMBOX_SERVER_DIR:-$REPO_ROOT/server}"
BACKUP_CLI="${NAMBOX_BACKUP_CLI:-$SERVER_DIR/dist/server/src/backup/cli.js}"

POSTGRES_USER="${CALLER_POSTGRES_USER:-${POSTGRES_USER:-postgres}}"
POSTGRES_DB="${CALLER_POSTGRES_DB:-${POSTGRES_DB:-nambox}}"
export NAMBOX_BACKUP_STORAGE="${NAMBOX_BACKUP_STORAGE:-oci}"

if [[ -z "${NAMBOX_BACKUP_KEYS:-}" ]]; then
  echo "error: NAMBOX_BACKUP_KEYS must be set (version:base64)" >&2
  exit 1
fi
if [[ ! -f "$BACKUP_CLI" ]]; then
  echo "error: built backup CLI not found at $BACKUP_CLI (run 'cd server && npm run build')" >&2
  exit 1
fi

WORK_DIR="$(mktemp -d)"
cleanup() {
  rm -rf "$WORK_DIR"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

DUMP_FILE="$WORK_DIR/nambox.sql"

docker compose -f "$COMPOSE_FILE" exec -T postgres \
  pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" \
  --format=plain --no-owner --no-privileges > "$DUMP_FILE"

CLI_ARGS=(upload-encrypted --input "$DUMP_FILE")
if [[ "${NAMBOX_FORCE_WEEKLY:-0}" == "1" ]]; then
  CLI_ARGS+=(--weekly)
fi

node "$BACKUP_CLI" "${CLI_ARGS[@]}"
