#!/usr/bin/env sh
set -eu

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
REPO_ROOT="$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)"
EXAMPLE_FILE="$REPO_ROOT/.env.example"
ENV_FILE="$REPO_ROOT/.env"

if [ ! -f "$EXAMPLE_FILE" ]; then
  echo "Error: $EXAMPLE_FILE not found." >&2
  exit 1
fi

if [ -e "$ENV_FILE" ]; then
  echo ".env already exists at $ENV_FILE; leaving it unchanged."
  exit 0
fi

generate_secret() {
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex 32
  elif [ -r /dev/urandom ]; then
    od -An -N32 -tx1 /dev/urandom | tr -d ' \n'
    echo
  else
    echo "Error: neither openssl nor /dev/urandom is available to generate secrets." >&2
    exit 1
  fi
}

TMP_FILE="$(mktemp "$REPO_ROOT/.env.tmp.XXXXXX")"
trap 'rm -f "$TMP_FILE"' EXIT

while IFS= read -r line || [ -n "$line" ]; do
  case "$line" in
    \#*|"")
      printf '%s\n' "$line" >> "$TMP_FILE"
      ;;
    *=GENERATE_SECRET)
      key="${line%%=*}"
      secret="$(generate_secret)"
      printf '%s=%s\n' "$key" "$secret" >> "$TMP_FILE"
      ;;
    *)
      printf '%s\n' "$line" >> "$TMP_FILE"
      ;;
  esac
done < "$EXAMPLE_FILE"

chmod 600 "$TMP_FILE"
mv "$TMP_FILE" "$ENV_FILE"
trap - EXIT

mkdir -p "$REPO_ROOT/data/postgres" "$REPO_ROOT/data/redis" \
  "$REPO_ROOT/data/spool/pending" "$REPO_ROOT/data/spool/rejected" \
  "$REPO_ROOT/data/spool/recycle-bin" "$REPO_ROOT/data/spool/.tmp"

echo "Created $ENV_FILE from $EXAMPLE_FILE with generated secrets."
echo "Created local data directories under $REPO_ROOT/data/{postgres,redis,spool}."

EXAMPLE_CONFIG="$REPO_ROOT/hookrelay.config.example.yml"
TARGET_CONFIG="$REPO_ROOT/hookrelay.config.yml"

if [ -f "$EXAMPLE_CONFIG" ] && [ -t 0 ]; then
  printf "Import sample sources and endpoints into hookrelay.config.yml? [y/N]: "
  read -r answer || answer=""
  case "$answer" in
    y|Y|yes|YES)
      if [ -f "$TARGET_CONFIG" ]; then
        printf "hookrelay.config.yml already exists. Overwrite it with sample sources and endpoints? [y/N]: "
        read -r overwrite || overwrite=""
        case "$overwrite" in
          y|Y|yes|YES)
            cp "$EXAMPLE_CONFIG" "$TARGET_CONFIG"
            echo "Copied sample sources and endpoints to $TARGET_CONFIG."
            echo "Tip: run 'node examples/receiver.mjs' to test the two sample destinations on port 3001."
            ;;
          *)
            echo "Kept existing $TARGET_CONFIG unchanged."
            ;;
        esac
      else
        cp "$EXAMPLE_CONFIG" "$TARGET_CONFIG"
        echo "Copied sample sources and endpoints to $TARGET_CONFIG."
        echo "Tip: run 'node examples/receiver.mjs' to test the two sample destinations on port 3001."
      fi
      ;;
    *)
      if [ ! -e "$TARGET_CONFIG" ]; then
        echo "Skipped sample import. Create $TARGET_CONFIG as a file before running 'docker compose up'."
      fi
      ;;
  esac
fi

echo "Reminder: set SERVER_BIND_IP in $ENV_FILE to your host IP (not 127.0.0.1 or 0.0.0.0)."
