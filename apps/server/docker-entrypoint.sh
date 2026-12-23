#!/bin/sh
# Starts the game server, under Litestream when a replica is configured.
# Runs as root only long enough to make the (root-owned) Fly volume writable, then drops to `node`.
set -eu
mkdir -p "$DATA_DIR"
if [ "$(id -u)" = "0" ]; then
  chown -R node:node "$DATA_DIR"
  exec setpriv --reuid=node --regid=node --init-groups "$0" "$@"
fi

if [ -n "${LITESTREAM_REPLICA_URL:-}" ]; then
  # A fresh (empty) volume restores from the replica first; an existing database is never overwritten.
  litestream restore -config /etc/litestream.yml -if-db-not-exists -if-replica-exists "$DATA_DIR/game.db"
  # Litestream supervises the server and forwards SIGTERM to it.
  exec litestream replicate -config /etc/litestream.yml -exec "node dist/main.js"
fi

echo "LITESTREAM_REPLICA_URL not set: running without backups" >&2
exec node dist/main.js
