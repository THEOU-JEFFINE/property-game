#!/usr/bin/env bash
# Smoke test for the production image. Used by CI and locally:
#   apps/server/scripts/docker-smoke.sh [image] [host-port]
# Without an image it builds one from the repo root first.
set -euo pipefail
IMG=${1:-}
PORT=${2:-18080}
if [ -z "$IMG" ]; then
  IMG=game-server:smoke
  echo "0. building $IMG"
  docker build -q -f "$(dirname "$0")/../Dockerfile" -t "$IMG" "$(dirname "$0")/../../.." >/dev/null
fi
ORIGIN=-e\ ALLOWED_ORIGINS=http://localhost
# Throwaway key for this run only; the same one is needed to reopen the restored DB.
KEY=-e\ GAME_SECRET_KEY=$(openssl rand -base64 32)
WORK=$(mktemp -d)
mkdir -p "$WORK/data" "$WORK/replica"
# The container writes as its unprivileged `node` user. On Linux a bind mount keeps the host owner,
# so let it write the local test replica (production replicates to R2/S3 instead).
chmod 777 "$WORK/replica"
cleanup() { docker rm -f gs-smoke >/dev/null 2>&1 || true; rm -rf "$WORK" 2>/dev/null || true; }
trap cleanup EXIT

wait_healthy() {
  for _ in $(seq 1 30); do curl -sf "localhost:$PORT/healthz" >/dev/null && return 0; sleep 1; done
  docker logs gs-smoke; return 1
}

echo "1. refuses to start in production without an origin allowlist"
if docker run --rm $KEY "$IMG" >/dev/null 2>&1; then echo "FAIL: started without ALLOWED_ORIGINS"; exit 1; fi
echo "1b. refuses to start in production without GAME_SECRET_KEY"
if docker run --rm $ORIGIN "$IMG" >/dev/null 2>&1; then echo "FAIL: started without GAME_SECRET_KEY"; exit 1; fi

echo "2. boots, serves /healthz, replicates with Litestream, stops cleanly"
docker run -d --name gs-smoke -p "$PORT:8080" $ORIGIN $KEY -e LITESTREAM_REPLICA_URL=file:///replica/game \
  -v "$WORK/data:/data" -v "$WORK/replica:/replica" "$IMG" >/dev/null
wait_healthy
CODE=$(curl -sf -X POST -H "Origin: http://localhost" -H "Content-Type: application/json" -d '{"nickname":"smoke"}' "localhost:$PORT/rooms" | sed -E 's/.*"code":"([A-Z0-9]+)".*/\1/')
echo "   created room $CODE"
sleep 3 # let Litestream ship the WAL
docker stop -t 30 gs-smoke >/dev/null
EXIT=$(docker inspect gs-smoke --format '{{.State.ExitCode}}')
[ "$EXIT" = "0" ] || { docker logs gs-smoke; echo "FAIL: exit code $EXIT"; exit 1; }
docker rm gs-smoke >/dev/null

echo "3. a fresh volume restores from the replica"
rm -rf "$WORK/data" && mkdir -p "$WORK/data"
docker run -d --name gs-smoke -p "$PORT:8080" $ORIGIN $KEY -e LITESTREAM_REPLICA_URL=file:///replica/game \
  -v "$WORK/data:/data" -v "$WORK/replica:/replica" "$IMG" >/dev/null
wait_healthy
# The rejoin restores the room, which opens its sealed secrets with the same key.
STATUS=$(curl -s -o /dev/null -w '%{http_code}' -X POST -H "Origin: http://localhost" "localhost:$PORT/rooms/$CODE/rejoin")
[ "$STATUS" = "200" ] || { docker logs gs-smoke; echo "FAIL: room $CODE not restored ($STATUS)"; exit 1; }
docker exec gs-smoke litestream version
echo "OK"
