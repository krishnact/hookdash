#!/bin/sh
# Start official Redis as HOST_UID:HOST_GID.
# Compose used to set user: PUID:PGID directly. The Redis entrypoint only
# chowns /data when it starts as root, so a bind-mounted ./data/redis that is
# owned by root or by the image redis user (999) fails with:
#   Can't open or create append-only dir appendonlydir: Permission denied
set -eu

uid="${HOST_UID:-1000}"
gid="${HOST_GID:-1000}"

if ! printf '%s' "$uid$gid" | grep -Eq '^[0-9]+$'; then
  echo "redis-as-user: HOST_UID and HOST_GID must be numeric (got ${uid}:${gid})" >&2
  exit 1
fi

drop_to_host_user() {
  # Official redis:7-alpine drops privileges with setpriv, not gosu.
  if command -v setpriv >/dev/null 2>&1; then
    exec setpriv --reuid="$uid" --regid="$gid" --clear-groups -- "$@"
  fi
  if command -v gosu >/dev/null 2>&1; then
    exec gosu "$uid:$gid" "$@"
  fi
  if command -v su-exec >/dev/null 2>&1; then
    exec su-exec "$uid:$gid" "$@"
  fi
  echo "redis-as-user: no setpriv, gosu, or su-exec available to drop privileges" >&2
  exit 1
}

if [ "$(id -u)" != "0" ]; then
  exec redis-server "$@"
fi

mkdir -p /data
if ! chown -R "$uid:$gid" /data; then
  echo "redis-as-user: could not give /data to ${uid}:${gid}; making the mount writable" >&2
  chmod 0777 /data
fi

drop_to_host_user redis-server "$@"
