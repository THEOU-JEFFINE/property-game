# ADR 0003: Stage 1 sync core

- **Status:** accepted
- **Date:** 2026-12-23
- **Context:** Plan §13, Stage 1: prove the sync layer with a toy engine before the rules exist. The contract is [stage1-design.md](../stage1-design.md); its decisions are listed in its §15. This record covers what was built, how the exit criteria are proven, and where the build differs from the plan or the design note.

## Exit criteria (plan §11, "Network: sync core")

All in `apps/server/test/sync-core.test.ts`, against the real server on a random port, with `@game/testkit` bots on `ColyseusTransport` (`strictHash: true`). The suite was run 3 times in a row with no failures.

| Scenario | How it is proven |
|---|---|
| One `cmdId` sent 50 times has one effect | 11 bots + 2 spectators + a raw socket on seat 11 send the same `Draw` 50 times. 50 identical acks, one journal row, one `ev`, `handSize` 1, every viewer applied exactly one `CardDrawn`, hashes match. |
| Seq gaps resync | 4 viewers drop every third `ev` during 200 random actions; they sync, other viewers never do, all hashes match. A spectator that misses 528 seqs gets exactly one snapshot. |
| `kill -9` between commit and broadcast | Child server with `FAULT_KILL_AFTER_COMMIT_SEQ`; 12 bots + 2 spectators. The row is on disk and nobody saw it. After a restart on the same data dir the bots rejoin by themselves, the outbox re-send is answered from the journal (`ok`, same seq), the journal has one row for the `cmdId`, and every viewer matches the state rebuilt from the journal on disk. |
| Rejected command re-sent after restart stays rejected | `Draw` in the lobby is `ILLEGAL_PHASE` and stored. After the game starts and the server is killed and restarted, the same `cmdId` gets the stored error, while a new `cmdId` with the same command is accepted. |
| Timer due during restart is rebased | `TURN_MS=2000`; the server is down for 3.5 s. `RebaseTimers{deltaMs >= downtime + 15 s}` is journaled, the turn does not end, and every client's `dueAt` moved by exactly `deltaMs`. |
| Two tabs on one seat | Another device: the old tab gets `notice{superseded}` and 4100, ignores `wake()`, sends no new `hello`, and "Play here" (`takeover`) works. Same browser: the `BroadcastChannel` handover passes an unacked (paused) command to the new tab, which gets it accepted. |
| Spectator `cmd` | A spectator socket sending `cmd` is closed with 4104, no ack, nothing stored, the table plays on. |
| 14 viewer hashes | 12 bots + 2 spectators, 400 seeded random actions, then every local hash equals the server's `viewerHash`. |

Also covered there: drain and restart with resend, a cut socket reconnecting through the SDK, REST through `RestClient`, the recovery link round trip, the per-seat token bucket and per-IP REST limits, 4101 and 4106, private cards. The browser test `e2e/game.spec.ts` (desktop and Pixel 7) checks two contexts show the same counter and `data-state-hash`, a reload keeps the seat, and a seat link moves the seat to a fresh context and supersedes the old tab.

## Decisions

1. **Room clock, monotonic scheduler, journal before send**, as in the design note §6 and §9. Nothing is sent and memory is not changed until the SQLite commit returned.
2. **Fault hook is test-only.** `FAULT_KILL_AFTER_COMMIT_SEQ` is read in `main.ts` only when `NODE_ENV=test`. The production image sets `NODE_ENV=production`, so it can never fire there.
3. **Oracle for restart tests.** The child-process tests do not trust the server's memory: they rebuild the state by folding the journal from the SQLite file (read-only) and compare every viewer's hash with it.
4. **Two new config knobs.** `REST_LIMIT_SCALE` (default 1, must be >= 1) multiplies the per-IP REST limits; tests use 10 because 14 viewers share 127.0.0.1, and it may help a LAN party behind one IP. `TURN_MS` (default 30000) sets the toy turn length for new rooms; S5 uses 2000.
5. **`GAME_SECRET_KEY` is required in production.** It seals the RNG seed and deck in the journal and snapshots and signs spectator tickets. Fly configs and `deploy/home/server.env.example` document it; no key is in the repo. Losing it makes old journals and backups unreadable, so the operator must keep a copy. The smoke script uses a throwaway key per run.
6. **Public state hash in the web page.** `data-state-hash` is `stateHash(projectFor(state, "spectator"))`, the same for every viewer, so two browsers can be compared. The per-viewer hash (checked against the server) is shown next to it.
7. **The client exposes counters** (`stats.hellos`, `welcomes`, `snapshots`, `syncs`) so network tests can prove a sync or a snapshot happened, or that a superseded tab stayed silent.
8. **`docker-smoke.sh` builds the image** when called without one. CI still passes its own image.

