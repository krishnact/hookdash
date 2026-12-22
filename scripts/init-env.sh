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

case "$(uname -s)" in
  MINGW*|MSYS*|CYGWIN*)
    # Git Bash reports a Windows SID mapping, which Docker's Linux engine cannot use.
    if command -v wsl.exe >/dev/null 2>&1; then
      PUID="$(wsl.exe -e id -u | tr -d '\r')"
      PGID="$(wsl.exe -e id -g | tr -d '\r')"
    fi
    case "${PUID:-}:${PGID:-}" in
      [1-9]*:[0-9]*)
        echo "Using WSL user ${PUID}:${PGID} for Docker."
        ;;
      *)
        PUID=1000
        PGID=1000
        echo "Could not read a non-root WSL uid. Using 1000:1000 so every Compose service shares one user." >&2
        ;;
    esac
    ;;
  *)
    if [ "$(id -u)" -eq 0 ] && [ -n "${SUDO_UID:-}" ]; then
      PUID="$SUDO_UID"
      PGID="${SUDO_GID:-$(id -g "$SUDO_UID")}"
      echo "Running under sudo; using the invoking user ${PUID}:${PGID}."
    else
      PUID="$(id -u)"
      PGID="$(id -g)"
    fi
    ;;
esac

if [ "$PUID" -eq 0 ]; then
  echo "Warning: current user is root. Compose services will also run as root." >&2
  echo "Re-run as the account that should own ./data, or set PUID and PGID in .env." >&2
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

created_env=0
if [ ! -e "$ENV_FILE" ]; then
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
  created_env=1
fi

set_env_assignment() {
  key="$1"
  value="$2"
  file="$3"
  tmp="$(mktemp "${file}.tmp.XXXXXX")"
  found=0
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in
      "$key"=*|\#"$key"=*|\#\ "$key"=*)
        if [ "$found" -eq 0 ]; then
          printf '%s=%s\n' "$key" "$value" >> "$tmp"
          found=1
        fi
        ;;
      *)
        printf '%s\n' "$line" >> "$tmp"
        ;;
    esac
  done < "$file"
  if [ "$found" -eq 0 ]; then
    printf '%s=%s\n' "$key" "$value" >> "$tmp"
  fi
  chmod 600 "$tmp"
  mv "$tmp" "$file"
}

set_env_assignment PUID "$PUID" "$ENV_FILE"
set_env_assignment PGID "$PGID" "$ENV_FILE"

mkdir -p "$REPO_ROOT/data/postgres" "$REPO_ROOT/data/redis" "$REPO_ROOT/data/wal" \
  "$REPO_ROOT/data/spool/pending" "$REPO_ROOT/data/spool/rejected" \
  "$REPO_ROOT/data/spool/recycle-bin" "$REPO_ROOT/data/spool/.tmp" \
  "$REPO_ROOT/data/kafka" "$REPO_ROOT/data/rabbitmq"

case "$(uname -s)" in
  MINGW*|MSYS*|CYGWIN*)
    echo "Skipping host chown on Windows. The Postgres container gives data/postgres to ${PUID}:${PGID} when it starts."
    ;;
  *)
    if chown -R "$PUID:$PGID" "$REPO_ROOT/data" 2>/dev/null; then
      echo "Data directories are owned by ${PUID}:${PGID}."
    else
      echo "Could not give $REPO_ROOT/data to ${PUID}:${PGID}." >&2
      echo "Re-run: sudo chown -R ${PUID}:${PGID} $REPO_ROOT/data" >&2
    fi
    ;;
esac

if [ "${created_env:-0}" -eq 1 ]; then
  echo "Created $ENV_FILE from $EXAMPLE_FILE with generated secrets."
else
  echo "Updated $ENV_FILE so Compose runs as ${PUID}:${PGID}. Other values were left unchanged."
fi
echo "Created local data directories under $REPO_ROOT/data/{postgres,redis,wal,spool}."
echo "Compose services (postgres, redis, hookrelay, ingest, worker) run as ${PUID}:${PGID}."
echo "Tip: manage sources, endpoints, users, SSO, and limits directly in the Web UI (no YAML config required)."
echo "Reminder: set SERVER_BIND_IP in $ENV_FILE to your host IP (not 127.0.0.1 or 0.0.0.0)."
