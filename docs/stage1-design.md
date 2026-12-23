# Stage 1 design: sync core with a toy engine

- **Status:** contract for Stage 1 work. Agents build against this file, `packages/protocol`, `packages/engine` and `packages/db`.
- **Date:** 2026-12-23
- **Plan:** [INFRASTRUCTURE_PLAN.md](INFRASTRUCTURE_PLAN.md) §5.1-5.2, §6, §7, §8, §11, §13 (Stage 1). [ADR 0001](adr/0001-stage-0-spikes.md) facts still hold.
- **Rule:** if this file and the code in `packages/protocol|engine|db` disagree, the code wins. Fix the doc.

Decisions this file makes where the plan was open are marked **[D]**. They are collected again in §15.

---

## 0. Module map

| Path | What | Notes |
|---|---|---|
| `packages/engine` | Toy engine, real API (§3). **Done.** | Pure. No Date, Math.random, crypto, timers. |
| `packages/protocol` | zod schemas + types for wire and REST (§1, §2), constants (`Limits`, `Close`, `Msg`). **Done.** | `PROTOCOL_VERSION = 2`. |
| `packages/db` | Drizzle schema + fresh migration `0000_stage1.sql` (§5). **Done.** | Stage 0 migration deleted. |
| `apps/server/src/runtime/RoomRuntime.ts` | Framework-free room: queue, seq, ring, dedupe, presence, scheduler, catch-up, redaction, hashes (§6). | No Colyseus import. |
| `apps/server/src/runtime/ports.ts` | `Persistence`, `MonotonicClock`, `Scheduler`, `Conn`, `SecretBox`, `RngFactory` interfaces (§6.2). | |
| `apps/server/src/runtime/sqlitePersistence.ts` | Drizzle implementation of `Persistence`. Replaces `src/journal.ts`. | |
| `apps/server/src/runtime/fakes.ts` | `FakeClock`, `FakeScheduler`, `MemoryPersistence`, `RecordingConn` for unit tests. | Used by `test/runtime/*`. |
| `apps/server/src/crypto/` | `hmacRng.ts` (§12.1), `secretBox.ts` (§12.2), `tokens.ts` (seat tokens, spectator tickets, §12.3). | `node:crypto` only. |
| `apps/server/src/rooms/GameRoom.ts` | Thin Colyseus adapter over `RoomRuntime`. Replaces `EchoRoom.ts`. Room name `"game"`. | |
| `apps/server/src/rooms/registry.ts` | `gameId → RoomRuntime` map, `ensureRoom(code)` with a per-code mutex (§7). | |
| `apps/server/src/http/routes.ts` | REST §2. | Keep Stage 0 CORS, origin, rate limit and `exposedMethods` handling. |
| `packages/sync-client` | `ColyseusTransport` with the client rules in §10, §13. | Node 26 has `WebSocket` and `BroadcastChannel`. |
| `packages/testkit` | Node bot built on `ColyseusTransport`, raw-socket test player, harness helpers. | May import `@game/sync-client` (eslint updated). Add it to `package.json`. |
| `apps/web` | `GameDemo.tsx`: minimal toy-game debug page (create, join, watch, seats, counter, roll, end turn, countdown, status, `data-state-hash`). `app/r/[code]` handles recovery links. | Replaced `EchoDemo`. |
| `e2e/` | `game.spec.ts` (replaced `echo.spec.ts`). | Desktop and Pixel 7. |

Delete once nothing imports them: `EchoRoom.ts`, `journal.ts`, the Stage 0 echo tests. Local dev databases (`apps/server/data/game.db`, `.e2e-data/`) must be deleted: the migration was replaced.

---

## 1. Wire protocol (WebSocket, Colyseus messages)

Messages go through Colyseus `room.send(type, payload)` / `client.send(type, payload)` (msgpack). Every inbound payload is parsed with the zod schema in `ClientMessages`. Names are in `Msg`.

### 1.1 Client to server

| `type` | Schema | Fields | When |
|---|---|---|---|
| `hello` | `Hello` | `protocolVersion`, `engineVersion`, `clientId`, exactly one of `seatToken` / `spectatorTicket`, `lastSeq?`, `takeover?` | First message after **every** socket open: first join, SDK reconnect, rejoin. |
| `cmd` | `CmdMsg` | `cmdId` (8-64 url-safe chars, UUID from the client), `cmd: Command` | Player only. Reply is one `ack` with the same `cmdId`. |
| `sync` | `SyncMsg` | `fromSeq` (0 = snapshot) | On a seq gap, on return from background, on hash mismatch (`fromSeq: 0`). Reply is a `welcome`. |
| `ping` | `PingMsg` | `t0` (client `Date.now()`) | Every `PING_INTERVAL_MS` (5 s). Reply `pong`. |

Chat and emote are not in Stage 1.

### 1.2 Server to client

| `type` | Schema | Fields | Notes |
|---|---|---|---|
| `welcome` | `Welcome` | `you`, `gameId`, `code`, `serverNow`, `seq`, `hash`, exactly one of `snapshot` / `events` | **[D]** The reply to both `hello` and `sync`. After applying it the client is at `seq` (the head when built) and its hash must equal `hash`. `events` is `EvBatch[]` for `lastSeq+1..seq`, possibly empty. |
| `ev` | `EvMsg` | `seq`, `events` (redacted for this receiver), `cause?: {cmdId, by}`, `hash?` | One per journaled seq. `cause` only for player commands. `hash` only at checkpoints (§11). |
| `ack` | `AckMsg` | `{cmdId, ok: true, seq}` or `{cmdId, ok: false, error: {code, msg}}` | Only to the sender, always **after** the `ev` for that seq. |
| `pong` | `PongMsg` | `t0` (echoed), `serverNow` | |
| `notice` | `NoticeMsg` | `kind`: `restarting{etaSec}`, `superseded`, `protocolMismatch{serverProtocol, serverEngine}`, `kicked`, `roomClosed`, `suspended` | A notice that ends the session is sent just before the close (§1.4). `kicked` and `roomClosed` are reserved; nothing sends them in Stage 1. |