## Deviations from the plan and the design note

- **Spectator tickets are HMAC tokens, not JWTs** (plan §12 says JWT). No `jose` dependency in Stage 1 (design decision 10).
- **Rate limit per seat, not per connection** (plan §12 says per connection). Two sockets on one seat share a bucket; spectators cannot send commands. Overflow is acked `RATE_LIMITED` and never disconnects; the Colyseus 60/s backstop still force-closes (ADR 0001).
- **Snapshots also at every turn end and when a runtime unloads** (design decision 14).
- **A Colyseus room that auto-disposes unloads its runtime** (timers stop, snapshot). The next `/rejoin` restores it and rebases timers. So the 10-minute no-humans `Suspend` fires only while spectators or held reconnections keep the room open.
- **Restart scenarios live in `sync-core.test.ts`**, not a separate `restart.test.ts` as the design note first said. The note was updated.
- **`RETRY_LATER` during drain** is proven by the runtime unit test; over the network the drain window is too short to hit reliably.
- **Not built (Stage 2):** host reissue of a seat (rotate the token), seat removal when the reconnect hold expires (only logged; presence is handled by the runtime's disconnect grace), host migration, kick, AFK strikes.

## Facts learned

- After a restart the SDK's own reconnect fails (the new process has no reservation) and the server closes it with `FAILED_TO_RECONNECT` (4003 outside dev mode). The client treats that like any other non-41xx close and rejoins over REST, so this path needs no special case.
- A Colyseus room disposes as soon as its last client leaves, so a test (or client) that joins after everyone left must call `/rejoin` first. `ColyseusTransport` always does.
- Node 26's `BroadcastChannel` works across transports in one process, which makes the same-browser handover testable without a browser.

## Review fixes

An adversarial review of the uncommitted Stage 1 code confirmed the bugs below. Each fix has a regression test, mostly in `apps/server/test/runtime/review.test.ts` and `packages/sync-client/test/review.test.ts`.

Server, durability:

1. **Failed Timeout commit was retried in a hot loop.** A failed system command no longer re-arms the engine timer from the state. It schedules a retry with backoff (1 s, doubling to 30 s, reset by the next committed system command). While the retry is pending the engine timer stays off.
2. **One-shot system commands were lost on a failed commit** (Unsuspend, PlayerConnection, Suspend, RebaseTimers). The retry runs `reconcile()`, which works out every duty again from the state and the live presence: the pending restore rebase, each seat's connected flag (seats in a grace period are skipped), Unsuspend when someone is live, a due Suspend, then the engine timer. The engine timer stays off until the restore rebase is written.
3. **Unload time was not recorded after a turn-end snapshot.** `dispose()` always writes the snapshot. A write at the same seq refreshes `createdAt`.
4. **A crash counted the whole time since the last event as downtime.** While a turn timer runs, the runtime refreshes `rooms.updated_at` (`heartbeat`) 5 s after the last commit and every 5 s after that. Restore measures downtime from the newest of journal row, snapshot and heartbeat, so the error is at most 5 s.
5. **Seat claims were not idempotent.** `POST /rooms` and `POST /rooms/:code/seats` accept an optional `claimKey` (22-64 url-safe chars). Its SHA-256 is stored in the new `seats.claim_hash` column (migration `0001_review_fixes`, unique). A repeat returns the same seat with a new token, in any phase, and the old token stops working. `RestClient` always sends a key and retries once on a network error or 5xx. Lobby rooms with no write for 24 h are archived (at boot, then hourly), so an orphan room's code is freed.

Server, abuse:

6. **A room code was enough to lock a room.** POST `/matchmake/*` now goes through the Origin check and a per-IP limit (burst 30, then 1/s, scaled by `REST_LIMIT_SCALE`). These run in a wrapper around the HTTP server's request listeners, because Colyseus answers matchmake calls before express. The seat reservation is 5 s, not 15 s. `maxClients` is 64. Only a socket that holds a seat gets the reconnect hold, so unbound and spectator sockets free their slot at once and rejoin over REST.
7. **`rejected_cmds` had no bound.** A command that would be stored as a rejection uses a second per-seat bucket (burst 20, 2/s). Over it, the ack is `RATE_LIMITED`, nothing is stored, and the client re-sends the same `cmdId` later. Each insert also prunes that seat's rows to the newest 256 (new index `rejected_actor`).
8. **A repeated hello returned an unthrottled welcome.** One hello per socket: a hello on a bound socket is closed with 4104. The client sends hello only on a new socket or after an SDK reconnect, and both get a fresh server-side conn.
9. **REST limits were per exact address.** IPv6 is keyed by its /64, and IPv4-mapped IPv6 counts as IPv4. A full map drops refilled buckets first, then the fullest ones. It never resets a client that is being limited. `POST /rooms` also has a ceiling of 60 per minute for the whole server.
10. **ensureRoom ignored `MAX_LIVE_ROOMS`.** The registry refuses to restore a room past the cap (`RegistryFullError`), and REST answers 503 `FULL`.
11. **Players never saw the seed commitment.** `welcome.seedCommitment` (optional, so no protocol bump) carries `rooms.seed_commitment` to every viewer from the lobby on. The commitment is `sha256(seed)` without the plan's salt: the seed is 256 random bits, so a salt adds nothing. The reveal at game end is Stage 2, because the toy engine has no game end.

Client:

12. **Two live transports with one clientId (a duplicated tab) fought forever.** The server closes the older socket with the new code `4108 Replaced` instead of 4000, and the client treats it like 4100 (superseded, "Play here"). Handover messages carry a per-transport `inst` id, so a tab ignores only its own messages. A claimer that gets a yield carrying its own clientId picks a new clientId. The `?room=` effect in `GameDemo` runs once, even under StrictMode.
13. **The transport died for good after about 48 s offline.** After the backoff list, `recover()` keeps trying every 15 s while the errors are network errors or 5xx. `wake()` (online, visible, pageshow) tries at once. It gives up only on `NoRoomError` or another 4xx that is not 408 or 429.
14. **A superseded tab kept its outbox and replayed it on "Play here".** Being superseded now rejects every unacked command with `TransportClosedError("superseded")`.
15. **`send()` during a reconnect welcome jumped the queue.** While a hello is unanswered, `send()` only queues. The welcome's resend sends the whole outbox in order.
16. **PAUSED commands waited for an event that a snapshot had already folded in.** A snapshot welcome on a live link re-sends them when the state is not paused.
17. **`wake()` during takeover's handover wait opened a second socket.** `takeover()` resets `welcomedOnce` before its first await, so `wake()` cannot start `recover()`.
18. **`link.leave()` hung on a half-open socket.** It waits 1.5 s for the close frame, then closes the socket itself.
19. **`crypto.randomUUID` is missing on plain-http LAN origins.** `randomId()` falls back to `crypto.getRandomValues`.
20. **A snapshot from a lost future kept stale buffered evs.** Every welcome clears the ev buffer. Anything buffered came earlier on the same ordered socket, so the welcome covers it, or it came from an older socket and maybe an older timeline.
