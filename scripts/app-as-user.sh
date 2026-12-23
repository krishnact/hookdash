#!/bin/sh
# Start the hookrelay API or ingest process as HOST_UID:HOST_GID.
# Docker creates missing bind-mount directories as root:root 0755. The image
# runs as uid 1000, so /app/spool and /app/wal are then unwritable:
#   EACCES: permission denied, mkdir '/app/spool/pending'
set -eu

uid="${HOST_UID:-1000}"
gid="${HOST_GID:-1000}"

if ! printf '%s' "$uid$gid" | grep -Eq '^[0-9]+$'; then
  echo "app-as-user: HOST_UID and HOST_GID must be numeric (got ${uid}:${gid})" >&2
  exit 1
fi

if [ "$#" -eq 0 ]; then
  set -- node dist/index.js start
fi

if [ "$(id -u)" != "0" ]; then
  exec "$@"
fi

for dir in /app/spool /app/wal; do
  if [ -d "$dir" ]; then
    # The API mounts ingest WAL read-only for Prometheus. Root still reports
    # -w on that mount, but chown/chmod fail with EROFS. Probe with touch.
    if ! touch "$dir/.app-as-user-write-test" 2>/dev/null; then
      echo "app-as-user: $dir is read-only; skipping ownership change"
      continue
    fi
    rm -f "$dir/.app-as-user-write-test"
    if ! chown -R "$uid:$gid" "$dir"; then
      echo "app-as-user: could not give $dir to ${uid}:${gid}; making it writable" >&2
      chmod -R a+rwx "$dir"
    fi
  fi
done

# node:26-alpine ships BusyBox setpriv, which cannot change uid. Prefer
# util-linux setpriv when present, otherwise drop with BusyBox su.
if setpriv --help 2>&1 | grep -q -- '--reuid'; then
  exec setpriv --reuid="$uid" --regid="$gid" --clear-groups -- "$@"
fi

user_name="$(awk -F: -v uid="$uid" '$3 == uid { print $1; exit }' /etc/passwd)"
if [ -z "$user_name" ]; then
  group_name="$(awk -F: -v gid="$gid" '$3 == gid { print $1; exit }' /etc/group)"
  if [ -z "$group_name" ]; then
    addgroup -g "$gid" hookrelay
    group_name="hookrelay"
  fi
  user_name="hookrelay"
  adduser -D -H -u "$uid" -G "$group_name" "$user_name"
fi

quoted=""
for arg in "$@"; do
  escaped="$(printf "%s" "$arg" | sed "s/'/'\\\\''/g")"
  quoted="$quoted '$escaped'"
done

exec su -p "$user_name" -s /bin/sh -c "exec $quoted"
