#!/usr/bin/env bash
# Pull-based deploy: run from cron every 5 minutes.
#   */5 * * * * /opt/property-game/update.sh >> /var/log/property-game-update.log 2>&1
# Installs a new game-server image when one exists, waiting until nobody is playing
# (at most MAX_WAIT_HOURS, so a fix always lands). Rolls back if the new image is unhealthy.
#   touch .update-paused   → stop automatic updates (rm to resume)
#   FORCE=1 ./update.sh    → update now even if people are playing
set -euo pipefail
cd "$(dirname "$0")"

MAX_WAIT_HOURS=${MAX_WAIT_HOURS:-6}
PENDING=.update-pending-since
BAD=.bad-image
PREV_TAG=property-game-server:previous
log() { echo "$(date -u +%FT%TZ) $*"; }
# `timeout` is coreutils (always on Ubuntu); fall back to running directly elsewhere.
t() { if command -v timeout >/dev/null; then timeout "$@"; else shift; "$@"; fi; }

# One run at a time. flock is released by the kernel even if this script is killed.
if command -v flock >/dev/null; then
  exec 9>/tmp/property-game-update.lock
  flock -n 9 || { log "previous run still going"; exit 0; }
else
  mkdir /tmp/property-game-update.lock.d 2>/dev/null || exit 0
  trap 'rmdir /tmp/property-game-update.lock.d' EXIT
fi

[ -f .update-paused ] && exit 0

cid=$(docker compose ps -a -q game-server)
if [ -z "$cid" ] || [ "$(docker inspect -f '{{.State.Running}}' "$cid")" != "true" ]; then
  exit 0 # stopped on purpose (or not set up yet): the updater only replaces a running server
fi

[ "${SKIP_PULL:-0}" = "1" ] || t 10m docker compose pull --quiet game-server

image_ref=$(docker compose config --images game-server)
running=$(docker inspect -f '{{.Image}}' "$cid")
wanted=$(docker image inspect -f '{{.Id}}' "$image_ref")
if [ "$running" = "$wanted" ]; then
  rm -f "$PENDING"
  exit 0
fi
if [ -f "$BAD" ] && [ "$(cat "$BAD")" = "$wanted" ]; then
  exit 0 # this image already failed its health check; wait for a newer one
fi

players=$(t 20s docker compose exec -T game-server node -e \
  "fetch('http://127.0.0.1:8080/healthz').then(r=>r.json()).then(h=>console.log(h.players??0),()=>console.log(0))" \
  2>/dev/null || echo 0)
[[ $players =~ ^[0-9]+$ ]] || players=0

since=$(cat "$PENDING" 2>/dev/null || true)
[[ $since =~ ^[0-9]+$ ]] || { since=$(date +%s); echo "$since" > "$PENDING"; }
waited=$(( ($(date +%s) - since) / 3600 ))

if [ "$players" -gt 0 ] && [ "$waited" -lt "$MAX_WAIT_HOURS" ] && [ "${FORCE:-0}" != "1" ]; then
  log "new image ready; waiting: $players player(s) connected (waited ${waited}h of ${MAX_WAIT_HOURS}h)"
  exit 0
fi

log "updating game server (players=$players)"
docker tag "$running" "$PREV_TAG" # keep the current image so a rollback is always possible
if docker compose up -d --wait --wait-timeout "${WAIT_TIMEOUT:-120}" game-server; then
  rm -f "$PENDING" "$BAD"
  docker image prune -f >/dev/null
  log "updated to $image_ref"
else
  log "ERROR: new image did not become healthy; rolling back"
  echo "$wanted" > "$BAD"
  SERVER_IMAGE=$PREV_TAG docker compose up -d --wait --wait-timeout "${WAIT_TIMEOUT:-120}" game-server \
    && log "rolled back to the previous image" \
    || log "ERROR: rollback also failed; check: docker compose logs game-server"
  exit 1
fi
