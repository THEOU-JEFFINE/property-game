# ADR 0001: Stage 0 spike results

- **Status:** accepted
- **Date:** 2026-12-23
- **Context:** The infrastructure plan (§13, Stage 0) listed assumptions to prove before building on them. Each spike below was run on this machine (macOS, Node 26.4.0) and, where it matters, in the production Docker image (Debian, Node 26).

| Spike | Question | Result | Evidence |
|---|---|---|---|
| **a** | Can we run Colyseus with message-only state (no Schema), with acks correlated by `cmdId`? | **Yes.** `patchRate = null` and no `setState()`. One ordered `{seq, events}` stream plus `ack{cmdId}`. 12 clients sending 60 interleaved commands all see seq 1..60 in the same order, and each sender's own order is kept. | `apps/server/test/sync-core.test.ts` |
| **b** | Can the Colyseus `roomId` be our room code? | **Yes.** Set `this.roomId = options.code` in `onCreate`. `joinById(code)` works, and `matchMaker.query({ roomId })` finds it. | test "spike (b)" |
| **c** | Does `allowReconnection()` from `onDrop()` hold the seat across a real socket drop? | **Yes**, with the same `sessionId`. Two SDK defaults matter: **`reconnection.minUptime = 5000`** (no auto-reconnect in a room's first 5 s) and **`maxRetries = 15`** (gives up after roughly a minute). `@game/sync-client` sets `minUptime = 0`, `maxRetries = 30`, and turns off the SDK's own message buffer (`maxEnqueuedMessages = 0`), because our outbox re-sends with the same `cmdId`. The client also reconnects only for close codes 1005, 1006, 1001 and 4010. | test "spike (c)" (server-side `terminate()`, client sees 1006) |
| **d** | Does `setMetadata()` replace or merge? | **Replace.** Always spread `this.metadata` yourself. | test "spike (d)" |
| **e** | Use `@colyseus/database` / `@colyseus/admin`? | **Ignore in v1**, as planned. We use our own Drizzle journal with `synchronous=FULL`. Re-check `@colyseus/admin` in Stage 5. | n/a |
| **f** | TypeScript 7.1.2 with typescript-eslint and `next build`? | **Split result.** `next build` 16.5.3 type-checks correctly with TS 7.1.2. **typescript-eslint 8.77 requires `typescript <6.1`**, and TS 7 ships no programmatic API (`lib/` has only `tsc.js`). **Decision: TypeScript 6.0.3 everywhere.** Revisit when typescript-eslint supports TS 7. | `npm view typescript-eslint@8.77.0 peerDependencies`; local build run |
| **g** | better-sqlite3 13.2 and Colyseus 0.18 on Node 26? | **Yes.** Prebuilt binary loads on macOS arm64 (Node 26.4) and in `node:26-slim` (Linux). Colyseus core 0.18.30 runs on Node 26. | `packages/db/test`, Docker boot |
| **h** | Litestream 0.5 settings? | **Works with defaults.** Config is `dbs[].replica.url`. Under `litestream replicate -exec`, 120 commands were journaled, replicated and restored with 120/120 rows. A fresh volume auto-restores via `restore -if-db-not-exists -if-replica-exists`. SIGTERM is forwarded and the exit is clean. **Gotcha:** the app must **not** close SQLite on shutdown under Litestream, because closing the last connection deletes the WAL and Litestream then fails with `cannot verify wal state`. `closeDbOnStop` is off when `LITESTREAM_REPLICA_URL` is set. SQLite's default `wal_autocheckpoint` is fine. | `apps/server/litestream.yml`, local replica run, Docker run |

## Other findings

1. **Colyseus rate limit disconnects instead of rejecting.** `maxMessagesPerSecond` counts in fixed 1 s windows that start when a message arrives, and **force-closes** the socket (`CloseCode.WITH_ERROR`, which the SDK does not auto-reconnect from). Paced bursts of 20 per second still tripped a limit of 30 at window edges. **Decision:** keep it only as a loose backstop (60 per second). Stage 1's `RoomRuntime` gets a per-seat token bucket that answers `ack{rejected, RATE_LIMITED}` without disconnecting. The outbox re-send after a reconnect must also be paced.
2. **`eslint-plugin-boundaries`** needs an import resolver to follow pnpm workspace links. Import boundaries from plan §4 are enforced with ESLint's built-in `no-restricted-imports` per folder instead, plus engine bans on `Math.random`, `Date`, timers and I/O globals.
3. **pnpm 11** uses `allowBuilds:` in `pnpm-workspace.yaml` (not `onlyBuiltDependencies`) to approve install scripts (esbuild, msgpackr-extract, better-sqlite3).
4. **Fly volumes are root-owned.** The container starts as root only to `chown` `/data`, then drops to `node` with `setpriv` before starting Litestream and the server.
5. **Server bundle:** esbuild bundles the server and workspace packages into `dist/main.js`. `better-sqlite3` and `@sentry/node` stay external and are installed in the runtime image.

## Independent review (2026-12-23)

A 6-agent review (sync, ops, security; each finding checked by an adversarial verifier) confirmed 23 issues and refuted 2. All confirmed issues were fixed:

- **Catch-up:** a sync answer is now one `syncReply{batches, head, more}` of up to 200 batches. The client keeps the server head, shows `syncing` until it reaches it, allows one sync in flight (3 s timeout), and buffers out-of-order batches. The server answers at most one sync per client every 250 ms and merges extra requests.
- **Outbox:** re-sent after a reconnect at 10 per 500 ms, capped at 100 (`OutboxFullError`), with `onGiveUp(unacked)` if the transport gives up.
- **Rejoin and deploys:** `ColyseusTransport.join` calls `POST /rooms/:code/rejoin` first, so codes keep working after auto-dispose or a restart. A terminal close (deploy `4001`, expired reconnection) triggers automatic rejoin with backoff, keeping `lastSeq` and the outbox. Tested against a real restart.
- **Matchmaking lock-down:** only `joinById` and `reconnect` are exposed. Rooms can only be created by our REST route (per-process token), and the room code is validated in `onCreate`. The journal has a foreign key to `rooms` and a length check on codes.
- **CORS:** Colyseus answers every HTTP request first and used to echo any origin with credentials. Its CORS hooks now follow our allowlist, with no credentials. In production the server refuses to start without `ALLOWED_ORIGINS`, and `ALLOWED_ORIGIN_PATTERN` is anchored.
- **Abuse limits:** `POST /rooms` allows 5 per minute per IP (Fly-Client-IP on Fly), with a cap on live rooms. `/rejoin` allows 30 per minute and only matches active rooms. Nicknames are validated with zod.
- **Ops:** Litestream 0.5 needs `LITESTREAM_S3_ENDPOINT` / `LITESTREAM_S3_REGION` for Tigris (it ignores `AWS_ENDPOINT_URL_S3`). The image installs runtime dependencies from the lockfile (`pnpm deploy --prod --legacy`). `.dockerignore` excludes `.env*` and keys. CI concurrency never cancels a push or deploy. CI runs `apps/server/scripts/docker-smoke.sh` (no-origin refusal, Litestream replicate, clean SIGTERM, restore onto an empty volume).
- **SDK credentials:** the Colyseus SDK sends matchmaking requests with `credentials: "include"` by default, which browsers block once the server stops allowing credentials. `@game/sync-client` sets `client.http.options.credentials = "omit"`. The browser e2e test caught this; Node tests can't, because Node doesn't enforce CORS.
- **Denylist** also catches camelCase, snake_case, kebab-case and joined forms.

Refuted: flyctl action on Node 20 (still runs, but bumped to 1.6 anyway), and gitleaks needing `pull-requests: read` on a public repo.

## Still open (needs accounts, so not done locally)

- Deploying to Fly (prod + staging) and Vercel, and the preview → staging WebSocket check. Needs a Fly account (`flyctl`), a Vercel project, a Tigris or S3 bucket for Litestream, and the GitHub secrets `FLY_API_TOKEN` and `VERCEL_DEPLOY_HOOK`.
- Sentry DSN (optional; the server runs without one).
