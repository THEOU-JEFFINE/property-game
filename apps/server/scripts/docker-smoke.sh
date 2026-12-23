#!/usr/bin/env bash
# Smoke test for the production image. Used by CI and locally:
#   apps/server/scripts/docker-smoke.sh <image> [host-port]
set -euo pipefail
IMG=${1:?image}
PORT=${2:-18080}
ORIGIN=-e\ ALLOWED_ORIGINS=http://localhost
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
if docker run --rm "$IMG" >/dev/null 2>&1; then echo "FAIL: started without ALLOWED_ORIGINS"; exit 1; fi

echo "2. boots, serves /healthz, replicates with Litestream, stops cleanly"
docker run -d --name gs-smoke -p "$PORT:8080" $ORIGIN -e LITESTREAM_REPLICA_URL=file:///replica/game \
  -v "$WORK/data:/data" -v "$WORK/replica:/replica" "$IMG" >/dev/null
wait_healthy
CODE=$(curl -sf -X POST -H "Origin: http://localhost" "localhost:$PORT/rooms" | sed -E 's/.*"code":"([A-Z0-9]+)".*/\1/')
echo "   created room $CODE"
sleep 3 # let Litestream ship the WAL
docker stop -t 30 gs-smoke >/dev/null
EXIT=$(docker inspect gs-smoke --format '{{.State.ExitCode}}')
[ "$EXIT" = "0" ] || { docker logs gs-smoke; echo "FAIL: exit code $EXIT"; exit 1; }
docker rm gs-smoke >/dev/null

echo "3. a fresh volume restores from the replica"
rm -rf "$WORK/data" && mkdir -p "$WORK/data"
docker run -d --name gs-smoke -p "$PORT:8080" $ORIGIN -e LITESTREAM_REPLICA_URL=file:///replica/game \
  -v "$WORK/data:/data" -v "$WORK/replica:/replica" "$IMG" >/dev/null
wait_healthy
STATUS=$(curl -s -o /dev/null -w '%{http_code}' -X POST -H "Origin: http://localhost" "localhost:$PORT/rooms/$CODE/rejoin")
[ "$STATUS" = "200" ] || { docker logs gs-smoke; echo "FAIL: room $CODE not restored ($STATUS)"; exit 1; }
docker exec gs-smoke litestream version
echo "OK"