`you` is `{kind: 'player', seat, isHost}` or `{kind: 'spectator'}`. **[D]** In the toy engine the seat number is the player identity; `playerId` exists only in the `seats` table.

`serverNow` (in `welcome` and `pong`) is always the **room clock** (§9.1), the same clock as `dueAt`.

### 1.3 Session rules (server)

1. A socket opens unbound. If it is not bound by a valid `hello` within `HELLO_TIMEOUT_MS` (5 s), close `4106`.
2. Before a successful `hello`, any message other than `hello` or `ping` closes the socket with `4104`.
3. `hello` handling, in order:
   1. Parse `HelloVersionProbe`. If `!isSupportedProtocol(protocolVersion)` or `engineVersion !== ENGINE_VERSION`: send `notice{protocolMismatch, serverProtocol, serverEngine}`, close `4101`.
   2. Parse `Hello`. Failure: close `4104`.
   3. `seatToken`: hash and compare (constant time) against this game's seats. No match: close `4105`. `spectatorTicket`: verify signature, `gameId` and expiry. Bad: close `4105`. Spectator cap (`MAX_SPECTATORS` = 24 bound spectators) reached: close `4107`.
   4. Player: apply the supersede rules (§10.1), then bind the socket to the seat.
   5. Reply `welcome` (§8). A `hello` on an already bound socket re-binds it and gets a fresh `welcome`.
4. A spectator sending `cmd`: close `4104` at once. No ack, nothing journaled.
5. `ws` `maxPayload = MAX_MESSAGE_BYTES` (8 KB): an oversize frame is closed by `ws` with `1009`. Colyseus `maxMessagesPerSecond = 60` stays as the backstop (it force-closes with `4002`, ADR 0001).

### 1.4 Close codes (`Close` in protocol)

| Code | Name | Sent by | Client reaction |
|---|---|---|---|
| 1000-1006, 4010 | spec / Colyseus | | SDK auto-reconnect (1001, 1005, 1006, 4010), as in Stage 0 |
| 4001 | `ServerShutdown` | Colyseus on graceful shutdown | Rejoin with backoff (`POST /rejoin`, then join, then `hello` with `lastSeq`), keep outbox |
| 4002 | `WithError` | Colyseus rate backstop | Same as 4001 |
| 4100 | `Superseded` | after `notice{superseded}` | Status `superseded`. **Never** reconnect or rejoin automatically. Show "Play here". |
| 4101 | `ProtocolMismatch` | after `notice{protocolMismatch}` | Status `closed`, raise `onNotice`. The web app hard-reloads. |
| 4102 | `Kicked` | reserved | Status `closed` |
| 4103 | `RoomClosed` | reserved | Status `closed` |
| 4104 | `PolicyViolation` | spectator `cmd`, bad `hello`, message before `hello` | Status `closed`. A bug, so log it. |
| 4105 | `AuthFailed` | bad seat token or ticket | Spectator: fetch a new ticket once and retry. Player: status `closed`, UI offers the recovery link. |
| 4106 | `HelloTimeout` | no `hello` in 5 s | One rejoin attempt, then `closed` |
| 4107 | `RoomFull` | spectator cap | Status `closed` |

Rule for the client: **no automatic reconnect or rejoin on any 41xx code** (4105 for spectators and 4106 get exactly one retry, as above).

### 1.5 Error codes (`ErrorCode` in protocol)

| Code | Source | Stored in `rejected_cmds` | Client outbox |
|---|---|---|---|
| `NOT_SEATED`, `NOT_HOST`, `NOT_YOUR_TURN`, `ILLEGAL_PHASE`, `STALE`, `LIMIT_REACHED`, `INVALID_TRADE`, `INSUFFICIENT_FUNDS` | engine | **yes** | removed. `STALE` is never auto-retried. |
| `PAUSED` | engine | no | kept, re-sent with the same `cmdId` after the next `GameResumed` |
| `RETRY_LATER` | runtime while draining | no | kept, re-sent after the next `welcome` |
| `RATE_LIMITED` | per-seat token bucket (20/s, burst 40) | no | kept, re-sent after 1 s |
| `INTERNAL` | journal commit threw | no | kept, re-sent after 2 s, at most 3 times, then removed |
| `BAD_CMD` | `CmdMsg` failed zod, or `cmdId` already used by another seat | no | removed |

`TRANSIENT_ERRORS` and `RETRYABLE_ERRORS` in protocol encode this table.

---

## 2. REST

Base: the game server HTTP origin. All bodies JSON. Origin allowlist and per-IP rate limits as in Stage 0 (`ORIGIN` 403, `RATE_LIMITED` 429). Errors are `{error: RestErrorCode}`. Bad bodies are `400 BAD_REQUEST`. While draining every POST returns `503 RETRY_LATER`.

| Method, path | Body (schema) | Success | Errors | Limit |
|---|---|---|---|---|
| `POST /rooms` | `CreateRoomReq {nickname}` | `201 CreateRoomRes {code, gameId, seatToken, seat: 0}` | 503 `FULL` (live-room cap), 503 `NO_CODE` | 5/min/IP |
| `POST /rooms/:code/seats` | `JoinSeatReq {nickname}` | `201 JoinSeatRes {gameId, seatToken, seat}` | 404 `NO_ROOM`, 409 `GAME_STARTED`, 409 `ROOM_FULL` | 20/min/IP |
| `POST /rooms/:code/rejoin` | `RejoinReq {seatToken?, gameId?}` | `200 RejoinRes {code, gameId, status, seat?}` | 404 `NO_ROOM`, 401 `BAD_TOKEN` | 30/min/IP |
| `POST /rooms/:code/spectate` | none | `200 SpectateRes {gameId, ticket}` | 404 `NO_ROOM`, 409 `SPECTATORS_FULL` (advisory, 24 bound) | 20/min/IP |
| `GET /healthz` | | unchanged from Stage 0 | | |

