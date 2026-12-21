#!/usr/bin/env sh
# Import a hookrelay migration archive created by scripts/export-data.sh.
#
# Usage:
#   sh scripts/import-data.sh <archive.tar.gz> [--yes]
#
# Uses Docker Compose `postgres` service automatically when running, or falls back
# to `DATABASE_URL` with local `psql`.
set -eu

if [ $# -lt 1 ]; then
  echo "Usage: sh scripts/import-data.sh <archive.tar.gz> [--yes]" >&2
  exit 1
fi

ARCHIVE="$1"
AUTO_YES="${2:-}"
if [ ! -f "$ARCHIVE" ]; then
  echo "Error: Archive not found: $ARCHIVE" >&2
  exit 1
fi

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
REPO_ROOT="$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)"
DATA_DIR="${DATA_DIR:-$REPO_ROOT/data}"
STAGE_DIR="$(mktemp -d "${TMPDIR:-/tmp}/hookrelay-import.XXXXXX")"
trap 'rm -rf "$STAGE_DIR"' EXIT

PG_USER="${POSTGRES_USER:-hookrelay}"
PG_DB="${POSTGRES_DB:-hookrelay}"

if [ "$AUTO_YES" != "--yes" ]; then
  printf "This will overwrite tables in PostgreSQL (%s) and restore spool data from %s. Continue? [y/N]: " "$PG_DB" "$ARCHIVE"
  read -r answer || answer=""
  case "$answer" in
    y|Y|yes|YES) ;;
    *) echo "Aborted."; exit 0 ;;
  esac
fi

echo "Extracting $ARCHIVE ..."
tar -xzf "$ARCHIVE" -C "$STAGE_DIR"

if [ ! -f "$STAGE_DIR/postgres.sql.gz" ]; then
  echo "Error: postgres.sql.gz missing from archive." >&2
  exit 1
fi

# 1. Restore PostgreSQL dump
if command -v docker >/dev/null 2>&1 && [ -f "$REPO_ROOT/docker-compose.yml" ] && (cd "$REPO_ROOT" && docker compose ps --status running postgres 2>/dev/null | grep -q postgres); then
  echo "  -> Restoring PostgreSQL via docker compose (user=$PG_USER, db=$PG_DB)..."
  gunzip -c "$STAGE_DIR/postgres.sql.gz" | (cd "$REPO_ROOT" && docker compose exec -T postgres psql -v ON_ERROR_STOP=1 -U "$PG_USER" -d "$PG_DB")
elif [ -n "${DATABASE_URL:-}" ] && command -v psql >/dev/null 2>&1; then
  echo "  -> Restoring PostgreSQL via DATABASE_URL..."
  gunzip -c "$STAGE_DIR/postgres.sql.gz" | psql -v ON_ERROR_STOP=1 "$DATABASE_URL"
else
  echo "Error: PostgreSQL container is not running and DATABASE_URL/psql is unavailable." >&2
  exit 1
fi

# 2. Restore disk spool files (if included)
if [ -f "$STAGE_DIR/spool.tar.gz" ]; then
  echo "  -> Restoring disk spool into $DATA_DIR/spool ..."
  mkdir -p "$DATA_DIR"
  tar -xzf "$STAGE_DIR/spool.tar.gz" -C "$DATA_DIR"
fi

# 3. Copy YAML config only if one does not already exist
if [ -f "$STAGE_DIR/hookrelay.config.yml" ]; then
  if [ ! -f "$REPO_ROOT/hookrelay.config.yml" ]; then
    cp "$STAGE_DIR/hookrelay.config.yml" "$REPO_ROOT/hookrelay.config.yml"
    echo "  -> Installed hookrelay.config.yml"
  else
    echo "  -> Kept existing hookrelay.config.yml (archive copy left untouched)."
  fi
fi

echo "Import complete!"
echo "Next steps: restart hookrelay and worker pods, then verify GET /readyz."
