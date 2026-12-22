#!/bin/sh
# Start official Postgres as HOST_UID:HOST_GID.
# The image entrypoint only drops to its built-in postgres user when launched as
# root, and initdb refuses a uid that has no passwd entry. This wrapper adds
# that entry, gives the socket directory to the host user, then execs the real
# entrypoint as that user.
#
# Do not override unix_socket_directories. During first init the official
# entrypoint runs pg_ctl and psql against the default socket path
# (/run/postgresql). Moving the socket to /tmp lets initdb finish and then
# skips CREATE DATABASE, so later starts fail with:
#   FATAL: database "hookrelay" does not exist
set -eu

uid="${HOST_UID:-1000}"
gid="${HOST_GID:-1000}"

if ! printf '%s' "$uid$gid" | grep -Eq '^[0-9]+$'; then
  echo "postgres-as-user: HOST_UID and HOST_GID must be numeric (got ${uid}:${gid})" >&2
  exit 1
fi

if [ "$(id -u)" != "0" ]; then
  exec docker-entrypoint.sh postgres
fi

has_id() {
  file="$1"
  want="$2"
  awk -F: -v want="$want" '$3 == want { found = 1 } END { exit !found }' "$file"
}

if ! has_id /etc/group "$gid"; then
  groupadd -g "$gid" hookrelay
fi
if ! has_id /etc/passwd "$uid"; then
  useradd -u "$uid" -g "$gid" -M -d /var/lib/postgresql -s /usr/sbin/nologin hookrelay
fi

mkdir -p /var/lib/postgresql /run/postgresql
chown -R "$uid:$gid" /var/lib/postgresql
# The image creates /run/postgresql as postgres:postgres. The host uid must own
# it so the entrypoint chmod succeeds and Postgres can create its socket there.
chown "$uid:$gid" /run/postgresql
chmod 3777 /run/postgresql

exec gosu "$uid:$gid" docker-entrypoint.sh postgres
