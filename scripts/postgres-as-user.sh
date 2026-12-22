#!/bin/sh
# Start official Postgres as HOST_UID:HOST_GID.
# The image entrypoint only drops to its built-in postgres user when launched as
# root, and initdb refuses a uid that has no passwd entry. This wrapper adds
# that entry, then execs the real entrypoint as the host user.
set -eu

uid="${HOST_UID:-1000}"
gid="${HOST_GID:-1000}"

if ! printf '%s' "$uid$gid" | grep -Eq '^[0-9]+$'; then
  echo "postgres-as-user: HOST_UID and HOST_GID must be numeric (got ${uid}:${gid})" >&2
  exit 1
fi

if [ "$(id -u)" != "0" ]; then
  exec docker-entrypoint.sh postgres -c unix_socket_directories=/tmp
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

mkdir -p /var/lib/postgresql
chown -R "$uid:$gid" /var/lib/postgresql

# /tmp is writable by any uid. The image's /var/run/postgresql is owned by the
# built-in postgres user, so a host uid cannot create a socket there.
exec gosu "$uid:$gid" docker-entrypoint.sh postgres -c unix_socket_directories=/tmp
