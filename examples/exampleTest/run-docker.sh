#!/usr/bin/env bash
# Run the example source/endpoint tester in Docker and print sent/received counts.
set -euo pipefail

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
REPO_ROOT="$(CDPATH= cd -- "$SCRIPT_DIR/../.." && pwd)"
IMAGE="${NODE_IMAGE:-node:26-alpine}"
NAME="${TESTER_NAME:-hookrelay-example-tester}"
RECEIVE_PORT="${RECEIVE_PORT:-3001}"

if [ -f "$REPO_ROOT/.env" ]; then
  set -a
  # shellcheck disable=SC1091
  . "$REPO_ROOT/.env"
  set +a
fi

NETWORK_ARGS=()
API_URL="${HOOKRELAY_API_URL:-}"
INGEST_URL="${HOOKRELAY_INGEST_URL:-}"
ADVERTISE_HOST="${ADVERTISE_HOST:-}"

if docker network inspect hookrelay_default >/dev/null 2>&1; then
  NETWORK_ARGS=(--network hookrelay_default)
  API_URL="${API_URL:-http://hookrelay:9090}"
  INGEST_URL="${INGEST_URL:-http://ingest:9092}"
  ADVERTISE_HOST="${ADVERTISE_HOST:-$NAME}"
else
  API_URL="${API_URL:-http://host.docker.internal:9090}"
  INGEST_URL="${INGEST_URL:-http://host.docker.internal:9092}"
  ADVERTISE_HOST="${ADVERTISE_HOST:-host.docker.internal}"
fi

docker rm -f "$NAME" >/dev/null 2>&1 || true

DOCKER_ARGS=(
  run --rm --name "$NAME"
  -p "${RECEIVE_PORT}:${RECEIVE_PORT}"
  -v "$REPO_ROOT:/work:ro"
  -w /work
  -e "HOOKRELAY_API_URL=$API_URL"
  -e "HOOKRELAY_INGEST_URL=$INGEST_URL"
  -e "HOOKRELAY_USERNAME=${HOOKRELAY_USERNAME:-}"
  -e "HOOKRELAY_PASSWORD=${HOOKRELAY_PASSWORD:-}"
  -e "ADVERTISE_HOST=$ADVERTISE_HOST"
  -e "RECEIVE_PORT=$RECEIVE_PORT"
)
if [ "${#NETWORK_ARGS[@]}" -gt 0 ]; then
  DOCKER_ARGS+=("${NETWORK_ARGS[@]}")
fi
if [ -t 0 ] && [ -t 1 ]; then
  DOCKER_ARGS+=(-it)
fi

SCRIPT_PATH=$1
SCRIPT_PATH=${$SCRIPT_PATH-"examples/exampleTest/example_loadtest.mjs"}

exec docker "${DOCKER_ARGS[@]}" "$IMAGE" \
  node "$SCRIPT_PATH" --no-clear "$@"