Details:

- **Create:** generates `gameId` (`randomUUID()`), a code (Stage 0 `newRoomCode`, retry on the partial unique index up to 5 times), the RNG seed and the host seat token. In **one transaction**: `rooms` row (`status='lobby'`), `seats` row 0, journal seq 1 = system `AddPlayer{name}` with `PlayerJoined{seat: 0}` and the first `secret_delta_enc`. Then the runtime is registered and `ensureRoom` creates the Colyseus room (roomId = code).
- **Seats:** `ensureRoom(code)`, then `runtime.claimSeat(nickname)` runs **inside the room queue**: `decide(AddPlayer)`; on success one transaction writes the `seats` row and the journal row; then the `ev` is broadcast. Engine `ILLEGAL_PHASE` maps to 409 `GAME_STARTED`, `LIMIT_REACHED` to 409 `ROOM_FULL`.
- **Rejoin:** matches a room with this code and status `lobby | active | suspended`. If `gameId` is given and differs, 404 (the code was reused). If `seatToken` is given and is not a seat of that game, 401. Always runs `ensureRoom(code)` (loads the runtime with recovery, §7, and creates the Colyseus room).
- **Spectate:** `ensureRoom`, then issues a ticket (§12.3) valid 24 h.
- The client then calls `joinById(code, {})`. **[D]** Join options carry nothing: all auth is in `hello`, so tokens never go through matchmaking HTTP.
- **Recovery link:** `/r/CODE#k=<seatToken>`. The web app reads the fragment, calls `/rejoin {seatToken}`, gets `gameId` and `seat`, stores the token, and removes the fragment from the URL.

---

## 3. Toy engine (`@game/engine`)

`ENGINE_VERSION = 1`. Exports, all pure:

```ts
initialState(config: ToyConfig): GameState            // config: {gameId, turnMs, maxSeats, minPlayers}
initialSecret(): ServerSecret                         // {deck: []}
decide(state, secret, input: DecideInput, ctx: {now, rng: Rng}): DecideResult
  // input: {actor: Seat, cmd: Command} | {actor: 'system', cmd: SystemCommand}
  // → {ok: true, events, secret} | {ok: false, error: {code, msg}}
evolve(state, event): GameState                       // and fold(state, events)
legalActions(state, seat): Command[]                  // concrete, ready to send
projectFor(state, viewer: Seat | 'spectator'): GameState   // idempotent
redactFor(events, viewer): GameEvent[]                // send-time redaction
stateHash(projected): string                          // FNV-1a 64 over canonical JSON, 16 hex chars
nextTimer(state): {timerToken, dueAt} | null          // what the scheduler arms; null when paused
isHashCheckpoint(seq, events): boolean
createTestRng(seed): Rng                              // mulberry32; tests, bots, sim only
interface Rng { int(n: number): number }              // uniform in [0, n)
```

Guarantees the runtime relies on:

- `decide` never mutates inputs. It returns the **same `secret` object** when the secret did not change.
- An ok result for a **player** command always has at least one event. An ok result for a **system** command may have **zero events**: then nothing is journaled, no seq is used, nothing is sent.
- `evolve` never throws on unknown seats or trades and works on projected states.
- The secret never appears in `GameState`.

### 3.1 State (public unless noted)

