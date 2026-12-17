#!/usr/bin/env bash
# Weekly encrypted backup restore verification (ticket F3, #72).
# Downloads the latest encrypted dump from Oracle Object Storage or Cloudflare R2,
# decrypts it in a private temp directory,
# restores into an ephemeral scratch database, verifies exact row counts match
# the source database across all public and telemetry tables, and drops scratch.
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

SCRATCH_DB="nambox_restore_check_$$_$(date -u +%Y%m%d%H%M%S)"
if [[ ! "$SCRATCH_DB" =~ ^[a-z0-9_]+$ ]]; then
  echo "error: unexpected scratch database name" >&2
  exit 1
fi

WORK_DIR="$(mktemp -d)"
cleanup() {
  docker compose -f "$COMPOSE_FILE" exec -T postgres \
    psql -U "$POSTGRES_USER" -d postgres -v ON_ERROR_STOP=1 \
    -c "DROP DATABASE IF EXISTS ${SCRATCH_DB} WITH (FORCE);" >/dev/null 2>&1 || true
  rm -rf "$WORK_DIR"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

RESTORE_FILE="$WORK_DIR/restore.sql"

CLI_ARGS=(download-latest --output "$RESTORE_FILE")
if [[ -n "${NAMBOX_BACKUP_TIER:-}" ]]; then
  CLI_ARGS+=(--tier "$NAMBOX_BACKUP_TIER")
fi

node "$BACKUP_CLI" "${CLI_ARGS[@]}"

docker compose -f "$COMPOSE_FILE" exec -T postgres \
  psql -U "$POSTGRES_USER" -d postgres -v ON_ERROR_STOP=1 \
  -c "CREATE DATABASE ${SCRATCH_DB};" >/dev/null

docker compose -f "$COMPOSE_FILE" exec -T postgres \
  psql -U "$POSTGRES_USER" -d "$SCRATCH_DB" -v ON_ERROR_STOP=1 --quiet < "$RESTORE_FILE"

COUNT_SQL="SELECT table_schema || '.' || table_name AS tbl, (xpath('/row/cnt/text()', query_to_xml(format('SELECT count(*) AS cnt FROM %I.%I', table_schema, table_name), false, true, '')))[1]::text::bigint AS row_count FROM information_schema.tables WHERE table_schema IN ('public', 'telemetry') AND table_type = 'BASE TABLE' ORDER BY 1;"

docker compose -f "$COMPOSE_FILE" exec -T postgres \
  psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -At -F '|' -v ON_ERROR_STOP=1 -c "$COUNT_SQL" \
  > "$WORK_DIR/source_counts.txt"

docker compose -f "$COMPOSE_FILE" exec -T postgres \
  psql -U "$POSTGRES_USER" -d "$SCRATCH_DB" -At -F '|' -v ON_ERROR_STOP=1 -c "$COUNT_SQL" \
  > "$WORK_DIR/scratch_counts.txt"

TABLE_COUNT="$(wc -l < "$WORK_DIR/scratch_counts.txt" | tr -d ' ')"
if [[ "$TABLE_COUNT" -eq 0 ]]; then
  echo "error: scratch restore contains 0 tables (failing closed)" >&2
  exit 1
fi

if [[ "${NAMBOX_RESTORE_EXACT:-1}" == "1" ]]; then
  if ! diff -u "$WORK_DIR/source_counts.txt" "$WORK_DIR/scratch_counts.txt"; then
    echo "error: scratch restore row counts differ from source database" >&2
    exit 1
  fi
else
  # Live-write tolerance mode: verify exact table set equality, no restored table exceeds live
  # source, and no populated source table was restored empty (catches truncated dumps).
  cut -d '|' -f 1 "$WORK_DIR/source_counts.txt" > "$WORK_DIR/source_tables.txt"
  cut -d '|' -f 1 "$WORK_DIR/scratch_counts.txt" > "$WORK_DIR/scratch_tables.txt"
  if ! diff -u "$WORK_DIR/source_tables.txt" "$WORK_DIR/scratch_tables.txt"; then
    echo "error: scratch restore table list differs from source database" >&2
    exit 1
  fi
  if ! awk -F '|' '
    NR == FNR { src[$1] = $2 + 0; next }
    {
      tbl = $1; dst = $2 + 0; s = src[tbl];
      if (dst > s) { print "error: restored table " tbl " (" dst ") exceeds live source (" s ")" > "/dev/stderr"; bad = 1 }
      if (s > 0 && dst == 0) { print "error: restored table " tbl " is empty while source has " s " rows" > "/dev/stderr"; bad = 1 }
    }
    END { exit bad }
  ' "$WORK_DIR/source_counts.txt" "$WORK_DIR/scratch_counts.txt"; then
    exit 1
  fi
fi

# Drop scratch DB explicitly so a failed drop fails the job instead of leaving plaintext data behind.
docker compose -f "$COMPOSE_FILE" exec -T postgres \
  psql -U "$POSTGRES_USER" -d postgres -v ON_ERROR_STOP=1 \
  -c "DROP DATABASE IF EXISTS ${SCRATCH_DB} WITH (FORCE);" >/dev/null

echo "ok: scratch restore verified ($TABLE_COUNT tables verified)"
