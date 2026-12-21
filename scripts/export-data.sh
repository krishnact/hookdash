#!/usr/bin/env sh
# Export all hookrelay data (PostgreSQL 19 dump, durable disk spool, and YAML config)
# into a single portable archive for server-to-server migration.
#
# Usage:
#   sh scripts/export-data.sh [output-file.tar.gz]
#
# Uses Docker Compose `postgres` service automatically when running, or falls back
# to `DATABASE_URL` with local `pg_dump`.
set -eu

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
REPO_ROOT="$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)"
DATA_DIR="${DATA_DIR:-$REPO_ROOT/data}"
TIMESTAMP="$(date -u +%Y%m%d-%H%M%S)"
OUT_FILE="${1:-$REPO_ROOT/hookrelay-migration-$TIMESTAMP.tar.gz}"
STAGE_DIR="$(mktemp -d "${TMPDIR:-/tmp}/hookrelay-export.XXXXXX")"
trap 'rm -rf "$STAGE_DIR"' EXIT

PG_USER="${POSTGRES_USER:-hookrelay}"
PG_DB="${POSTGRES_DB:-hookrelay}"

echo "Exporting hookrelay data to $OUT_FILE ..."

# 1. PostgreSQL dump
if command -v docker >/dev/null 2>&1 && [ -f "$REPO_ROOT/docker-compose.yml" ] && (cd "$REPO_ROOT" && docker compose ps --status running postgres 2>/dev/null | grep -q postgres); then
  echo "  -> Dumping PostgreSQL via docker compose (user=$PG_USER, db=$PG_DB)..."
  (cd "$REPO_ROOT" && docker compose exec -T postgres pg_dump -U "$PG_USER" -d "$PG_DB" --clean --if-exists --no-owner --no-privileges) | gzip > "$STAGE_DIR/postgres.sql.gz"
elif [ -n "${DATABASE_URL:-}" ] && command -v pg_dump >/dev/null 2>&1; then
  echo "  -> Dumping PostgreSQL via DATABASE_URL..."
  pg_dump "$DATABASE_URL" --clean --if-exists --no-owner --no-privileges | gzip > "$STAGE_DIR/postgres.sql.gz"
else
  echo "Error: PostgreSQL container is not running and DATABASE_URL/pg_dump is unavailable." >&2
  exit 1
fi

# 2. Durable disk spool (pending/rejected WAL files)
if [ -d "$DATA_DIR/spool" ]; then
  echo "  -> Archiving disk spool from $DATA_DIR/spool ..."
  tar -czf "$STAGE_DIR/spool.tar.gz" -C "$DATA_DIR" spool
fi

# 3. Optional YAML config (never exports .env automatically for secret hygiene)
if [ -f "$REPO_ROOT/hookrelay.config.yml" ]; then
  echo "  -> Including hookrelay.config.yml ..."
  cp "$REPO_ROOT/hookrelay.config.yml" "$STAGE_DIR/hookrelay.config.yml"
fi

# 4. Manifest
cat > "$STAGE_DIR/manifest.json" <<EOF
{
  "format": "hookrelay-migration",
  "version": 1,
  "exported_at": "$(date -u +%Y-%m-%dT%H:%M:%SZ)",
  "postgres_db": "$PG_DB",
  "includes_spool": $( [ -f "$STAGE_DIR/spool.tar.gz" ] && echo "true" || echo "false" ),
  "includes_config": $( [ -f "$STAGE_DIR/hookrelay.config.yml" ] && echo "true" || echo "false" )
}
EOF

tar -czf "$OUT_FILE" -C "$STAGE_DIR" .
echo "Done! Migration archive created: $OUT_FILE"
echo "Note: Copy your .env separately over a secure channel (it is excluded for safety)."