`phase: 'lobby' | 'playing'`, `hostSeat` (always 0), `seats[]` (`{seat, name, connected, score, handSize}`), **`hands: Record<seatString, number[]>` (PRIVATE: projected states keep only the viewer's own entry)**, `round`, `activeSeat`, `stepId`, `rolled`, `lastRoll`, `timer: {timerToken, dueAt} | null`, `pause: {reason: 'host' | 'noHumans', since} | null`, `trades` (open only), `nextTradeNo`, `nextTimerNo`, `config`.

`ServerSecret = {deck: number[]}`: pre-drawn card values 1-9, server only. `Draw` pops; an empty deck is refilled with 20 values from `rng`. `Start` fills it.

### 3.2 Player commands (`Command`, also the zod `Command` in protocol)

Check order: seat exists (`NOT_SEATED`), then paused (`PAUSED`, except `Resume`), then per command:

| Command | Who | Rules | Events |
|---|---|---|---|
| `Start` | host | lobby, seats ≥ `minPlayers` | `GameStarted{seats}`, `TurnStarted{seat: 0, round: 1, stepId}`, `TimerArmed` |
| `Roll{stepId}` | active seat | playing, stepId matches (`STALE`), once per turn | `Rolled{seat, dice, total, throwSeed, stepId}` (score += total) |
| `EndTurn{stepId}` | active seat | playing, stepId matches | `TurnEnded{reason: 'manual'}`, `TurnStarted{next seat}`, `TimerArmed` |
| `Draw` | any seat | playing, `handSize < 5` (`LIMIT_REACHED`) | `CardDrawn{seat, card}` **private** |
| `ProposeTrade{to, offer, ask}` | any seat | playing, `to` is another **connected** seat, amounts 0-1000 not both 0, `offer ≤ score`, ≤ 10 open from this seat | `TradeProposed{trade}` (`id = "T<n>"`, `revision: 1`) |
| `AcceptTrade{tradeId, revision}` | `trade.to` | trade open and revision matches (`STALE`), both sides can pay | `TradeResolved{accepted}`, `ScoreChanged` ×2 |
| `RejectTrade{tradeId}` / `WithdrawTrade{tradeId}` | `to` / `from` | trade open (`STALE`) | `TradeResolved{rejected | withdrawn}` |
| `Pause` / `Resume` | host | playing; `Resume` only lifts a host pause | `GamePaused{reason: 'host', at}` / `GameResumed{deltaMs}` |

### 3.3 System commands (runtime only, never on the wire)

| Command | Issued when | Events (empty = ignored) |
|---|---|---|
| `AddPlayer{name}` | REST create / seats | `PlayerJoined{seat, name}`; errors `ILLEGAL_PHASE`, `LIMIT_REACHED` |
| `Timeout{timerToken}` | scheduler fires | Stale token, paused, or `now < dueAt`: none. Else `TurnEnded{timeout}`, `TurnStarted`, `TimerArmed` |
| `PlayerConnection{seat, connected}` | presence changes (§6.5) | `ConnectionChanged` (+ `TradeResolved{void}` for every open trade of that seat, on disconnect) |
| `RebaseTimers{deltaMs}` | restore (§7) | `TimersRebased{deltaMs}`; none if no timer or paused |
| `Suspend` / `Unsuspend` | no humans for 10 min / first human back | `GamePaused{noHumans}` / `GameResumed{deltaMs}` |

### 3.4 Redaction and private state

- The only private event is `CardDrawn`. `redactFor` sets `card: null` for everyone except the owner. Same seq, same event count for every viewer (no seq gaps).
- `projectFor(state, v)` keeps `hands[v]` only. Spectators get `hands: {}`. `handSize` is public.
- The client's local state is a projected state. Folding redacted events onto it equals `projectFor(server state, viewer)` (convergence test in `packages/engine/test/convergence.test.ts`).

### 3.5 Timer tokens

`timerToken = "t<nextTimerNo>"`, unique per game. `TimerArmed` sets `timer`; `TurnEnded` clears it; `GameResumed` and `TimersRebased` shift `dueAt`.

---

## 4. Hashing

`stateHash(x) = fnv1a64(canonicalJson(x))`. Canonical JSON: keys sorted with the default JS string sort, `undefined` dropped, arrays in order, non-finite numbers throw. FNV-1a 64 over the UTF-8 bytes. Output: 16 lower-case hex chars. No crypto: this detects divergence, it is not a security check.

---

## 5. Database (`@game/db`, migration `0000_stage1.sql`)

All times integer ms. `openDb` keeps WAL, `synchronous=FULL`, `busy_timeout=5000`, `foreign_keys=ON`.

| Table | Columns | Keys and checks |
|---|---|---|
| `rooms` | `game_id` PK, `code`, `status` (`lobby|active|suspended|finished|archived`), `host_seat`, `engine_version`, `protocol_version`, `config_json` (ToyConfig), `seed_commitment` (sha256 hex of seed), `seed_reveal`, `created_at`, `started_at`, `ended_at`, `updated_at` | unique `code` where `status != 'archived'`; `length(code) = 6`; status check |
| `seats` | `game_id` FK, `seat`, `player_id` (random UUID), `display_name`, `token_hash` (32-byte sha256 BLOB), `kind` (`human|bot`), `created_at`, `rotated_at` | PK (`game_id`, `seat`); unique (`game_id`, `player_id`); seat 0-11; hash length 32 |
| `journal` | `game_id` FK, `seq`, `cmd_id` (null for system), `actor` (`"0"`..`"11"` or `"system"`), `cmd_json` (the `DecideInput.cmd`), `events_json` (full, unredacted), `secret_delta_enc` (BLOB or null), `created_at` (= `ctx.now`) | PK (`game_id`, `seq`); unique (`game_id`, `cmd_id`) where not null; `seq >= 1`; `(actor = 'system') = (cmd_id is null)` |
| `rejected_cmds` | `game_id` FK, `cmd_id`, `actor`, `error_json` (`{code, msg}`), `created_at` | PK (`game_id`, `cmd_id`) |
| `snapshots` | `game_id` FK, `seq`, `state_json` (full server state), `secret_enc`, `public_hash`, `created_at` | PK (`game_id`, `seq`) |

**[D]** `secret_delta_enc` holds the **whole** sealed secret envelope (§12.2) after the command, not a diff. It is null when neither the engine secret nor the RNG counter changed. Seq 1 always has one. `game_results` and `outbox` are deferred to later stages.

Status changes: `lobby` → `active` in the same transaction as the journal row containing `GameStarted`; `active` → `suspended` with `GamePaused{noHumans}` and back with `GameResumed` after a suspend. `finished`/`archived` are unused in Stage 1.

---

## 6. RoomRuntime

### 6.1 Responsibilities

One `RoomRuntime` per loaded game. It owns: the single command queue, authoritative `state`, the secret envelope, `seq`, the ring buffer (`RING_SIZE` = 1000 entries `{seq, events (full), cause?}`), the per-seat dedupe LRU (`DEDUPE_LRU` = 256) and token buckets, seat binding and presence, the scheduler for the engine timer and local timers, catch-up, send-time redaction, per-viewer hashes, snapshots and draining. It never imports Colyseus.

### 6.2 Ports (`apps/server/src/runtime/ports.ts`)

```ts
interface MonotonicClock {
  mono(): number;            // performance.now() in prod; FakeClock in tests
  wall(): number;            // Date.now()
}
interface Scheduler {        // fires on the monotonic clock only
  at(monoMs: number, fn: () => void): TimerHandle;   // prod: setTimeout(fn, max(0, monoMs - clock.mono()))
  cancel(h: TimerHandle): void;
}
interface Conn {             // one socket; GameRoom wraps a Colyseus Client
  readonly id: string;       // Colyseus sessionId
  send<T extends keyof ServerPayloads>(type: T, msg: ServerPayloads[T]): void;  // welcome|ev|ack|pong|notice
  close(code: number): void; // client.leave(code)
}
interface Persistence {      // synchronous (better-sqlite3); each write is one transaction
  getRoom(gameId: string): RoomRow | null;
  getLiveRoomByCode(code: string): RoomRow | null;          // status lobby|active|suspended
  createRoom(room: NewRoomRow, seat: NewSeatRow, first: NewJournalRow): void;
  seats(gameId: string): SeatRow[];
  commit(row: NewJournalRow, extra?: { seat?: NewSeatRow; status?: RoomStatus }): void;
  reject(row: { gameId: string; cmdId: string; actor: string; errorJson: string; createdAt: number }): void;
  findAccepted(gameId: string, cmdId: string): { seq: number; actor: string } | null;
  findRejected(gameId: string, cmdId: string): { actor: string; errorJson: string } | null;
  journalFrom(gameId: string, fromSeq: number, limit: number): JournalRow[];  // ascending
  latestSnapshot(gameId: string): SnapshotRow | null;
  writeSnapshot(row: SnapshotRow, keep: number): void;      // inserts and prunes to `keep`
  setStatus(gameId: string, status: RoomStatus, now: number): void;
}
interface SecretBox { seal(plain: string, aad: string): Buffer; open(sealed: Buffer, aad: string): string }
interface RngFactory { (seedHex: string, counter: number): Rng & { readonly counter: number } }
interface RuntimeHooks { afterCommit?(seq: number): void }  // fault injection, tests only
```

`ServerPayloads` maps `welcome`, `ev`, `ack`, `pong`, `notice` to the protocol types.

### 6.3 Runtime API (called by GameRoom and REST)

```ts
RoomRuntime.create(deps, { gameId, code, hostName, config }): { runtime; seatToken }
RoomRuntime.restore(deps, gameId): RoomRuntime        // §7
open(conn)        // socket joined: unbound, hello timer starts
message(conn, type: string, raw: unknown)
drop(conn)        // Colyseus onDrop: conn unbound, may come back
reconnect(conn)   // Colyseus onReconnect: unbound until it sends hello again
leave(conn)       // Colyseus onLeave: gone
claimSeat(nickname): Promise<{ seat; seatToken }>     // throws a typed error mapping to 409s
seatForToken(token): number | null
issueTicket(): string
drain(etaSec): Promise<void>                           // §6.7
dispose()
// test helpers
debugState(): { state; seq; secret }; viewerHash(viewer): string
```

`deps = { persistence, clock, scheduler, secretBox, rngFactory, tickets, log, hooks?, limits? }`. `tickets` is a `TicketSigner {issue(gameId, expMs), verify(ticket, gameId, nowMs)}` (§12.3), so the runtime never sees the raw key.

### 6.4 Command pipeline (inside the queue, in order)

1. **Edge:** `CmdMsg` zod (fail: `ack BAD_CMD`, cmdId from raw if it is a string, cut to 64). The socket must be bound to a seat (spectator: close 4104; unbound: close 4104). Token bucket per **seat** (fail: `ack RATE_LIMITED`). Draining: `ack RETRY_LATER`.
2. **Dedupe:** LRU of this seat → `findAccepted` → `findRejected`. A hit re-sends the original ack (`{ok: true, seq}` or the stored error) and stops. If the hit belongs to **another actor**, `ack BAD_CMD` (not stored).
3. **Decide** with `ctx.now = roomNow()` and an rng from the envelope counter.
4. **Rejected:** if the code is not transient, `persistence.reject(...)` first, then ack. Transient: ack only. Never touches state.
5. **Accepted:** build the journal row (`seq = head + 1`, `created_at = now`, `secret_delta_enc` if the secret or counter changed, sealed with AAD `"<gameId>:<seq>"`). `persistence.commit(row, extra)`. If it throws: `ack INTERNAL`, state unchanged. Then `hooks.afterCommit?.(seq)`.
6. **Apply:** `state = fold(state, events)`, `head = seq`, envelope updated, ring push, LRU put.
7. **Broadcast** `ev` to every bound conn: `redactFor(events, viewer)`, `cause`, and `hash` when `isHashCheckpoint(seq, events)` (compute once per distinct viewer). Then **ack** the sender.
8. **Re-arm** the scheduler from `nextTimer(state)`. Write a snapshot if `seq % SNAPSHOT_EVERY == 0`.

System commands use steps 3, 5-8 with `actor 'system'`, `cmd_id null`, no ack. Zero events: nothing.

Invariant: nothing is sent and memory is not changed until the commit returned.

### 6.5 Seat binding and presence

- A seat is **live** when a conn is bound to it. Binding moves on supersede without a presence change.
- When a seat becomes live and `state.seats[seat].connected` is false: queue `PlayerConnection{seat, true}` now (and cancel any pending disconnect timer).
- When the bound conn drops or leaves and no other conn is bound to the seat: start a local timer of `DISCONNECT_GRACE_MS` (3 s); when it fires and the seat is still not live, queue `PlayerConnection{seat, false}`. **[D]** The grace stops SDK blips and tab handovers from voiding trades.
- No-humans: when the number of live seats becomes 0, start `NO_HUMANS_SUSPEND_MS` (10 min); on fire queue `Suspend`, set status `suspended`, send `notice{suspended}` to bound spectators. The first seat that becomes live while `pause.reason == 'noHumans'` queues `Unsuspend` (status `active`).
- Local timers (grace, hello, suspend) use the same `Scheduler` and are not journaled.

### 6.6 Ping

`pong{t0, serverNow: roomNow()}` immediately, outside the queue.

### 6.7 Drain (SIGTERM)

`drain(etaSec = 30)`: set draining (commands get `RETRY_LATER`, REST 503), cancel the engine timer (a deploy never auto-plays a turn), broadcast `notice{restarting, etaSec}`, write a snapshot at the head. Then the server's Colyseus graceful shutdown closes sockets (`4001`).

### 6.8 Fault injection

`hooks.afterCommit(seq)` is wired in `main.ts` only when `NODE_ENV=test` and `FAULT_KILL_AFTER_COMMIT_SEQ=<n>`: at `seq == n` it calls `process.kill(process.pid, 'SIGKILL')`. The commit is on disk, nothing was broadcast or acked.

---

## 7. Recovery (`RoomRuntime.restore`)

`ensureRoom(code)`: per-code mutex; if a runtime for the live `gameId` exists, reuse it; else `restore`, register, then `matchMaker.createRoom("game", {code, token})`. When a Colyseus room disposes (no clients and no held reconnections), its runtime is unloaded (timers stop, snapshot at the head); the next `ensureRoom` restores it, and step 10 rebases timers over that gap.

`restore(gameId)`:

1. `room = getRoom(gameId)`; `config = JSON.parse(room.config_json)`.
2. `snap = latestSnapshot(gameId)`. If present: parse `state_json`, require `state.engineVersion == ENGINE_VERSION` and `stateHash(projectFor(state, 'spectator')) == public_hash`, open `secret_enc` (AAD `"<gameId>:snap:<seq>"`). Any failure: log an error and ignore the snapshot.
3. No usable snapshot: `state = initialState(config)`, `envelope = null`, `from = 1`. Else `from = snap.seq + 1`.
4. Read journal rows `seq >= from` in pages, ascending. Seqs must be contiguous from `from`; a gap throws (rejoin answers 500).
5. For each row: `state = fold(state, JSON.parse(events_json))`; if `secret_delta_enc` is set, `envelope = open(it, "<gameId>:<seq>")`. **`decide` is never called.**
6. `envelope` null at the end: throw.
7. `head` = last seq; ring filled with the last `RING_SIZE` rows read (optional optimisation).
8. `lastActivityAt = max(last row created_at, snap.created_at, room.updated_at)`. Anchor the room clock (§9.1) at `max(clock.wall(), lastActivityAt)`.
9. Presence: every seat is unbound. For each seat with `connected == true`, start a local timer of `RESTORE_GRACE_MS` = 30 s **[D]**; if it is still not live when it fires, queue `PlayerConnection{false}`.
10. Queue `RebaseTimers{deltaMs: (now - lastActivityAt) + REBASE_GRACE_MS}` (15 s). The engine ignores it when there is no timer or the game is paused.
11. Arm the scheduler from `nextTimer(state)`; start the no-humans timer.

The restored state must deep-equal the state before the crash (RoomRuntime unit test).

---

## 8. Catch-up rules

A **catch-up** answers `hello` and `sync` with one `welcome`. `head` = current seq.

| Request | Answer |
|---|---|
| `hello` without `lastSeq`, or `lastSeq == 0` | snapshot |
| `lastSeq > head` | snapshot (client state is from a lost future, e.g. a restored backup) |
| `head - lastSeq > SNAPSHOT_THRESHOLD` (500) | snapshot |
| otherwise | `events` = batches `lastSeq+1 .. head` (empty when equal) |
| `sync{fromSeq: 0}` | snapshot |
| `sync{fromSeq}` | same as `hello` with `lastSeq = fromSeq - 1` |

- Snapshot = `projectFor(state, viewer)` at head. Batches come from the ring, else from `journalFrom` (parse `events_json`). Every batch is redacted with `redactFor` for this receiver at send time.
- `welcome.hash = stateHash(projectFor(state, viewer))` at head, always.
- `sync` rate: at most one answered per conn per `SYNC_MIN_INTERVAL_MS` (250 ms); requests inside the window are merged (lowest `fromSeq`) and answered when it ends (Stage 0 behaviour).
- A catch-up is built and sent synchronously inside the queue, so no `ev` can slip between the catch-up and the next live `ev`.
- **Client rule:** send `lastSeq` only if the local state was built for the same identity (same seat or spectator) and the same `ENGINE_VERSION`; otherwise omit it and take a snapshot.

---

## 9. Timers

### 9.1 Room clock

**[D]** `roomNow() = floor(anchorWall + (clock.mono() - anchorMono))`, anchored once when the runtime is created or restored (§7.8). It is monotonic by construction, so a wall-clock jump (NTP) never fires, skips or delays a timer while the process runs. Every `ctx.now`, `created_at`, `serverNow` and `dueAt` uses it.

### 9.2 Scheduler

One engine timer per room: after every apply, cancel and re-arm from `nextTimer(state)` at `monoDue = clock.mono() + (dueAt - roomNow())`. On fire, queue `Timeout{timerToken}`. The engine ignores a stale token, a paused game or `now < dueAt`; the runtime then re-arms from the current state. A stalled event loop delays a timeout, never skips one.

### 9.3 Pause, resume, suspend

`Pause` / `Suspend` set `pause`; `nextTimer` returns null, so the scheduler is disarmed. `Resume` / `Unsuspend` emit `GameResumed{deltaMs = now - pause.since}`, which shifts `dueAt`. While paused, player commands get `PAUSED` (transient).

### 9.4 Restart rebase

§7 step 10. `deltaMs = downtime + 15 s`, journaled, so replays see it. Downtime starts at the last durable write: a journal row, a snapshot (also written on every unload) or the room heartbeat (`rooms.updated_at`, refreshed every 5 s while a turn timer runs). A timer that fell due during the downtime fires `15 s` after the restore at the earliest. While paused the rebase is a no-op, because `GameResumed` already counts the paused (and down) time.

### 9.5 Client countdowns

`serverNow()` = `Date.now() + offset`, where `offset = serverNow - (t0 + rtt / 2)` from the sample with the smallest RTT among the last `CLOCK_SAMPLES` (8) pongs. Display only.

---

## 10. Supersede and tab handover

### 10.1 Server (one live socket per seat)

Per seat the runtime keeps `current: {connId, clientId} | null` and `superseded: Set<clientId>` (memory only, max 16).

On a valid player `hello` from `conn` with `clientId`:

1. If `clientId ∈ superseded` and not `takeover`: send `notice{superseded}`, close `4100`. Stop.
2. If `current` exists and `current.connId != conn.id`:
   - same `clientId` (the same tab reconnecting): unbind the old conn silently (close it with `4108` if still open; a live client treats `4108` like `4100`, see ADR 0003 review fixes).
   - different `clientId`: send `notice{superseded}` to the old conn if open, close it with `4100`, tell GameRoom to reject its held reconnection, add the old `clientId` to `superseded`.
3. If `takeover`, remove this `clientId` from `superseded`.
4. Bind: `current = {conn.id, clientId}`.

After a server restart the `superseded` set is empty; two tabs that both auto-rejoin settle by "last hello wins", and the loser stops because it got `4100`.

### 10.2 Client (same browser, `BroadcastChannel`)

- Channel `pg:seat:<gameId>:<seat>`. Messages: `{t: 'claim', clientId}` and `{t: 'yield', clientId, seq, outbox: CmdMsg[]}`.
- A tab about to connect for a seat posts `claim` and waits up to `HANDOVER_WAIT_MS` (300 ms) for `yield`, then connects either way (the server rule is the backstop).
- A live tab that receives `claim` from another `clientId`: stops its resend timer, leaves the room consented (`4000`, no auto-reconnect), sets status `superseded`, and posts `yield` with its unacked outbox. The new tab adds those commands to its outbox (same `cmdId`s) and re-sends them after its `welcome`.
- "Play here" in a superseded tab: post `claim`, then connect with `hello{takeover: true}`.
- A superseded tab ignores visibility, `online` and `pageshow` events.

---

## 11. Per-viewer hash

- Viewer = `you.seat` or `'spectator'`. `hash = stateHash(projectFor(state, viewer))`.
- Sent in every `welcome`, and in `ev` when `isHashCheckpoint(seq, events)` (every 25 seqs, and on every batch with `TurnStarted`).
- Client after applying: `stateHash(projectFor(local, viewer)) != hash` → `sync{fromSeq: 0}` and report. `ColyseusTransport({strictHash: true})` (dev, CI, tests) also throws through `onError`, so a test fails.
- Server computes at most one hash per distinct viewer per checkpoint.

---

## 12. Secrets and tokens

### 12.1 HMAC RNG (`apps/server/src/crypto/hmacRng.ts`)

Seed: 32 bytes from `randomBytes`, stored as hex in the envelope; `rooms.seed_commitment = sha256(seed bytes)` hex. `int(n)`: repeat `block = HMAC-SHA256(key = seed, msg = counter as 8-byte big-endian)`, `counter++`, `u = first 4 bytes big-endian`, until `u < floor(2^32 / n) * n`; return `u % n`. One block per draw. On a rejected command the counter advance is discarded.

### 12.2 Secret envelope and encryption (`secretBox.ts`)

Envelope JSON: `{v: 1, rng: {seed, counter}, engine: ServerSecret}`. Sealed with AES-256-GCM: `byte 0x01 | 12-byte IV | ciphertext | 16-byte tag`, AAD `"<gameId>:<seq>"` for journal rows and `"<gameId>:snap:<seq>"` for snapshots. Key: `GAME_SECRET_KEY` (base64, 32 bytes). **[D]** Production refuses to start without it. Outside production, if unset, the server creates `<dataDir>/secret.key` (mode 0600) once and reuses it. Tests pass a fixed key in config. Keys never go in the repo.

### 12.3 Seat tokens and spectator tickets (`tokens.ts`)

- Seat token: 16 random bytes, base64url without padding (22 chars, `SeatToken` schema). Stored as `sha256(token)` (32 bytes). Verify with `timingSafeEqual` against each seat hash of that game.
- **[D]** Spectator ticket: `v1.<base64url(JSON {gid, exp, jti})>.<base64url(HMAC-SHA256(k_ticket, first two parts))>`, `exp` = now + 24 h. `k_ticket = HMAC-SHA256(GAME_SECRET_KEY, "spectator-ticket")`. No `jose` dependency in Stage 1.

---

## 13. sync-client contract (`@game/sync-client`)

```ts
type Status = 'connecting' | 'syncing' | 'live' | 'reconnecting' | 'superseded' | 'closed';
interface GameTransport {
  readonly status: Status;
  readonly seq: number;
  readonly state: GameState | null;      // projected for `you`
  readonly you: You | null;
  send(cmd: Command): { cmdId: string; ack: Promise<AckMsg> };   // throws OutboxFullError at 100
  onState(cb: (s: GameState, info: { seq: number; events: GameEvent[] | null; snapshot: boolean }) => void): Unsub;
  onStatus(cb: (s: Status) => void): Unsub;
  onNotice(cb: (n: NoticeMsg) => void): Unsub;
  onError(cb: (e: Error) => void): Unsub;  // hash mismatch in strict mode, protocol bugs
  serverNow(): number;
  sync(fromSeq: number): void;
  takeover(): Promise<void>;
  close(): Promise<void>;
}
ColyseusTransport.connect({ api, rt, code, seatToken? | spectatorTicket?, clientId?, storage?, strictHash?, bc? }): Promise<ColyseusTransport>
```

Rules (from Stage 0, updated):

- Connect: `POST /rejoin` (gives `gameId` and `seat`, which name the handover channel), `claim` handover (§10.2, players), `joinById(code, {})`, `hello`, wait for `welcome`. `credentials = "omit"`, `minUptime = 0`, `maxRetries = 30`, `maxEnqueuedMessages = 0` (ADR 0001).
- After **every** open (including SDK `onReconnect`): send `hello` with `lastSeq` (if allowed, §8). Re-send the outbox only after the `welcome` is applied, paced at 10 per 500 ms.
- `ev`: `seq <= last` drop; `== last + 1` apply (+ drain buffer); `> last + 1` buffer and `sync{fromSeq: last + 1}`; one sync in flight, `SYNC_TIMEOUT_MS` (3 s) retry.
- Ack handling per §1.5.
- Ping every 5 s; clock offset §9.5.
- Visibility: on `visibilitychange` (visible), `pageshow`, `online`: if `superseded` do nothing; socket dead → reconnect path; else `sync{fromSeq: seq + 1}`.
- Close codes per §1.4.
- Storage keys: `localStorage["pg:seat:<gameId>"] = seatToken`, `localStorage["pg:code:<code>"] = gameId`, `sessionStorage["pg:clientId"] = clientId`. `storage` and `bc` are injectable for Node tests.

---

## 14. Test scenarios

### 14.1 Network: sync core (plan §11, Stage 1 exit criteria)

Harness: real server in-process on a random port (`apps/server/test/harness.ts`), 12 testkit bots on `ColyseusTransport` with `strictHash: true`, and 2 spectators, unless stated. Scenario 3-5 use a child-process server (`spawnServer` in the harness: `node --import tsx src/main.ts`) with a fixed `GAME_SECRET_KEY` and `DATA_DIR`; they check the clients against the state rebuilt from the journal on disk (`journalState`). All scenarios live in `apps/server/test/sync-core.test.ts`. Tests raise the per-IP REST limits with `REST_LIMIT_SCALE` (14 viewers share one IP); the limits test uses the real ones. S5 sets `TURN_MS=2000`.

| # | Scenario | File | Test name |
|---|---|---|---|
| 1 | One `cmdId` sent 50 times has exactly one effect | `apps/server/test/sync-core.test.ts` | `"S1 dedupe: one cmdId sent 50 times has exactly one effect"` |
| 2 | Seq gaps resync (dropped `ev`s; also a gap over 500 gives a snapshot) | `sync-core.test.ts` | `"S2 seq gap: missing ev batches are fetched with sync"`, `"S2b large gap: more than 500 missing seqs gives a snapshot"` |
| 3 | `kill -9` between journal commit and broadcast loses nothing and doubles nothing | `sync-core.test.ts` | `"S3 kill -9 after commit: nothing lost, nothing doubled"` |
| 4 | A rejected command re-sent after restart stays rejected | `sync-core.test.ts` | `"S4 rejected command re-sent after restart stays rejected"` |
| 5 | A timer that falls due during the restart is rebased | `sync-core.test.ts` | `"S5 timer due during restart is rebased, not fired at once"` |
| 6 | Two tabs on one seat: the older is superseded and does not reconnect | `sync-core.test.ts` | `"S6 supersede: second tab wins, first gets 4100 and stays down"`, `"S6b same browser: BroadcastChannel handover passes the outbox and the old tab stays down"` |
| 7 | A spectator sending `cmd` is disconnected | `sync-core.test.ts` | `"S7 spectator cmd closes the socket with 4104"` |
| 8 | All 14 viewer hashes equal the server's once the room is quiet | `sync-core.test.ts` | `"S8 hashes: 12 players and 2 spectators match the server when quiet"` |

Supporting network tests (same file): `"drain: restarting notice, clients rejoin and resend"`, `"a cut socket reconnects through the SDK, says hello again and catches up"`, `"REST create, seat, rejoin, spectate (sync-client RestClient)"`, `"recovery link round-trip restores the seat in a fresh browser"`, `"rate limit answers RATE_LIMITED without disconnecting; REST per-IP limits still apply"`, `"protocol mismatch gets a notice and 4101; no hello closes with 4106"`, `"private card never reaches other viewers"`. `RETRY_LATER` while draining is covered by the runtime unit tests (the drain window is too short to hit over the network). `server.test.ts` keeps the REST, adapter and hardening tests.

### 14.2 RoomRuntime unit tests (fake clock, fake scheduler, `MemoryPersistence`)

Directory `apps/server/test/runtime/`. Names:

- `"timer fires Timeout at dueAt; a stale token does nothing"`
- `"a wall-clock jump does not fire or delay a timer"`
- `"accepted and rejected retries are idempotent across a restart"`
- `"transient errors are not stored"`
- `"disconnect after grace voids trades; a quick reconnect does not"`
- `"pause freezes and resume shifts the timer"`
- `"no humans for 10 min suspends; first player back resumes"`
- `"restore equals the pre-crash state"`
- `"restore rebases timers by downtime + 15 s"`
- `"catch-up: ring, journal, and snapshot over 500"`
- `"broadcast is redacted per viewer and acks follow the ev"`
- `"commit failure acks INTERNAL and leaves state unchanged"`
- `"supersede rules: new clientId wins, superseded clientId refused, takeover allowed"`

### 14.3 Client unit tests (`packages/sync-client/test/`)

`"ev ordering: drop duplicates, buffer gaps, one sync in flight"`, `"outbox resend after welcome, same cmdIds, paced"`, `"no reconnect on 41xx"`, `"BroadcastChannel handover passes the outbox"`, `"clock offset uses the min-RTT sample"`, `"hash mismatch triggers sync 0 and onError in strict mode"`.

### 14.4 Engine (done, `packages/engine/test/`)

Determinism, stale timer ignored, `projectFor` idempotent, convergence oracle over 40 seeds × 300 random inputs, FNV vectors.

---

## 15. Decisions made here

1. `welcome` answers both `hello` and `sync`; it always brings the client to the head. No `syncReply`, no paging: catch-ups over 500 seqs are snapshots.
2. Protocol v2 accepts only v2 (v1 had no game). `engineVersion` must equal `ENGINE_VERSION`.
3. All auth is in `hello`; join options are empty. A `hello` is sent after every socket open.
4. Close codes 4100-4107 (§1.4); the client never auto-reconnects on 41xx.
5. Supersede by `clientId` with a server-side superseded set; `takeover: true` for "Play here".
6. Disconnects are journaled only after a 3 s grace (30 s after a restore).
7. Room clock = anchored wall + monotonic elapsed; immune to NTP jumps within a process.
8. `secret_delta_enc` stores the full sealed envelope (engine secret + RNG counter); AAD binds it to `(gameId, seq)`.
9. Rate limiting is a per-seat token bucket answering `RATE_LIMITED`; no disconnect except the Colyseus 60/s backstop.
10. Spectator tickets are HMAC tokens, not JWTs, in Stage 1.
11. Transient errors (`PAUSED`, `RETRY_LATER`, `RATE_LIMITED`, `INTERNAL`, `BAD_CMD`) are never stored.
12. The toy engine's identity is the seat number; host is always seat 0; host migration, kick, reconnect-timer removal and AFK strikes are Stage 2.
13. Drain cancels the engine timer, so a deploy never auto-plays a turn.
14. Snapshots every 50 seqs, at every turn end (`TurnEnded`), on drain and when the runtime is unloaded; keep the last 3.
