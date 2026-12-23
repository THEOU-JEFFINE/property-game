# Infrastructure Plan

**Project:** an original online property-trading board game for 2–12 friends.
**Working title:** TBD. The package scope `@game/*` is a placeholder.
**Stage:** infrastructure and architecture only. Implementation starts at Stage 0 below.
**Date:** 2026-12-22. Versions were re-checked against the npm registry, nodejs.org, the Fly.io pricing page and the Vercel docs on this date.
**Revised:** 2026-12-23 with the product decisions below. **Hosting changed** to a home PC + Cloudflare Tunnel: see [ADR 0002](adr/0002-home-hosting.md), which overrides decision 6 and §10 where they differ. Where older text in this document disagrees with them, these decisions win.

## Product decisions (2026-12-23)

| # | Question | Decision | What it changes |
|---|---|---|---|
| D1 | How a game ends | **Last player standing**, for every player count. Timed and round-limited endings stay as optional house rules, off by default. | `end.mode = 'lastStanding'` in every preset. The 15-rounds-or-90-minutes default is gone. Game length is controlled by the economy (rent, building shortage, boost die) and by turn timers, and the balance gate measures it (§5.4). |
| D2 | Disconnected or idle players | **No bots play anyone's seat.** A disconnected player gets a visible **reconnect timer** (default 3 min, host can set 1–10 min before start). Coming back in time restores the seat. When the timer runs out, the player is **removed**: they go bankrupt to the bank and can only watch. | Bot takeover is removed from the server and the rules engine. `@game/bots` stays only for the simulator and tests. Details in §6.7. |
| D3 | Where the players are | **Spread across the globe.** | **Updated 2026-12-23 (ADR 0002):** the server runs on a friend's home PC in India, behind Cloudflare Tunnel. Expect about 10–50 ms in India, 120–180 ms to Europe and 200–300 ms to the Americas: fine for a turn-based game. Fly.io (`iad`) stays as a fallback. |
| D4 | Theme and working title | **Decided in Stage 6.** | No change. |
| D5 | Repository | **Public.** | GitHub Actions is free for public repos on standard runners, so the nightly 10k-game sim runs every night. Secrets never go in the repo (§12). A license needs choosing in Stage 0. |

**Rules for a disconnected or removed player (D2):**

- **The game does not wait for them.** While they are away, their timers keep running. On their turn the server auto-rolls, declines purchases (the property goes to auction), passes in auctions and ends the turn. They earn rent as normal.
- **Debts are paused, not settled.** If they owe money, the debt deadline freezes until they return or are removed. Nothing is sold automatically while they are offline.
- **Trades are blocked.** Open trades with them become void, and nobody can propose a new trade to an offline player.
- **Coming back:** the seat is restored at the next command boundary, and they get a "While you were away" summary.
- **Removal** happens when the timer runs out, or when the host kicks them. It counts as bankruptcy to the bank: buildings go back to stock, properties go back to the bank unowned, and their cash leaves the game. Their status becomes `left`, and they can keep watching as a spectator.
- **Idle but connected:** the same auto-actions apply when a deadline passes. After 3 auto-actions in a row the player gets an "Are you still there?" prompt and the same reconnect timer starts. Any action cancels it.

> **Originality rule (applies everywhere).** The game uses classic property-trading mechanics: dice, buying, rent, color sets, buildings, auctions, mortgages, trades, a jail space, card decks and bankruptcy. Mechanics are not protected, but names, text and look are. So none of the following is used: the trademarked game name, its street or space names, its card text, its mascot, its token designs, its visual style, or names taken from specific editions (for example the name of the extra die). Code, UI and docs use generic terms: START, holding cell, deck A/B, release pass, transit, utility, boost die. A CI denylist check enforces this (§12).

---

## Proposal scoring (how this plan was chosen)

Three proposals were reviewed:

- **MVP:** simplest thing that works.
- **SYNC:** built around sync correctness.
- **FUTURE:** built around extensibility.

| Criterion | MVP | SYNC | FUTURE |
|---|---|---|---|
| **Sync correctness** | **7**: single authority, seq and gap resync, and per-command SQLite append. Its "flush then broadcast" is implicit, and it says nothing about tab-hidden or superseded sessions. | **10**: save to disk before broadcasting, a client outbox, per-viewer hashes, stand-in events so private data never leaves a fake seq gap, timer rebase after restart, and coverage of every reconnect case. | **7**: correct event stream and hashes. But it batches DB writes asynchronously (up to 250 ms can be lost), and its recovery section contradicts itself (replay through `decide` versus fold with `evolve`). |
| **Simplicity / ops cost** | **10**: two services, one SQLite file, no Turbo, about 6 packages, about $5/month. | **7**: same hosting as MVP, plus Litestream, a chaos proxy and a REST layer. More to run, all of it justified. | **5**: about 18 packages, Storybook, Neon from day one, join-ticket JWT minted by Next, and Renovate. Heavy for a friends' game. |
| **Readiness for 3D / design work** | **7**: has a `BoardView` contract, the dice relabel approach and dynamic import, but the contract is thin. | **7**: `render-contract` package, a queue that jumps to current state, and DOM overlays. The contract is not specified in detail. | **10**: `BoardViewProps` plus `AnimationDirector`, a designer-tunable timing table, theme manifests, CSS design tokens, Storybook driven by event logs, `LocalTransport`/`ReplayTransport`, and asset budgets in CI. |
| **Testability** | **8**: unit and property tests, sim, 12 in-process clients, chaos variant, Playwright. | **10**: exact test scenarios including `kill -9` between journal write and broadcast, a chaos-proxy soak, and a client/server convergence oracle. | **9**: test pyramid, golden replays, sim drift gate in CI, testkit. The `RoomRuntime` fake clock is a great seam. |
| **Roadmap clarity** | **9**: stages with time estimates and exit criteria, plus "when to add each deferred piece". | **8**: "prove sync with a toy game first" is an excellent de-risking order. Some stages lack exit criteria. | **8**: detailed and well sequenced. Its exit criteria are the most measurable (median game length, stalemate rate). It adds a lot of stages. |
| **Total** | **41** | **42** | **39** |

**Winner: SYNC as the base.** The user's one hard requirement beyond the stack is "everything should be synced very well", and SYNC is the only proposal that treats sync as something you prove.

What was grafted in from the other two:

- **From MVP:** lean ops (one Fly machine, SQLite, no Redis or Postgres in v1), "when to add each deferred piece", and the lower package count.
- **From FUTURE:**
  - the `GameTransport` / `RoomRuntime` seams, the `BoardViewProps` + `AnimationDirector` contract and the timing table
  - content and themes as data, Storybook fed by event logs, and `LocalTransport` / `ReplayTransport`
  - the sim drift gate in CI and the measurable balance exit criteria
  - encryption at rest for the server secret

---

## 1. Summary and key decisions

| # | Decision | Choice | Why | Alternative considered |
|---|---|---|---|---|
| 1 | Game authority | One **Colyseus 0.18** room per game: one process, one thread, one action queue | Only one writer exists, so actions have a total order. Colyseus also gives seat holding (`allowReconnection` in `onDrop`), matchmaking, an auto-reconnecting SDK and an inspector. | PartyServer on Durable Objects: $0 and survives restarts, but you hand-build sync and rejoin and are tied to the Workers runtime. This is the documented escape hatch. |
| 2 | State sync model | **One numbered event stream** `{seq, events[]}` that clients fold with the shared `evolve()`. **No Colyseus Schema for anything game-relevant.** | Colyseus sends messages immediately but sends Schema patches on a timer (`patchRate`). Two streams can arrive out of step ("state says I own it" before "auction ended"). One stream gives replays, catch-up and the animation feed in one mechanism. | Mirror engine state into Schema (MVP's fallback if the spike fails). Rejected as the default: two state models, and a 63-field limit per class. |
| 3 | Rules engine | Pure TypeScript `@game/engine`: `decide` / `evolve` / `legalActions` / `projectFor` / `stateHash`. No dependencies, no I/O, no clock, no `Math.random`. | Deterministic, testable without a network, and shared by server, client, bots, replays and Storybook. | XState in the engine (client UI flows only). boardgame.io: no release since 2022. |
| 4 | Durability | **SQLite (WAL, `synchronous=FULL`) on a Fly volume. The journal row (accepted) or `rejected_cmds` row (rejected) is committed before broadcast or ack.** | Nobody ever sees an action or a rejection that is not on disk, so retries stay idempotent across restarts. A local commit takes well under 1 ms. | FUTURE's async batched writes to Neon: up to 250 ms lost, and a network dependency on the hot path. Rejected. |
| 5 | Randomness | **Deterministic CSPRNG:** HMAC-SHA256(seed, counter), seed from `crypto.randomBytes`. Results are recorded in events. `sha256(seed‖salt)` is committed at start and revealed at the end. | Unpredictable (unlike xoroshiro), and you can still prove fairness after the game. Recovery never needs RNG state, because results are already in the events. | pure-rand xoroshiro128+: predictable if someone reconstructs its state from observed rolls; kept for bots and tests only. Plain `crypto.randomInt`: no fairness proof. See the contradictions note in §5. |
| 6 | Hosting | Next.js 16.5 on **Vercel Hobby**. Game server on **one always-on Fly.io machine, shared-cpu-1x / 512 MB** ($3.69/month list price) with a 1 GB volume. A separate small **staging** Fly app for previews and soak tests. | Node/Colyseus runs one thread, so a second shared vCPU adds almost nothing. Fly's Free plan (with a card) covers $5 of usage a month, so prod plus staging costs about $0–2/month. One prod machine means one in-memory room owner, no Redis and no sticky-routing problems. | Railway Hobby (second choice), Colyseus Cloud ($15/mo), a VPS (you handle TLS and patching), Vercel WebSockets (connections close at the function's maximum duration on every plan, and a room's clients can land on different instances, so there is no single owner). |
| 7 | Backups | **Litestream 0.5.x to Tigris/S3**, run as the container entrypoint, plus daily Fly volume snapshots | About 1 s of data at risk if the volume is lost. Restore to a new host is a manual runbook (RTO about 15 min). | Volume snapshots only (up to 24 h of data at risk). |
| 8 | Identity | **Guests only in v1.** Room code plus a 128-bit seat token in `localStorage`, keyed by `gameId`. Only its SHA-256 hash is stored. Each player also gets a personal recovery link, and the host can reissue a seat link. | No accounts or PII friction for a friends' game, and a lost phone browser does not cost anyone their seat. | Better Auth plus Neon later (Stage 8). Clerk (managed). |
| 9 | Renderer | `BoardView` contract with two implementations: **Board2D** (DOM/SVG) first, **Board3D** (R3F 9 + drei 10 + three 0.188 on WebGL, Rapier dice) later | 3D slots in with no netcode or engine changes, and Board2D stays as the fallback and accessible view. | Babylon.js 9 (imperative and less React-friendly; reserve option). PlayCanvas. Phaser (2D only). |
| 10 | 12-player scaling | 60-space board preset, boost die, strict timers (45 s turn budget), parallel trading and building with asset locks, reconnect timer then removal (no bot takeover), **last player standing** (D1), all tuned by a 10k-game bot simulator with a human-time model | A 40-space board gives 12 players about 2.3 properties each, so the game stalls and runs for hours. | Keep the classic board and accept long games. |
| 11 | Monorepo | pnpm 11 workspaces plus Turborepo 2.11 | One config file gives `pnpm dev` (web and server together) and a CI cache. | pnpm `-r` only (MVP). Fine too, but there are 13 packages, 3 apps and 3 tools here. |
| 12 | Preconditions on commands | **Scoped preconditions** (`stepId`, `auctionId` + amount, `tradeId` + `revision`, `debtId`), not a global `expectedVersion` | With parallel trading, a global version changes constantly, so "Buy" would be rejected as STALE for no reason. A scoped token only rejects when the thing you were deciding about actually changed. | Global `expectedVersion` (all three proposals). It stays optional and is used only for debugging. |

---

## 2. Architecture diagram

```mermaid
flowchart LR
  subgraph Browser["Browser - up to 12 players plus spectators"]
    UI["DOM UI: lobby, HUD, trade, auction, debt, chat<br/>@game/ui"]
    SC["SyncClient<br/>outbox, seq tracking, hash check, clock offset,<br/>BroadcastChannel tab handover"]
    STORE["Logical store - zustand<br/>state = fold evolve over events"]
    PQ["Presentation queue<br/>events to animation steps, can snap"]
    BV["BoardView contract"]
    B2D["Board2D - DOM/SVG"]
    B3D["Board3D - R3F, Stage 7<br/>next/dynamic ssr:false"]
    UI -- "intents" --> SC
    SC -- "ordered events / snapshots" --> STORE
    STORE --> UI
    STORE --> PQ --> BV
    BV --> B2D
    BV -.-> B3D
  end

  subgraph Vercel["Vercel Hobby"]
    WEB["apps/web - Next.js 16.5<br/>landing, room shell, replay viewer"]
  end

  subgraph Fly["Fly.io prod - 1 always-on machine + 1 GB volume"]
    REST["HTTP: POST /rooms, /rooms/:code/seats,<br/>/rooms/:code/rejoin, /healthz, /admin/*"]
    COL["Colyseus 0.18<br/>GameRoom = thin adapter"]
    RT["RoomRuntime<br/>action queue, seq, ring buffer, monotonic scheduler"]
    ENG["@game/engine<br/>decide / evolve / projectFor / stateHash"]
    DB[("SQLite WAL<br/>rooms, seats, journal, rejected_cmds, snapshots")]
    REST --> COL --> RT --> ENG
    RT -- "1: commit journal or rejection row" --> DB
    RT -- "2: broadcast + ack" --> COL
  end

  STG["Fly.io staging app<br/>previews, chaos soak"]
  LS[("Tigris/S3<br/>Litestream replica")]
  NEON[("Neon Postgres<br/>accounts and history - Stage 8, optional")]

  Browser -- "HTTPS pages" --> WEB
  SC -- "HTTPS create / seat / rejoin" --> REST
  SC == "WSS: all gameplay" ==> COL
  WEB -. "preview deployments connect to" .-> STG
  DB -. "continuous (litestream -exec)" .-> LS
  DB -. "outbox export on game end" .-> NEON
```

**Action lifecycle**

```mermaid
sequenceDiagram
  participant C as Client (SyncClient)
  participant R as RoomRuntime (single queue)
  participant E as Engine
  participant D as SQLite
  participant A as All clients
  C->>R: cmd {cmdId, pre, body}  (added to outbox)
  R->>R: zod shape, 8 KB cap, rate limit, seat binding
  R->>R: dedupe cmdId (LRU, then journal / rejected_cmds)
  R->>R: check scoped precondition, else reject STALE
  R->>E: decide(state, secret, cmd, {now, rng})
  E-->>R: events + secretNext, or RuleError
  alt accepted
    R->>D: INSERT journal row (synchronous=FULL)
    R->>R: state = fold(evolve, events); seq++
    R->>A: ev {seq, events redacted per viewer at send time, hash?}
    R-->>C: ack {cmdId, ok, seq}  (removed from outbox)
  else rejected
    R->>D: INSERT rejected_cmds row
    R-->>C: ack {cmdId, ok:false, error}  (removed from outbox)
  end
```

---

## 3. Tech stack with versions

These were checked against the npm registry on 2026-12-22. Pin exact versions in the lockfile. Items marked **(verify)** could not be confirmed from a primary source; settle them in Stage 0.

| Layer | Choice | Version | Notes |
|---|---|---|---|
| Runtime | Node.js **26 LTS** ("Lithium", LTS since 26.13.0 in Oct 2026) | 26.15.x | Same version in `.nvmrc`, the Dockerfile and CI. Node 24 is in maintenance. Stage 0 only confirms that better-sqlite3 has a prebuilt binary for Node 26 and that Colyseus 0.18 runs on it |
| Package manager | pnpm | 11.x, pinned with the `packageManager` field | Not pnpm 12 (new Rust port) |
| Monorepo | Turborepo | 2.11.x | |
| Language | TypeScript | 7.1.2 | TS 7.0 shipped without a stable programmatic API, and typescript-eslint and `next build`'s type check depend on that API. Stage 0 checks both against 7.1.2. If either fails: TS 6.x for tooling and TS 7 `tsc` only for `pnpm typecheck`. The result goes in the ADR **(verify)** |
| Web | next / react / react-dom | 16.5.3 / 19.3.1 / 19.3.1 | Next 16.5 accepts any React 19. **No React pin now.** R3F 9.8.2 declares `react >=19 <19.4`, which only matters at Stage 7. Re-check then with `npm view @react-three/fiber peerDependencies` |
| Realtime server | colyseus | 0.18.12 | "Last release before 1.0", so keep it behind adapters |
| Realtime client | @colyseus/sdk | 0.18.10 | Wrapped by `@game/sync-client` |
| Colyseus schema | @colyseus/schema | 5.0.53 | Installed as a peer only; not used for game state |
| Colyseus extras | @colyseus/database, @colyseus/admin | 0.18.8 | **Not used in v1.** Our journal needs control over `synchronous=FULL`, commit-before-broadcast and encrypted columns. We keep our own Drizzle schema and admin endpoints. Re-evaluate `@colyseus/admin` in Stage 5 |
| Validation | zod | 4.6.7 | `zod/mini` in the client bundle |
| IDs | uuid | 14.0.3 | v7 for `cmdId`, trades, auctions and debts |
| RNG | `node:crypto` HMAC-DRBG (server); pure-rand 8.4.2 (bots, tests, cosmetic) | n/a / 8.4.2 | See decision 5 |
| Client state | zustand | 5.1.1 | Logical store plus visual store |
| Client UI flows | xstate / @xstate/store | 5.33.5 / 4.3.0 | Trade builder and camera director only. Never in the engine |
| DB / ORM | drizzle-orm + better-sqlite3; drizzle-kit (dev only) | 0.45.4 (not the 1.0 RC) / 13.2.0 | Migrations run at boot with `drizzle-orm`'s migrator. The same schema can move to Postgres |
| Backup | Litestream | 0.5.21 (pinned binary in the Dockerfile) | 0.5 changed the replica format. Do not mix with 0.3 replicas |
| Tokens | jose | 6.3.1 | Spectator and admin JWTs only |
| Logging / errors | pino; @sentry/nextjs, @sentry/node | 10.4.0; 11.29.0 | Sentry Developer free tier |
| Tests | vitest / fast-check / @playwright/test | 5.1.2 / 5.0.1 / 1.66.x | |
| 3D (Stage 7) | three / @react-three/fiber / @react-three/drei / @react-three/rapier | 0.188.0 / 9.8.2 / 10.7.9 / 2.2.0 | WebGL renderer. No WebGPU or R3F v10 beta yet |
| Dice physics (Stage 7) | @dimforge/rapier3d-deterministic-compat | 0.21.0 | Cross-platform deterministic build for the off-screen dice sim (§9.4) |
| 3D assets | @gltf-transform/cli; r3f-perf (dev) | 4.5.1; 7.2.3 | meshopt plus KTX2 |
| Later | better-auth plus Neon Free | 1.7.31 | Optional accounts, Stage 8 |

**Rejected for the sync layer:**
- **boardgame.io** (0.50.2, last release Nov 2022)
- **Liveblocks** (free plan caps a room at 10 connections, and it is not authoritative)
- **Supabase Realtime / Firebase** (not authoritative)
- **Vercel WebSockets** (available on all plans, but each connection closes at the function's maximum duration, and clients in one room can land on different instances, so there is no single owner without an external store)
- **cannon-es** (dead)
- **Phaser** (no path to 3D)

**Where the research disagreed, and how it was resolved:**
- **Vitest:** the hosting research says 4.1.x; the npm registry shows 5.1.2. **Use 5.1.2.**
- **Fly machine size:** the earlier choice of "shared-cpu-2x / 512 MB" is not a listed Fly size, and a second vCPU does not help a single-threaded process. **Use shared-cpu-1x / 512 MB ($3.69/month list).** 256 MB ($2.19) is the fallback and the staging size.
- **Reconnection token storage:** **use both, for different tokens.** The Colyseus `reconnectionToken` goes in `sessionStorage`. Our seat token goes in `localStorage`, keyed by `gameId`, so it survives the tab closing (see §6 and §7).
- **Versions not re-checked by FUTURE:** every version above comes from the registry check on 2026-12-22, not from FUTURE.

---

## 4. Monorepo layout

```
/  (pnpm workspace + turbo)
├─ apps/
│  ├─ web/            @game/web        Next 16.5 App Router
│  │   app/page.tsx                    landing: nickname, Create / Join
│  │   app/r/[code]/page.tsx           room shell (RSC) → GameClient.tsx ("use client")
│  │   app/replay/[gameId]/            replay viewer (ReplayTransport)
│  ├─ server/         @game/server     Colyseus host + REST + RoomRuntime + journal + scheduler
│  │   src/rooms/GameRoom.ts           thin Colyseus adapter (about 150 lines)
│  │   src/runtime/RoomRuntime.ts      framework-agnostic: queue, seq, ring, scheduler, persistence
│  │   src/http/                       /rooms, /seats, /rejoin, /spectate, /healthz, /admin
│  │   Dockerfile, fly.toml, fly.staging.toml, litestream.yml
│  └─ storybook/      @game/storybook  Board2D/3D + panels driven by recorded event logs (Stage 6)
├─ packages/
│  ├─ engine/         pure rules: types, decide, evolve, legalActions, projectFor, stateHash, selectors
│  ├─ content/        boards (40/48/60 presets), decks, themes: data plus zod checks plus registry
│  │                  REVIEW.md (originality checklist), denylist.txt (§12)
│  ├─ protocol/       zod wire envelopes, Command/Event schemas, PROTOCOL_VERSION, ENGINE_VERSION
│  ├─ sync-client/    GameTransport interface; ColyseusTransport, LocalTransport, ReplayTransport;
│  │                  outbox, seq/gap handling, hash check, clock offset, visibility hooks, tab handover
│  ├─ presentation/   event → AnimStep queue, VisualState, timing table (designer-tunable JSON)
│  ├─ board-contract/ BoardViewProps, AnimationDirector, tile layout math (tile transforms)
│  ├─ board-2d/       DOM/SVG renderer
│  ├─ board-3d/       R3F renderer + dice (Stage 7). Only imported via next/dynamic
│  ├─ ui/             design-system primitives + game panels (CSS custom-property tokens)
│  ├─ bots/           strategies over legalActions (sim and tests only; never play a real seat)
│  ├─ db/             Drizzle schema + migrations (SQLite now; Postgres-ready)
│  ├─ testkit/        fixture builders, fake clock, N-client harness, seeded scenarios
│  └─ config/         tsconfig bases, eslint boundary rules, vitest presets
├─ tools/
│  ├─ sim/            CLI: N seeded games × bot mixes × player counts → economy + time report
│  ├─ chaos-proxy/    WebSocket proxy: latency, drops, scheduled socket cuts
│  └─ replay-check/   re-fold journals and compare final hashes (CI determinism test)
├─ e2e/               Playwright (12 browser contexts per room for Board2D)
└─ assets/            raw .blend/.glb (git-lfs) → built to apps/web/public/assets
```

**Import boundaries**, enforced in CI with `eslint-plugin-boundaries` or `dependency-cruiser`:

```
engine         → nothing   (also banned: Math.random, Date, new Date, crypto, performance, DOM/Node globals)
content        → engine (types)
protocol       → engine (types), zod
bots           → engine
presentation   → engine, board-contract
board-contract → engine (types), content (types)
board-2d       → board-contract, presentation, ui
board-3d       → board-contract, presentation, three/R3F/drei/rapier   ← the ONLY place three is allowed
sync-client    → protocol, engine, @colyseus/sdk
server         → engine, protocol, content, db, colyseus         (never three/react)
web            → client packages; board-3d only via next/dynamic; may NOT call engine.decide
```

**Package count:** FUTURE proposed about 18 packages and MVP about 6. This plan has **13 packages, 3 apps and 3 tools**. `rules-presets` is merged into `content`, and `client-net` is renamed `sync-client`. `board-3d` and `storybook` start as empty shells and are only filled in at their stages.

---

## 5. Game state and rules engine

### 5.1 API and where each function runs

```ts
decide(state, secret, cmd: Command | SystemCommand, ctx: { now: number; rng: RngPort })
  → { ok: true; events: GameEvent[]; secret: ServerSecret } | { ok: false; error: RuleError }
evolve(state, event) → state                      // pure, handles every event, no RNG,
                                                  // tolerates references to unknown/redacted entities
legalActions(state, playerId) → LegalAction[]     // button enabling, and the bots' action space
projectFor(state, viewer: PlayerId | 'spectator') → ProjectedState   // removes hidden info; idempotent
stateHash(projected) → string                     // canonical JSON → FNV-1a/xxhash
selectors: netWorth, rentFor, canBuild, setCompletion, ...
```

| Function | Server | Web client | Bots / sim / Storybook |
|---|---|---|---|
| `decide` | yes (authority) | **no** (lint-enforced) | yes, through `LocalTransport` with a local RNG |
| `evolve`, `projectFor`, `stateHash`, selectors, `legalActions` | yes | yes | yes |

### 5.2 Internal structure

- **Phases:** a hand-rolled discriminated union of about 8 turn phases. Every `switch` is exhaustive with `never`. A static transition table generates a Mermaid phase diagram in CI.
- **`pending: Interrupt[]`** is a stack of blocking sub-flows: auction, debt (raise funds), mortgage transfer. The top of the stack resolves first; when it is empty, the turn continues.
- **`trades`** is a non-blocking map that sits beside the stack. Trades, building, mortgaging and unmortgaging can happen in parallel with the turn, except on assets carrying a `lockedBy`.
- **Asset locks.** Only `auction` (the lot) and `bankruptcy` (all of the bankrupt player's assets) locks freeze an asset. **A debtor may mortgage, sell buildings and trade while in debt**, because that is how funds are raised. Cash from those actions pays the debt before it can be spent on anything else, and `legalActions` reflects this.
- **Building shortage: first come, first served in queue order.** The single queue never sees two requests at the same instant, so the classic "competing requests go to auction" rule is replaced by queue order. It is simple, deterministic and tested. The shortage rules for breaking a large building into small ones still apply.
- **Rule modules**, all the same shape: `rent/street.ts`, `rent/transit.ts`, `rent/utility.ts`, `jail.ts`, `auction.ts`, `building.ts`, `mortgage.ts`, `trade.ts`, `debt.ts`, `bankruptcy.ts`, `cards.ts`, `boostDie.ts`, `jackpot.ts`, `host.ts` (migration, kick, pause, end vote). Each exports `decideX`, `evolveX` and `legalX`.
- **House rules are config flags read inside the modules, not plugins.** Arbitrary plugin code would break determinism and replay.
- **Space kinds** are a closed union plus a `spaceHandlers` record (`onLand`, `onPass?`, `rent?`), typed so a missing handler is a compile error.
- **Content is data.** A `BoardDef` is zod-validated with semantic checks: groups make sense, prices are non-decreasing, each deck has a release pass, and the board length matches the layout. A theme (names, palette, icons, 3D asset manifest) is separate from economics, so one balanced board can carry many themes.
- **Offline seats** cannot trade. When a player disconnects, all open trades involving them become `void`, and new trades to them are refused. This stops anyone using an absent player's seat to complete a set.
- **Determinism:**
  - Money is an integer.
  - Iteration is always by seat or index.
  - Keys are canonicalized before hashing.
  - All randomness comes from `ctx.rng` and its results are written into events.

**Randomness: the proposals disagree, and this is the resolution.**
- MVP and FUTURE use pure-rand xoroshiro128+ (seed commit and reveal).
- SYNC uses `crypto.randomInt` (no seed, so no fairness proof).
- xoroshiro is not cryptographically secure. A player recording many dice values could in principle recover its state and predict future rolls.
- **Resolution:** the server's `RngPort` is a deterministic CSPRNG, `HMAC-SHA256(seed, counter)` with rejection sampling for uniform dice. It is unpredictable *and* replayable, so `sha256(seed‖salt)` is published at `GameStarted` and revealed at `GameEnded`.
- pure-rand stays for bots, tests and the cosmetic `throwSeed`.
- The RNG lives in `ServerSecret` with the deck order. Because every result is recorded in events, crash recovery never needs to re-run the RNG.

### 5.3 TypeScript type sketch (becomes `packages/engine/src/types.ts`)

```ts
// ---------- ids & primitives ----------
type Brand<T, B> = T & { readonly __b: B };
export type PlayerId = Brand<string, 'PlayerId'>;
export type GroupId  = Brand<string, 'GroupId'>;
export type CardId   = Brand<string, 'CardId'>;
export type TradeId  = Brand<string, 'TradeId'>;
export type AuctionId= Brand<string, 'AuctionId'>;
export type DebtId   = Brand<string, 'DebtId'>;
export type SpaceIdx = number;
export type Money    = number;                 // integers only
export type DeckKind = 'deckA' | 'deckB';      // themed names come from content

// ---------- board (static content) ----------
export type Space =
  | { kind: 'start'; idx: SpaceIdx }
  | { kind: 'street'; idx: SpaceIdx; group: GroupId; price: Money; buildCost: Money;
      rent: readonly [base: Money, b1: Money, b2: Money, b3: Money, b4: Money, top: Money] }
  | { kind: 'transit'; idx: SpaceIdx; price: Money; baseRent: Money }
  | { kind: 'utility'; idx: SpaceIdx; price: Money; multipliers: readonly number[] }
  | { kind: 'card'; idx: SpaceIdx; deck: DeckKind }
  | { kind: 'tax'; idx: SpaceIdx; amount: Money; pctOfNetWorth?: number }
  | { kind: 'holdingCell'; idx: SpaceIdx }     // "just visiting" or detained
  | { kind: 'goToCell'; idx: SpaceIdx }
  | { kind: 'free'; idx: SpaceIdx };           // optional jackpot
// Display names live in the theme, keyed by idx, not in BoardDef.

export interface BoardDef {
  id: string; version: number; spaces: readonly Space[];
  groups: Record<GroupId, SpaceIdx[]>; decks: Record<DeckKind, readonly CardDef[]>;
  stock: { small: number; large: number };     // "houses"/"hotels" generically
  economy: { startingCash: Money; salary: Money };
}

export type CardEffect =
  | { t: 'moveTo'; idx: SpaceIdx; collectStart: boolean }
  | { t: 'moveBy'; n: number }
  | { t: 'moveToNearest'; kind: 'transit' | 'utility'; rentMultiplier: number; reroll?: boolean }
  | { t: 'bank'; amount: Money }               // + collect, − pay
  | { t: 'eachPlayer'; amount: Money }         // may open a multi-creditor debt
  | { t: 'repairs'; perSmall: Money; perLarge: Money }
  | { t: 'goToCell' }
  | { t: 'releasePass' };
export interface CardDef { id: CardId; deck: DeckKind; effect: CardEffect } // text lives in the theme

// ---------- house rules (zod-validated, frozen at start, hash journaled) ----------
export interface HouseRules {
  doubleSalaryOnExactLanding: boolean; auctionOnDecline: boolean; auctionMinIncrement: Money;
  evenBuilding: boolean; unimprovedSetMultiplier: number; mortgageInterestPct: number;
  rentWhileDetained: boolean; cellFine: Money; maxCellTurns: number;
  jackpot: 'off' | 'taxesAndFines' | 'taxesFinesAndFixed';
  boostDie: boolean; tripleDoublesToCell: boolean;
  multiCreditorSplit: 'seatOrder' | 'proRata'; bankBankruptcy: 'auctionAll' | 'returnUnowned';
  privateTrades: boolean;
  end: { mode: 'lastStanding' } | { mode: 'rounds'; maxRounds: number }
     | { mode: 'timed'; minutes: number } | { mode: 'netWorthTarget'; target: Money }
     | { mode: 'roundsOrTimed'; maxRounds: number; minutes: number };
  endVote: { threshold: 'majorityConnectedHumans' | 'allConnectedHumans' };
  timers: { rollMs: number; decideMs: number; auctionMs: number; auctionExtendMs: number;
            auctionMaxMs: number; raiseFundsMs: number; tradeTtlMs: number; turnBudgetMs: number };
  afk: { maxStrikes: number;                   // 3 auto-actions in a row → reconnect timer starts
         reconnectMs: number;                  // default 180_000, host-settable 60_000–600_000
         noHumansSuspendMs: number };
  // On timer expiry or HostKick: always removal = bankrupt to the bank (D2)
}

// ---------- dynamic state ----------
export interface Player {
  id: PlayerId; seat: number; name: string; tokenStyle: string; color: string; initials: string;
  cash: Money; position: SpaceIdx;
  cell: { detained: false } | { detained: true; attempts: number };
  releasePasses: CardId[];
  status: 'active' | 'bankrupt' | 'left';
  conn: { connected: boolean; afkStrikes: number; removeAt?: number /* reconnect timer deadline */ };
}
export interface PropertyState {
  owner: PlayerId | null; mortgaged: boolean; small: 0 | 1 | 2 | 3 | 4; large: boolean;
  lockedBy?: { kind: 'auction' | 'bankruptcy'; ref: string };   // debts do NOT lock assets
}
export interface TradeOffer { cash: Money; properties: SpaceIdx[]; releasePasses: CardId[] }
export interface Trade {
  id: TradeId; revision: number; from: PlayerId; to: PlayerId; give: TradeOffer; get: TradeOffer;
  lastActor: PlayerId; status: 'open' | 'accepted' | 'rejected' | 'withdrawn' | 'expired' | 'void';
  expiresAt: number;
}
export interface Auction {
  id: AuctionId; lot: { kind: 'property'; idx: SpaceIdx };
  eligible: PlayerId[]; passed: PlayerId[]; high: { by: PlayerId; amount: Money } | null;
  endsAt: number; hardEndAt: number;            // anti-snipe never extends past hardEndAt
  timerToken: string;
}
export interface Debt {
  id: DebtId; debtor: PlayerId;
  creditors: { to: PlayerId | 'bank' | 'jackpot'; amount: Money }[];   // one or many
  reason: string; deadlineAt: number; frozenRemainingMs?: number;      // set while debtor is disconnected
  timerToken: string;
}

export type Interrupt =
  | { kind: 'auction'; auction: Auction }
  | { kind: 'debt'; debt: Debt }
  | { kind: 'mortgageTransfer'; player: PlayerId; props: SpaceIdx[] };

export interface Dice { d1: number; d2: number; boost?: 1 | 2 | 3 | 'shuttle' | 'bonus' }

export type Phase =
  | { t: 'lobby' }
  | { t: 'awaitRoll'; player: PlayerId; doubles: number; opensAt: number }   // pacing floor (§6.6)
  | { t: 'cellDecision'; player: PlayerId }
  | { t: 'resolvingLanding'; player: PlayerId; idx: SpaceIdx; dice: Dice; viaCard?: CardEffect }
  | { t: 'buyDecision'; player: PlayerId; idx: SpaceIdx }
  | { t: 'postRoll'; player: PlayerId; mayRollAgain: boolean }
  | { t: 'gameOver'; winners: PlayerId[]; reason: 'lastStanding' | 'rounds' | 'timed' | 'target' | 'vote' };

export interface GameState {
  gameId: string; engineVersion: string; version: number; /* = seq */
  stepId: number;              // bumps on every phase change of the active turn (scoped precondition)
  boardId: string; boardVersion: number; rules: HouseRules; rulesHash: string;
  players: Player[]; hostSeat: number;
  turn: { round: number; activeSeat: number; deadlineAt: number; timerToken: string };
  phase: Phase; pending: Interrupt[];
  pause: null | { reason: 'host' | 'noHumans'; since: number };   // timers frozen while set
  endVote: null | { yes: PlayerId[]; no: PlayerId[]; openedAt: number };
  properties: Record<SpaceIdx, PropertyState>;
  bank: { small: number; large: number; jackpot: Money };
  decks: Record<DeckKind, { remaining: number; discards: CardId[] }>;  // order is secret
  trades: Record<TradeId, Trade>;
  lastDice: Dice | null; seedCommitment: string; startedAt: number;
}
export interface ServerSecret { rng: { seed: string; counter: number }; deckOrder: Record<DeckKind, CardId[]> }

// ---------- commands (client → server) ----------
export type Command =
  | { type: 'Roll'; stepId: number }
  | { type: 'PayCellFine'; stepId: number } | { type: 'UseReleasePass'; stepId: number }
  | { type: 'Buy'; stepId: number } | { type: 'Decline'; stepId: number }
  | { type: 'PlaceBid'; auctionId: AuctionId; amount: Money } | { type: 'PassAuction'; auctionId: AuctionId }
  | { type: 'Build'; idx: SpaceIdx; size: 'small' | 'large' }
  | { type: 'SellBuilding'; idx: SpaceIdx; size: 'small' | 'large' }
  | { type: 'Mortgage'; idx: SpaceIdx } | { type: 'Unmortgage'; idx: SpaceIdx }
  | { type: 'ResolveMortgageTransfer'; choices: { idx: SpaceIdx; payOffNow: boolean }[] }
  | { type: 'ProposeTrade'; to: PlayerId; give: TradeOffer; get: TradeOffer }
  | { type: 'CounterTrade'; tradeId: TradeId; revision: number; give: TradeOffer; get: TradeOffer }
  | { type: 'AcceptTrade'; tradeId: TradeId; revision: number }
  | { type: 'RejectTrade'; tradeId: TradeId } | { type: 'WithdrawTrade'; tradeId: TradeId }
  | { type: 'PayDebt'; debtId: DebtId } | { type: 'DeclareBankruptcy'; debtId: DebtId }
  | { type: 'EndTurn'; stepId: number } | { type: 'VoteEndGame'; yes: boolean }
  // lobby and host ops are commands too, so they are journaled in the same stream:
  | { type: 'SetProfile'; name?: string; color?: string; tokenStyle?: string } | { type: 'SetReady'; ready: boolean }
  | { type: 'HostSetRules'; preset: string; overrides?: Partial<HouseRules> }
  | { type: 'HostKick'; player: PlayerId } | { type: 'HostTransfer'; to: PlayerId }
  | { type: 'HostLock'; locked: boolean } | { type: 'HostStart' }   // test-only bot seats come from @game/testkit, not a host command
  | { type: 'HostPause' } | { type: 'HostResume' }
  | { type: 'HostReissueSeat'; seat: number };  // new token returned only in the host's ack, never journaled
export interface CommandEnvelope { cmdId: string; body: Command }  // actor = seat bound to the socket

export type SystemCommand =
  | { type: 'StartGame'; seedCommitment: string }
  | { type: 'Timeout'; timerToken: string }
  | { type: 'PlayerConnection'; player: PlayerId; connected: boolean }
  | { type: 'RebaseTimers'; deltaMs: number }
  | { type: 'HostMigrate' }                     // host disconnected > 60 s → lowest connected seat
  | { type: 'SuspendNoHumans' } | { type: 'ResumeFromSuspend' }
  | { type: 'ClockTick' };

// ---------- events (the only thing evolve() consumes) ----------
export type GameEvent =
  | { e: 'GameStarted'; players: PlayerId[]; seedCommitment: string; boardId: string }
  | { e: 'TurnStarted'; player: PlayerId; round: number; opensAt: number; deadlineAt: number; timerToken: string }
  | { e: 'DiceRolled'; player: PlayerId; dice: Dice; isDouble: boolean; throwSeed: number }
  | { e: 'TokenMoved'; player: PlayerId; from: SpaceIdx; to: SpaceIdx; path: SpaceIdx[]; mode: 'walk' | 'jump' }
  | { e: 'SalaryPaid'; player: PlayerId; amount: Money }
  | { e: 'SentToCell'; player: PlayerId; reason: 'space' | 'card' | 'tripleDoubles' }
  | { e: 'LeftCell'; player: PlayerId; via: 'fine' | 'pass' | 'doubles' | 'forced' }
  | { e: 'CardDrawn'; player: PlayerId; deck: DeckKind; cardId: CardId }
  | { e: 'MoneyTransferred'; from: PlayerId | 'bank' | 'jackpot'; to: PlayerId | 'bank' | 'jackpot'; amount: Money; reason: string }
  | { e: 'PropertyBought'; player: PlayerId; idx: SpaceIdx; price: Money }
  | { e: 'AuctionStarted'; auction: Auction } | { e: 'BidPlaced'; auctionId: AuctionId; by: PlayerId; amount: Money; endsAt: number }
  | { e: 'AuctionPassed'; auctionId: AuctionId; by: PlayerId } | { e: 'AuctionEnded'; auctionId: AuctionId; winner: PlayerId | null; amount: Money }
  | { e: 'BuildingChanged'; idx: SpaceIdx; small: number; large: boolean; bankSmall: number; bankLarge: number }
  | { e: 'MortgageChanged'; idx: SpaceIdx; mortgaged: boolean; amount: Money }
  | { e: 'TradeUpdated'; trade: Trade } | { e: 'TradeActivity'; tradeId: TradeId; parties: [PlayerId, PlayerId] } // redacted stand-in
  | { e: 'TradeExecuted'; tradeId: TradeId; revision: number }
  | { e: 'OwnershipTransferred'; idx: SpaceIdx; from: PlayerId | null; to: PlayerId | null }
  | { e: 'DebtOpened'; debt: Debt } | { e: 'DebtSettled'; debtId: DebtId }
  | { e: 'DeadlineChanged'; ref: string; deadlineAt: number | null; frozenRemainingMs?: number; timerToken: string }
  | { e: 'PlayerBankrupt'; player: PlayerId; to: PlayerId | 'bank' }
  | { e: 'PhaseChanged'; phase: Phase; stepId: number }
  | { e: 'AutoAction'; player: PlayerId; action: Command['type']; afkStrikes: number }
  | { e: 'ConnectionChanged'; player: PlayerId; connected: boolean; removeAt?: number }
  | { e: 'HostChanged'; from: number; to: number; reason: 'transfer' | 'migrate' }
  | { e: 'PlayerRemoved'; player: PlayerId; reason: 'reconnectTimeout' | 'kicked' }   // followed by the bankruptcy events
  | { e: 'SeatTokenRotated'; seat: number }     // no token material in the event
  | { e: 'GamePaused'; reason: 'host' | 'noHumans' } | { e: 'GameResumed'; deltaMs: number }
  | { e: 'EndVoteChanged'; yes: PlayerId[]; no: PlayerId[] }
  | { e: 'TimersRebased'; deltaMs: number }
  | { e: 'LobbyChanged'; /* seats, ready, rules, host, locked */ patch: unknown }
  | { e: 'GameEnded'; winners: PlayerId[]; reason: string; netWorths: Record<PlayerId, Money>; seedReveal: string };

export type RuleError = { code: 'NOT_YOUR_TURN' | 'ILLEGAL_PHASE' | 'NOT_YET' | 'INSUFFICIENT_FUNDS' | 'UNEVEN_BUILD'
  | 'NO_STOCK' | 'ASSET_LOCKED' | 'STALE' | 'OUTBID' | 'AUCTION_CLOSED' | 'INVALID_TRADE' | 'NOT_HOST'
  | 'PAUSED' | 'RETRY_LATER'; msg: string };
```

**Changes from the research's type sketch, made to keep everything original:**

| Research term | Renamed to |
|---|---|
| `jail` | `holdingCell` |
| `goToJail` | `goToCell` |
| `jailFree` | `releasePass` |
| houses / hotels | `small` / `large` buildings |
| the extra die's edition-specific name | `boostDie` |
| an extra-die face named after a trademarked mascot | `'bonus'` |
| `'bus'` | `'shuttle'` |

Card text and space names moved into the theme. Lobby and host operations became journaled commands, so there is one stream. `stepId` was added for scoped preconditions. Debts can have many creditors and carry a `debtId`.

### 5.4 Scaling to 12 players

The numbers below are **starting hypotheses**. The Stage 3 simulator sets provisional values, and the Stage 4 human playtests set the final ones.

| Lever | 2–6 players | 7–9 players | 10–12 players (`party12` preset) |
|---|---|---|---|
| Board preset | 40 spaces, 28 properties | 48 spaces | **60 spaces:** 4 corners plus 56 side spaces, about 36 streets in 12 groups, 6 transit, 3 utilities (×4/×10/×20), 6 card spaces, 3 taxes, 2 specials. About 45 properties, roughly 3.75 per player |
| Starting cash | 1.0× preset base | 1.2× | about 1.4× |
| Salary per lap | base | scaled to lap length | scaled to lap length (a 60-space lap is about 8.6 rolls versus 5.7) |
| Building stock | 32 / 12 | about 40 / 15 | **48 small / 18 large** (about 4 + 1.5 per group). The shortage is intended |
| Boost die | off | optional | **on** |
| End mode | last standing | last standing | **last standing** (D1). Timed or round-limited endings are optional house rules |
| Turn time target | relaxed | default | **average turn 25–35 s** (12 × 30 s ≈ 6 min per round). The economy is tuned so 12-player games end on their own in a reasonable time (see gate below) |
| Timers | relaxed | default | roll 15 s, buy 15 s, auction 10 s (+3 s anti-snipe, 30 s hard cap), raise funds 60 s (frozen while disconnected), trade TTL 120 s, **turn budget 45 s** |
| Parallel play | n/a | on | trades, building, mortgaging and unmortgaging at any time; asset locks protect settlements |
| Absent players | reconnect timer | reconnect timer | **no bots.** Disconnect, or 3 auto-actions in a row → reconnect timer (default 3 min). Expiry → removed, bankrupt to the bank (D2). Removals also shorten games |

**Net worth** = cash + list price of unmortgaged property + ½ list price of mortgaged property + building cost.

**Stage 3 balance gate (exit criteria), using the sim's human-time model (§11):**
- modelled median 12-player last-standing game of about 2 hours or less, and 90th percentile under 3 hours (the sim reports the full length distribution). If it misses, tune rents, starting cash and building stock before adding any end-mode rule
- stalemate rate under 2%
- first completed set by about round 5–7
- no seat-order advantage above 5% win-rate spread

The time numbers are re-checked against real telemetry after the Stage 4 playtests, and presets are only locked then.

---

## 6. Realtime sync protocol

### 6.1 Transport

- `wss://rt.<domain>` connects to Colyseus 0.18 on Fly. There is one `GameRoom` per game, and its **room ID is the room code** (set in `onCreate`; confirm the 0.18 custom room-ID recipe in the Stage 0 spike).
- Messages go through Colyseus `send` (msgpack on the wire), and every inbound payload is checked with zod.
- **Acks are correlated by `cmdId` on plain messages.** Nothing depends on a Colyseus request/response API, so the client wraps `send` in its own promise map keyed by `cmdId`.
- Room listing metadata uses `setMetadata`, not Schema. In 0.18 `setMetadata` **replaces** the whole object, so always send the full metadata object.
- Seat holding uses `allowReconnection(client, "manual")` called from **`onDrop()`** (0.18), not `onLeave()`.
- On the client, everything sits behind `GameTransport`:

```ts
interface GameTransport {
  connect(o: { code: string; gameId?: string; seatToken?: string; spectatorTicket?: string; lastSeq?: number }): Promise<void>;
  send(env: CommandEnvelope): Promise<Ack>;           // resolved by the matching ack {cmdId}
  onSnapshot(cb): Unsub; onEvents(cb): Unsub; onPresence(cb): Unsub;
  onStatus(cb: (s: 'connecting' | 'live' | 'reconnecting' | 'lost' | 'superseded') => void): Unsub;
  sync(fromSeq: number): void; close(): void;
}
// Implementations: ColyseusTransport (prod), LocalTransport (Storybook/tutorial/hot-seat), ReplayTransport.
```

On the server, `GameRoom` is a thin adapter over `RoomRuntime`. Moving to PartyServer or plain `ws` means rewriting about 300 lines of adapter, not the game.

### 6.2 Messages

**Client → server**

| Type | Payload | Notes |
|---|---|---|
| `hello` | `{protocolVersion, engineVersion, seatToken \| spectatorTicket, lastSeq?, clientId}` | First message after the socket opens |
| `cmd` | `CommandEnvelope {cmdId (UUIDv7), body}` | The reply is an `ack` with the same `cmdId` |
| `sync` | `{fromSeq}` | Sent on a seq gap, on resume from background, or on a hash mismatch (`fromSeq: 0` means a full snapshot) |
| `ping` | `{t0}` | Every 5 s: liveness and clock offset |
| `chat` / `emote` | `{text ≤ 280}` / `{id}` | 1 per second. Not journaled as game events |

**Server → client**

| Type | Payload | Notes |
|---|---|---|
| `welcome` | `{you: {playerId \| 'spectator', seat, isHost}, gameId, serverNow, seq, snapshot? \| events?}` | Either the missing events since `lastSeq`, or a snapshot |
| `ev` | `{seq, events: GameEvent[] (redacted per viewer), cause?: {cmdId, by}, hash?}` | One per accepted command. `hash` is sent at turn end and every 25 seqs |
| `ack` | `{cmdId, ok: true, seq} \| {cmdId, ok: false, error: RuleError}` | Sent only to the player who issued the command |
| `pong` | `{t0, serverNow}` | |
| `notice` | `restarting{etaSec} \| superseded \| protocolMismatch \| kicked \| roomClosed \| suspended` | |
| `chat` / `emote` | `{from, text \| id, ts}` | |

### 6.3 State sync rules

```
server: state_n --decide--> events --journal commit--> state_{n+1} = fold(evolve, state_n, events)
        broadcast {seq: n+1, events: redactFor(viewer)}; ack sender
client: seq == last+1  → fold, last++
        seq <= last    → drop (duplicate)
        seq >  last+1  → buffer, send sync{fromSeq: last+1}
        hash present && stateHash(projectFor(local)) != hash → sync{fromSeq: 0}, report to Sentry
```

- **`seq` is per room, starts at 1 and never skips for any viewer.** Private content, such as trade drafts when `privateTrades` is on, goes as the real event to the two parties and as a `TradeActivity` stand-in at the **same seq** to everyone else.
- **Redaction happens at send time, not at write time.** The journal and the in-memory ring store full events. `redactFor(viewer)` runs whenever events are sent, whether live, from the ring or from the journal.
- **Hashes are per viewer** (`stateHash(projectFor(state, viewer))`): up to 12 players plus spectators, computed only at checkpoints. That is negligible cost.
- **Hash safety.** Clients hash an already-projected state, so `projectFor` must be idempotent (`projectFor(projectFor(s, v), v)` deep-equals `projectFor(s, v)`; property-tested). `evolve` must accept events that refer to entities the viewer never saw (for example `TradeExecuted` for a private trade) and apply only the public effects carried by the accompanying events.
- **Catch-up order:** the in-memory ring of the last 1,000 seqs, then the journal. A snapshot is sent if more than 500 seqs are missing or `fromSeq: 0`.
- **Payload sizes:** a snapshot for 60 spaces and 12 players is about 15–25 KB of JSON (about 4 KB with permessage-deflate). Event batches are under 1 KB.
- **In dev and CI, a hash mismatch fails the run.** In production it self-heals and is reported.

### 6.4 Action lifecycle

This is the order inside `RoomRuntime`. A single promise-chain queue handles player commands, timeouts, connection changes and lobby and host operations, so nothing interleaves.

1. **Edge checks:** zod shape, 8 KB cap, token bucket (20 commands/s per connection; repeated overflow closes the socket), and the seat must be bound to this socket. A spectator sending `cmd` is disconnected.
2. **Dedupe:** `processed[cmdId]`, an LRU of 256 per player. On a miss, look up the journal (`UNIQUE(game_id, cmd_id)`) and `rejected_cmds`. A hit rebuilds and returns the original ack (`{ok:true, seq}` from the journal row, or the stored error), and nothing else happens. This works after a restart, including after `kill -9`.
3. **Scoped precondition.** Only commands that need one carry it:
   - `Roll` / `Buy` / `Decline` / `EndTurn` / cell commands check `stepId`.
   - `AcceptTrade` / `CounterTrade` check `tradeId` + `revision`.
   - `PlaceBid` checks `auctionId`, then `ctx.now < endsAt` (else `AUCTION_CLOSED`), then amount ≥ high bid + minimum increment (else `OUTBID`).
   - `PayDebt` / `DeclareBankruptcy` check `debtId`.
   - A failed check gets `STALE` / `OUTBID` / `AUCTION_CLOSED`. **The client never retries STALE automatically.**
4. **`decide`:** a `RuleError` is written to `rejected_cmds(game_id, cmd_id, error)` and then acked with `ok:false`. `RETRY_LATER` (deploy drain) and `PAUSED` are transient and are **not** stored, so the client re-sends them later with the same `cmdId`.
5. **Commit the journal row** `(seq, cmdId, actor, cmd, events, secret_delta)` in one SQLite transaction with `synchronous=FULL`.
6. **Fold, broadcast, ack:** fold into memory, broadcast the redacted `ev`, send the `ack`, and re-arm the scheduler.

Steps 4 and 5 always happen before any ack or broadcast.

**Client outbox:**
- Commands stay pending until acked, and their buttons are disabled meanwhile.
- On reconnect, pending commands are re-sent with the **same** `cmdId`. Because both accepts and rejects are durable, a re-send can never take effect against newer state.
- `legalActions(state, me)` decides which buttons can be enabled at all.

### 6.5 Concurrency of trades and auctions

- **Total order:** all mutations go through the single room queue. "Trade accepted" and "auction ended" cannot interleave; whichever is queued first wins.
- **Trades:**
  - Accepting must name the exact `revision`, so a last-second counter makes the old accept `STALE`.
  - On execution the engine checks everything again: assets still owned, no buildings in the group, no `lockedBy`, cash available (after any open debt of either party).
  - If an asset changes hands through another path, every open trade referencing it becomes `void` through a `TradeUpdated` event.
  - When a player disconnects, all of their open trades become `void`, and new proposals to them are refused until they return.
  - Trades never block the turn.
- **Auctions:**
  - One shared window (an Interrupt on the stack) in which all eligible solvent players bid at the same time.
  - Simultaneous bids are serialized by the queue. The second one either beats the first by at least the minimum increment or gets `OUTBID` and can rebid.
  - A bid with `ctx.now >= endsAt` gets `AUCTION_CLOSED`, even if it was sent before the deadline.
  - A bid in the last 3 s pushes `endsAt` to `min(now + 3 s, hardEndAt)`. `hardEndAt` is the start time plus `auctionMaxMs` (30 s by default). This happens on the server and travels inside `BidPlaced`.
  - The `Timeout` handler checks again that `now >= endsAt`, since a bid queued earlier may have extended it, and re-arms if not.
  - The client countdown stops about 250 ms before `endsAt`, and the auction panel shows each bidder their current round-trip time.
- **Asset locks:** a property that is an auction lot, or belongs to a player in bankruptcy, is rejected with `ASSET_LOCKED` for trade, mortgage and build until the lock clears. Debts do not lock assets.
- **Building shortage:** first come, first served in queue order (§5.2).

### 6.6 Timers

- **The engine never reads a clock.** `deadlineAt` and `timerToken` are stored in state, and `ctx.now` is passed in.
- **Clocks.** The scheduler arms timers from `performance.now()` (monotonic), so NTP jumps cannot fire or delay them. `ctx.now` is wall-clock time, used only for the deadlines written into events, and is clamped so it never goes backwards within a room. A stalled event loop delays a timeout; it never skips one.
- One `setTimeout` per room for the earliest deadline. When it fires it queues `Timeout{timerToken}`; a stale token does nothing.
- **Pacing floor.** `TurnStarted.opensAt = now + animBudgetMs(previous events)`, where `animBudgetMs` comes from the timing table (capped at about 4 s). The Roll button enables at `opensAt`, an earlier `Roll` gets `NOT_YET`, and the roll deadline counts from `opensAt`. Everyone sees the last move before the next one starts, so the animation backlog stays small.
- **Auto-actions:**

  | Situation | Auto-action |
  |---|---|
  | Roll deadline | auto-roll |
  | Buy deadline | decline, which starts an auction |
  | Auction | pass |
  | Raise funds | liquidate only up to the amount owed: sell buildings evenly, then mortgage cheapest first. Bankrupt **only if** net worth is below the debt. Otherwise the remaining debt waits for the player |
  | Turn budget | end turn |

  Each auto-action adds an AFK strike.
- **Debts and disconnects.** While a debtor is disconnected, the debt deadline is frozen (`DeadlineChanged` with `frozenRemainingMs`) for up to `disconnectGraceMs`. A phone that locks for 70 s never bankrupts anyone. If the reconnect timer runs out first, the player is removed and goes bankrupt to the bank (D2).
- **Pause.** `HostPause` / `HostResume` and the no-humans suspend (§6.7) freeze all timers. On resume, every deadline shifts by the paused time through the same rebase logic (`GameResumed{deltaMs}`).
- **Client countdowns** use a clock offset taken from the minimum-RTT sample of the last 8 ping/pongs. Countdowns are display only, and clients never send timeouts.
- **Restart rebase.** The proposals disagree here:
  - MVP: re-arm from the stored deadline.
  - FUTURE: minimum 10 s from restore.
  - SYNC: a journaled `TimersRebased` event.
  - **Chosen:** SYNC's journaled `RebaseTimers{deltaMs = downtime + 15 s}` system command. It is deterministic and appears in replays. A deploy never auto-plays anyone's turn.

### 6.7 Reconnection: every case

| Situation | Path |
|---|---|
| Network blip | The SDK reconnects with backoff. The server holds the seat with `allowReconnection(client, "manual")` in `onDrop()`. `hello{lastSeq}` returns the missing events, then the outbox is re-sent. |
| Tab hidden or phone locked (iOS kills sockets) | On `visibilitychange` (visible), `pageshow` or `online`: reconnect if the socket is dead, otherwise send `sync{fromSeq: last+1}`. The presentation queue **snaps** and shows a "While you were away" digest. **Not done if the tab was superseded.** |
| Page refresh or browser killed | Try `client.reconnect(colyseusToken)` from `sessionStorage` first. If that fails, call `POST /rooms/:code/rejoin {seatToken}` (seat token from `localStorage`, keyed by `gameId`; a `code → gameId` map finds it), then `joinById`. |
| Seat token lost (in-app browser, private mode, Safari's 7-day storage limit, cleared data, new device) | Open your personal recovery link (`/r/CODE#k=<token>`; the fragment is never sent to the server in logs), shown in the HUD under "Recover my seat". If that is lost too, the host uses `HostReissueSeat`: the old token hash is replaced (journaled as `SeatTokenRotated`, without token material) and a new link or QR is shown only to the host. |
| Server restart or deploy | The Colyseus tokens are gone. `/rejoin` calls `ensureRoom(code)` (per-code mutex): load the latest snapshot, fold the journal rows after it, verify `public_hash`, apply `RebaseTimers`, create the Colyseus room with roomId = code. The client joins and re-sends its outbox. |
| Same seat in a second tab or device | The newest valid connection wins, and the older one gets `notice{superseded}` and is closed. **A superseded tab never reconnects automatically**; it shows a "Play here" button. Tabs in the same browser hand over through `BroadcastChannel` without a server round trip. One live socket per seat. |
| Long absence | A disconnect starts the **reconnect timer** (default 3 min, shown to everyone). The game keeps going with auto-actions (D2). Reconnecting in time restores the seat at the next command boundary and resets the strikes. When the timer runs out, `PlayerRemoved{reconnectTimeout}` is journaled and the player goes bankrupt to the bank. A removed player who returns joins as a spectator. |
| No humans connected | After `noHumansSuspendMs` (10 min by default), `SuspendNoHumans` pauses the room: timers (including reconnect timers) frozen, status `suspended`. The first human to reconnect resumes it. Suspended rooms are archived after 7 days. |
| Old web build | A protocol or engine version mismatch triggers `notice{protocolMismatch}`, the client hard-reloads, and the seat token restores the seat. Server and client each accept protocol N and N−1 (§10). |

**Grace versus held seat.** The proposals differed (180 s grace period versus holding the seat forever). **Decided by you (D2):** a reconnect timer, then removal. No bots. Server restarts and deploys never count against anyone: `RebaseTimers` shifts reconnect deadlines along with every other timer.

**Host continuity.** If the host has been disconnected for more than 60 s, the scheduler queues `SystemCommand{HostMigrate}` and the journaled `HostChanged` event gives host to the lowest connected seat. `HostKick` during play removes the player, who goes bankrupt to the bank (D2). `VoteEndGame` passes on a majority of connected humans by default (`endVote.threshold`).

**Spectators:**
- They use a signed JWT (`jose`) from `POST /rooms/:code/spectate` or a host link. The ticket lasts until the game ends (plus 1 h), and the client fetches a fresh one on reconnect if it was rejected.
- They receive the `projectFor('spectator')` stream on the same seq.
- Cap of 24 per room.
- **No stream delay in v1.** A delayed feed would need its own buffered stream with a seq offset. Deferred to Stage 8 if anyone wants it.

---

## 7. Lobby, identity and rooms

1. **Create.** `POST /rooms` on the game server returns `{code, gameId, seatToken, seat: 0}`.
   - The code is 6 characters from `23456789ABCDEFGHJKMNPQRSTUVWXYZ` (31 characters, about 887M combinations), unique among live and recently archived rooms. A code can be reused 24 h after archiving. Because codes are reused, **seat tokens are keyed by `gameId`, never by code.**
   - **Where room creation lives.** FUTURE proposed a Next route handler with JWT join tickets. **Rejected for v1:** the game server owns the SQLite database, so creation belongs there, and Next needs no database or secret yet.
2. **Share.** The host shares the `/r/K7QX2M` link or a QR code. The room page tells friends who opened it inside WhatsApp or Instagram to switch to their normal browser before joining, since those in-app browsers keep separate storage.
3. **Join.** `POST /rooms/:code/seats {nickname}` returns `{gameId, seatToken, seat}`.
   - The token is 128 random bits. The database stores only its SHA-256 hash, and comparisons are constant-time.
   - The client stores `seat:<gameId>` in `localStorage` and shows the player's personal recovery link.
   - Seats are closed after start. A removed player cannot rejoin as a player.
4. **Lobby inside `GameRoom`** (`phase = lobby`). Every lobby operation is a journaled command, so it uses the same stream and survives restarts.
   - Players: ready, colour, token shape and initials (colour and shape unique, enforced by the server).
   - Host: rules preset ("Party 12", "Classic-ish 6", "Speed"), overrides (including the reconnect timer length), kick, lock, transfer host, start (2–12 players).
5. **Start.** The board preset is chosen from the player count, the rules are frozen, `rulesHash` and the seed commitment are journaled, and the room is locked to new players.
6. **Host migration, pause, kick and end vote.** All journaled, defined in §6.7 and §6.6.
7. **Admission checks.**
   - `Origin` allowlist on the WebSocket upgrade and on REST. Production allows only the production domain. Staging also allows Vercel preview URLs through a project-scoped regex (for example `^https://<project>-[a-z0-9-]+-<team>\.vercel\.app$`).
   - Per-IP limits: create 5/min, join 20/min, rejoin 30/min.
8. **Accounts (Stage 8, optional).** Better Auth on Neon. Link a guest `player_id` to an account for stats, history and seat recovery across devices. Gameplay never requires an account.

---

## 8. Persistence and data model

**The hot store is SQLite on the Fly volume:** WAL mode, `synchronous=FULL`, one writer, Drizzle 0.45. Litestream controls checkpoints, so the app sets `wal_autocheckpoint=0` and never runs its own checkpoints (confirm the recommended settings for Litestream 0.5 in Stage 0).

```sql
rooms         (code TEXT, game_id TEXT PK, status TEXT /*lobby|active|suspended|finished|archived*/,
               host_seat INT, engine_version TEXT, protocol_version INT, board_id TEXT, board_version INT,
               theme_id TEXT, rules_json TEXT, rules_hash TEXT, seed_commitment TEXT, seed_reveal TEXT NULL,
               created_at INT, started_at INT NULL, ended_at INT NULL, updated_at INT)
               -- partial unique index on code WHERE status != 'archived'
seats         (game_id TEXT, seat INT, player_id TEXT, display_name TEXT, token_hash BLOB,
               color TEXT, token_style TEXT, kind TEXT /*human|bot*/, created_at INT, rotated_at INT NULL,
               PRIMARY KEY (game_id, seat))
journal       (game_id TEXT, seq INT, cmd_id TEXT, actor TEXT /*playerId|system*/,
               cmd_json TEXT, events_json TEXT, secret_delta_enc BLOB, created_at INT,
               PRIMARY KEY (game_id, seq), UNIQUE (game_id, cmd_id))
rejected_cmds (game_id TEXT, cmd_id TEXT, actor TEXT, error_json TEXT, created_at INT,
               PRIMARY KEY (game_id, cmd_id))          -- makes rejections idempotent across restarts
snapshots     (game_id TEXT, seq INT, state_json TEXT, secret_enc BLOB, public_hash TEXT, created_at INT,
               PRIMARY KEY (game_id, seq))         -- every turn end + every 50 seqs; keep last 3 + 1 per round
game_results  (game_id TEXT PK, finished_at INT, winners_json TEXT, reason TEXT,
               net_worths_json TEXT, rounds INT, duration_s INT)
outbox        (id INTEGER PK, kind TEXT, payload_json TEXT, sent_at INT NULL)  -- later export to Neon
```

- **Secret encryption.** This comes from FUTURE: `secret_enc` and `secret_delta_enc` are AES-GCM encrypted with a key held in Fly secrets. The reason is that Litestream ships the database off-machine, and deck order must not leak through backups.
- **Recovery:** latest snapshot, then fold `evolve` over `journal WHERE seq > snapshot.seq`, apply secret deltas, check `public_hash`. **`decide` is never re-run during recovery.** This resolves FUTURE's internal contradiction.
- **Migrations** run at boot with `drizzle-orm`'s migrator (`migrate()` from `drizzle-orm/better-sqlite3/migrator`) before the server listens. `drizzle-kit` stays a dev dependency used only to generate migration files.
- **Engine versioning:**
  - Each game stores `engine_version`.
  - Event schemas are only ever added to, never changed, and `evolve` must keep handling every event already in a journal.
  - Breaking engine changes need the deploy gate.
- **Retention:** keep finished games' journals (they are tiny) for replays. After 90 days, prune snapshots except the final one. Prune `rejected_cmds` when a game is archived.
- **Backups:** Litestream 0.5.21 to Tigris (about 1 s of data at risk if the volume is lost) plus daily Fly volume snapshots (first 10 GB of snapshot storage free). A restore drill is in Stage 5.

**SQLite or Neon for the hot path.** FUTURE chose Neon from day one. **Rejected for gameplay:** a network round trip on the hot path, a cold start after Neon scales to zero, and an outside dependency that can stall a game. Neon arrives only for accounts and history, fed from the outbox. Moving the journal to Postgres later is a Drizzle dialect change.

---

## 9. 3D and front-end integration seam

### 9.1 Two state layers

```
SyncClient ─► Logical store (truth, current immediately) ─► DOM UI (cash, owners, buttons, dialogs)
                       │ events
                       ▼
               PresentationQueue ─► VisualState (what has been animated so far)
                       │   snap(), skip(), setSpeed(), reducedMotion
                       ▼
               <BoardView .../> ─► Board2D | Board3D
```

- **DOM panels read the logical store**, so a lagging animation never shows stale buttons. Panels can show a subtle "settling…" hint while the queue catches up.
- **The renderer never writes game state.** Its only outputs are UI intents (`onTileIntent`) that go to the SyncClient as commands.

### 9.2 The contract (`@game/board-contract`)

```ts
interface BoardViewProps {
  board: BoardDef; theme: ThemeManifest; layout: BoardLayout;   // tile transforms (2D and 3D share layout math)
  visual: VisualState;                                          // tokens, owners, buildings, mortgages, dice
  highlights: Highlight[];                                      // legal targets, hover, selection
  focus: { mode: 'overview' | 'followActive' | 'tile'; idx?: SpaceIdx };   // mobile follow-cam / zoom
  onTileIntent(idx: SpaceIdx, kind: 'inspect' | 'build' | 'mortgage'): void;
  quality: 'low' | 'mid' | 'high'; reducedMotion: boolean;
}
interface AnimationDirector {                 // one per renderer
  play(step: AnimStep): Promise<void>;        // DiceRoll, TokenHop(path), CashFly, BuildingPop, CardReveal, CameraFocus
  snapTo(visual: VisualState): void;
}
```

**12 players and 60 spaces on a phone** (designed for from Stage 4):
- On narrow screens the board follows the active player with zoom (`focus: 'followActive'`), and a tile list view is always one tap away.
- Tokens sharing a tile are laid out in a ring, so up to 12 stay visible.
- Each player is marked by colour **and** token shape **and** initials, so colour-blind players can tell all 12 apart.
- A compact, scrollable player strip replaces a full player list. The trade builder starts with a partner picker that ranks players by relevance (they own something in a group you hold).

### 9.3 Animation queue built from events

- `@game/presentation` maps each `GameEvent` to `AnimStep[]` through a **timing table**, a JSON file designers can tune. The same table gives `animBudgetMs` to the server's pacing floor (§6.6) and to the sim's human-time model (§11):

  | Event | Animation |
  |---|---|
  | `DiceRolled` | dice tumble |
  | `TokenMoved{path}` | token hops along the path |
  | `MoneyTransferred` | cash flies |
  | `BuildingChanged` | building pops |
  | `CardDrawn` | card reveal |

- **Snap rules.** The proposals offered different thresholds; this plan merges them:
  - On a new snapshot, a reconnect, a tab returning from hidden, or reduced motion: snap immediately.
  - Backlog over 3 s: speed up 2–4×, then snap. With the pacing floor this should be rare during normal play.
- Replay, spectating, Storybook and tutorials all use the same queue through `ReplayTransport` / `LocalTransport`.

### 9.4 Deterministic dice (server decides, client animates)

1. The server sends `DiceRolled{dice, throwSeed}`. `throwSeed` is a separate public cosmetic value, not the game seed. **It is in the protocol from Stage 1**, so 3D needs no protocol change.
2. The client seeds a small pure-rand generator and builds the throw: start pose and impulses, without `Math.sin`/`Math.cos` during setup.
3. It runs an **off-screen Rapier world** at a fixed 1/60 s step for up to 240 steps and records the frames. This sim uses **`@dimforge/rapier3d-deterministic-compat`** (0.21.0), Rapier's cross-platform deterministic build, so every device computes the same tumble.
4. It reads the face that ended on top and **rotates the visual die model** (not the physics body) so the server's value is on that face, then replays the recorded frames.
5. The number shown always equals the server's value. That every player sees the same tumble is a bonus, not a requirement.
6. Board2D, reduced motion and low-end devices use canned keyframe animations instead.
7. **Fallback** if seeded simulations still drift between devices: the server pre-simulates and sends the path.

Cautions:
- Pin the Rapier versions and check the bundle. `@react-three/rapier` 2.2.0 depends on `@dimforge/rapier3d-compat` 0.19.2 (the latest is 0.21.0). The dice sim uses its own deterministic package, so the bundle will have two Rapier builds unless the scene physics is dropped. Decide at Stage 7: either use the deterministic build directly for dice and skip `@react-three/rapier`, or accept the extra WASM within the asset budget.
- Dice collide only with the static tray.

### 9.5 Board3D rules (Stage 7)

- Loaded with `next/dynamic(() => import('@game/board-3d'), { ssr: false, loading: () => <Board2D/> })` from a client component on `/r/*` only. Rapier WASM warms up in the lobby. On WebGL context loss, Board2D is mounted instead.
- Before Stage 7 starts, check `npm view @react-three/fiber peerDependencies` against the React version Next uses then (R3F 9.8.2 declares `react <19.4`), and pin React only if needed.
- **Rendering is a pure function of `VisualState`:**
  - instanced tokens (12) and buildings (up to about 130)
  - owner colour bands from the theme palette, plus shape markers
  - `useFrame` for interpolation only, never React state per frame
  - `frameloop="demand"`, switching to continuous only during animations
- **Assets:** `.glb` through gltf-transform (dedup, prune, weld, meshopt, KTX2 ETC1S/UASTC), with decoders self-hosted under `/public`.
- **CI budgets:**
  - first view under 3 MB, total under 8 MB
  - under 100 draw calls, about 150k visible triangles, texture memory under 64 MB
  - DPR `[1, 1.5]` on mobile
  - 60 fps on desktop, at least 30 fps on mid-range Android
- **Design system:** `@game/ui` uses CSS custom-property tokens (`--g-color-*`, `--g-radius-*`, `--g-motion-*`) that themes override. Every panel is DOM drawn over the canvas, which keeps them accessible.

---

## 10. Hosting, deploy and cost

| Piece | Where | Config |
|---|---|---|
| Web | Vercel Hobby (non-commercial only) | Preview per PR, pointed at **staging**. Production deploys only through a deploy hook from CI (automatic production deploys from `main` are turned off), so the server always deploys first. Env: `NEXT_PUBLIC_RT_URL=wss://rt.<domain>`, `NEXT_PUBLIC_API_URL` (staging values for previews) |
| Game server (prod) | Fly.io, 1 machine **shared-cpu-1x / 512 MB**, 1 GB volume at `/data`, one central region: **`iad` (US East) by default**, because players are worldwide (D3). Change `primary_region` if most of the group turns out to be elsewhere | `auto_stop_machines="off"` (autostop kills WebSockets), `min_machines_running=1`, `kill_signal=SIGTERM`, `kill_timeout=30`, `/healthz` HTTP + TCP checks, Fly-managed TLS on `rt.<domain>` |
| Game server (staging) | Separate Fly app, shared-cpu-1x / 256 MB, its own 1 GB volume and secrets | Autostop allowed (it is only for previews and tests). Hosts the chaos soak. `Origin` allowlist includes the preview regex |
| Database | SQLite on `/data` | Migrations at boot with `drizzle-orm`'s migrator |
| Process supervisor and backups | Litestream 0.5.21 as the container entrypoint: `litestream replicate -exec "node dist/main.js"`, replicating to Tigris; plus Fly daily volume snapshots | Restore runbook (below) |
| Errors / logs | Sentry Developer; pino JSON read with `fly logs` | Fields: roomCode, seat, seq, cmdId, latencyMs. No PII |

**Graceful deploy.** A Fly machine with a volume attached is stopped and then started, so each deploy is a 10–30 s blip.
1. SIGTERM arrives.
2. Every room broadcasts `notice{restarting, etaSec: 30}`.
3. New commands get `RETRY_LATER` (not stored) and stay in client outboxes.
4. Snapshot every active room (only to speed up the rebuild; the journal is already durable).
5. Close the sockets.
6. On boot: `/rejoin` → `ensureRoom` → `RebaseTimers` → the outbox is re-sent.

**Deploy gate.** `GET /admin/active-rooms` blocks the CI deploy job while any `active` game has a **connected human**, unless the job is forced. Suspended rooms and test-only rooms do not block. Engine-major changes are blocked outright while older-engine games are live.

**Deploy order and version skew.**
- The workflow deploys the Fly server first, smoke-tests it, then triggers the Vercel production deploy hook.
- The server accepts protocol N and N−1, and the client also speaks N and N−1. So a new web build works against a server that is one version behind (for example after a server rollback), and a new server works with old open tabs.
- Previews always talk to staging, never to production.

**Host-failure runbook (manual, RTO about 15 minutes).** A Fly volume is tied to one physical host, so if that host fails, the machine cannot simply restart elsewhere.
1. Create a new volume and machine in the same region (`fly volumes create`, `fly machine clone` or `fly deploy`).
2. Run `litestream restore` from Tigris into `/data` before the app starts (the entrypoint does this when the database file is missing).
3. Point DNS or the Fly app at the new machine; clients rejoin through `/rejoin`.
This is rehearsed in Stage 5.

**CI (GitHub Actions):**
- **Every PR:** `turbo run lint typecheck test build`, the originality denylist check, `replay-check` over fixture journals, a sim smoke run (200 games × {4, 8, 12} players), and the 2D Playwright suite against `next build` plus a local game server.
- **PRs touching `apps/server`, `packages/protocol`, `packages/engine` or `packages/sync-client`:** also the restart tests (`kill -9`, rebase, deploy drain).
- **On `main`:** `flyctl deploy` (filtered to `apps/server/**` and `packages/**`) after the gate, a smoke test, then the Vercel deploy hook.
- **Scheduled:** nightly sim (10k games); **weekly** 1 h chaos soak on the staging machine (cron there, not on Actions runners).

**Monthly cost** (Fly list prices, checked 2026-12-22):

| Item | Friends (hobby) | If it grows |
|---|---|---|
| Vercel | $0 Hobby | $20 Pro (required if monetized) |
| Fly prod machine, shared-cpu-1x / 512 MB, always on | $3.69 list | about $7–15 (bigger or 2 machines) |
| Fly prod volume 1 GB | $0.15 | same |
| Fly staging machine 256 MB (autostop) + 1 GB volume | about $0.15–2.30 | same |
| Volume snapshots | $0 (first 10 GB free) | $0.08/GB after |
| Fly Free plan credit (personal org, card on file, up to 3 machines) | **−$5 of usage** | n/a once over |
| Tigris (Litestream) | about $0 at this size **(verify free allowance)** | a few cents |
| Egress | under $0.10 | about $1 |
| Sentry / GitHub Actions | $0 | $0 to about $26 |
| Neon / Upstash | not used | about $5–15 / a few $ |
| Domain | about $1 | about $1 |
| **Total** | **about $1–3/month** (Fly usage mostly covered by the $5 credit) | **about $35–75/month** |

**Scaling path (not needed for friends):** 2 or more Fly machines, `fly-replay` routing each room code to the machine that owns it, and a room directory in Upstash Redis. Each room still has a single owner, and the transport seam does not change.

---

## 11. Testing and quality

| Level | Tool | What must pass |
|---|---|---|
| Engine unit | Vitest 5.1 | Table-driven per rule module: rent (street, set, transit, utility), even building, breaking a large building under shortage, first-come building stock, mortgage transfer at 10%, every way out of the holding cell, triple doubles, multi-creditor debt (both split modes), raising funds while in debt, liquidation that stops at the amount owed, bankruptcy to a player or the bank, card effects, host migration, kick outcomes, end vote, pause/resume, end modes |
| Engine properties | fast-check 5 | Over random sequences drawn from `legalActions`: money conserved (players + bank + jackpot = initial + minted salary); buildings conserved; even building always holds; no negative cash outside a debt; **no dead ends** (someone always has a legal action until `gameOver`, pause excepted); serialize then parse gives the same state; `projectFor` never leaks deck order or private trades; **`projectFor` is idempotent**; `evolve` never throws on events referring to redacted entities |
| Convergence oracle | Vitest | For random runs, the client fold of the redacted event stream equals `projectFor(serverState)` for every viewer |
| Golden replays | `tools/replay-check` | Fixture and real (anonymized, with permission) journals are re-folded on every engine change. A hash change fails CI unless the goldens are updated deliberately |
| **12-bot simulation** | `tools/sim` + `@game/bots` | Nightly: 10k seeded games per preset × {2, 4, 6, 8, 10, 12} players × bot mixes (greedy, set-completer, trader, random, conservative). **Human-time model:** seconds per action type (roll, buy decision, bid, trade negotiation) plus `animBudgetMs` from the timing table, so the report gives modelled minutes. Reports median length in minutes and rounds, rounds completed within 90 min, first-set round, bankruptcy curve, cash Gini, stalemate rate and seat advantage. **CI fails on more than 15% drift** of length or stalemate rate. The time model is recalibrated from Stage 4 playtest telemetry (per-action durations logged by the server) |
| RoomRuntime | Vitest + fake monotonic clock + fake persistence | Timers and stale tokens, wall-clock jumps do not fire timers, AFK strikes to reconnect timer, timer expiry to removal, trades voided on disconnect, idempotent retry of accepts **and rejects** across a restart, debt deadline frozen while disconnected, auction `AUCTION_CLOSED` and hard cap, pacing floor, `RebaseTimers`, no-humans suspend, restore equals pre-crash state |
| **Network: sync core** (Stage 1, toy engine) | Vitest + `@game/testkit` | The real server in-process on a random port, 12 sync-client bots and 2 spectators: one `cmdId` sent 50 times has exactly one effect; seq gaps resync; **`kill -9` between journal commit and broadcast** loses nothing and doubles nothing after restart; a rejected command re-sent after restart stays rejected; a timer that falls due during the restart is rebased; two tabs on one seat supersede the older, and the superseded tab does not reconnect; a spectator sending `cmd` is disconnected; all 14 viewer hashes equal the server's once the room is quiet |
| **Network: game races** (Stage 2 on) | same harness | Two accepts or bids in the same tick produce one winner and one `STALE`/`OUTBID`; a bid after `endsAt` gets `AUCTION_CLOSED`; a client killed mid-auction or mid-trade reconnects and matches; a debtor disconnected for 70 s is not bankrupted |
| Chaos soak | `tools/chaos-proxy`, **weekly** on the staging Fly machine (cron there) | 200–2000 ms latency, 5% drops, random socket cuts, 30–120 s "phone locked" pauses. 50 rooms × 12 bots for 1 h: every game finishes, with zero hash mismatches and zero invariant failures |
| Browser E2E (2D) | Playwright 1.66 | One browser, 12 `browserContext`s (2–3 scripted, the rest Node test clients from `@game/testkit`). Create → join → start → trade → auction → bankruptcy → end. Same dice and `data-state-hash` in every context; `setOffline()` mid-trade and mid-bid; reload restores the seat; recovery link restores the seat in a fresh context; server restart mid-spec; mobile emulation at **375 px** with CPU throttle |
| Browser E2E (3D, Stage 7) | Playwright 1.66 | 2–3 browser contexts with Board3D, plus headless Node sync-clients for the other seats (software WebGL on CI runners is too slow for 12 contexts) |
| Visual | Storybook + Playwright screenshots | Board2D, panels and later Board3D at fixed fixture states, including reduced motion and a 12-token stack on one tile |
| Load | testkit or k6 | 50 × 12 rooms on 512 MB: p95 command-to-broadcast under 30 ms server-side, memory per room under 2 MB |

**CI minutes.** The repo is public (D5), so GitHub Actions on standard runners is free. The full 10k-game sim runs nightly. The soak still runs on the staging machine, because it needs a real server for an hour.

---

## 12. Security and fairness

- **The server has sole authority.** Clients send intents only, never randomness, timeouts or state.
- **Two layers of checks:** zod for shape at the edge, the engine for legality. 8 KB frame cap.
- **Abuse limits:**
  - Token bucket per connection: 20 commands/s, chat 1/s; repeated overflow disconnects.
  - Per-IP: create 5/min, join 20/min, rejoin 30/min.
- **Identity:**
  - Seat tokens are 128-bit, stored hashed, compared in constant time, and scoped to one `gameId`.
  - A room code alone can never claim a held seat.
  - Recovery links carry the token in the URL fragment, so it does not appear in server or proxy logs. Host reissue rotates the hash and invalidates the old token.
  - Spectator and admin tokens are JWTs (spectator: until game end; admin: short-lived).
  - `Origin` allowlist on the WebSocket and REST; preview origins are allowed on staging only.
- **Hidden information:**
  - Deck order and RNG state live only in `ServerSecret`, encrypted at rest and in backups.
  - `projectFor` filters every snapshot, and redaction happens at send time for every path (live, ring, journal).
  - Private trades are sent only to the two parties, with a no-leak property test.
- **Fairness:**
  - Deterministic CSPRNG, with the `sha256(seed‖salt)` commitment published at start and revealed at the end.
  - `pnpm verify <gameId>` replays the journal and confirms every die and card draw.
  - `throwSeed` is cosmetic and cannot affect results.
  - Offline seats cannot be traded with, so nobody can strip an absent player's assets.
- **Public repo (D5):**
  - Secrets live only in Fly secrets, Vercel env vars and GitHub Actions secrets, never in the repo. `.env*` is in `.gitignore`, and a gitleaks check runs in CI.
  - Dependabot and CodeQL (free for public repos) are turned on.
  - The originality denylist file is fine to publish; it holds only terms to avoid.
  - Anyone can read the server code, so fairness must not depend on hiding it. It doesn't: the seed and deck order stay server-side, and the commitment proves the rolls afterwards.
- **Chat:** length-capped, rendered as escaped text (never `dangerouslySetInnerHTML`), optional word filter, host mute and kick.
- **Ops:**
  - Admin endpoints use a separate bearer secret, are reachable only over Fly's private network or an IP allowlist, and the Colyseus inspector runs in dev only.
  - Sentry PII scrubbing is on. Logs carry room code, seat and seq only.
  - Renovate plus `pnpm audit` in CI.
- **IP:**
  - Original names, card text, tokens and art.
  - A written originality checklist in `content/REVIEW.md`, gated at Stage 6 before anyone outside the group plays.
  - **A CI denylist check** (`content/denylist.txt`, case-insensitive grep) over `packages/content`, `packages/ui`, `apps/web` and docs. It lists the trademarked game name, its space names, its mascot and edition-specific terms (for example the original name of the extra die). Generic words such as "jackpot" are reviewed by hand in `REVIEW.md` rather than banned.

---

## 13. Staged roadmap

**Order of stages.** SYNC proves the sync layer with a toy game before the rules exist; MVP and FUTURE build the engine first. **Chosen: sync first.** "Synced very well" is the requirement most likely to be gotten wrong, and the toy engine shares the same `decide`/`evolve` interface, so nothing is thrown away.

| Stage | Deliverables | Exit criteria |
|---|---|---|
| **0. Scaffolding and spikes** (3–4 days) | pnpm + Turbo monorepo with all package shells; tsconfig refs; ESLint boundary rules; denylist check; Vitest and Playwright set up; CI. Next 16.5 hello page on Vercel; Colyseus echo room on Fly prod **and staging** with volume, Litestream exec entrypoint, boot-time migrations and `/healthz`; pino and Sentry wired. **Spikes:** (a) message-only state with no Schema, acks correlated by `cmdId`; (b) custom roomId = code in 0.18; (c) `allowReconnection` from `onDrop()` and a held seat; (d) `setMetadata` full-replace behaviour; (e) use or ignore `@colyseus/database` and `@colyseus/admin` (default: ignore); (f) TS 7.1.2 with typescript-eslint and `next build`, with TS 6.x fallback for tooling; (g) better-sqlite3 13.2 prebuilt binary and Colyseus on Node 26 LTS; (h) Litestream 0.5 checkpoint settings. An ADR file records the results. | Preview URL talks to the staging WebSocket; 12 Node clients get ordered broadcasts; CI green; all **(verify)** items resolved |
| **1. Sync core with a toy engine** (1–1.5 weeks) | `protocol` envelopes; `RoomRuntime` action queue; SQLite journal and `rejected_cmds` committed before broadcast or ack; cmdId dedupe that survives restarts; seq, gap and `sync`; send-time redaction; snapshots; `ensureRoom` restore; monotonic scheduler; `RebaseTimers`; pause/resume plumbing; `sync-client` (outbox, clock offset, visibility hooks, supersede without auto-reconnect, `BroadcastChannel` handover); REST create, seat, rejoin, spectate; recovery link; per-viewer hashes. The toy engine is a dice counter with a timer and a "trade" stand-in. | Every **sync-core** scenario in §11 passes (dedupe, seq gap, `kill -9`, rejected-retry after restart, rebase, supersede, spectator `cmd`, hash convergence). Trade and auction races move to Stage 2 |
| **2. Rules engine** (2.5–3 weeks) | Full `decide`/`evolve`/`legalActions`/`projectFor`/`stateHash`; the §5.3 types; phases plus interrupt stack; trades with revisions; auctions with `AUCTION_CLOSED` and hard cap; buildings and first-come shortage; mortgages; holding cell; decks (placeholder original text); taxes; multi-creditor debt, raise funds and frozen deadlines; bankruptcy; host migration, kick, pause, end vote; no-humans suspend; end modes; pacing floor; timers and AFK; the HMAC RNG port; 40- and 60-space presets as data. **Rough playtest:** 4–6 friends play a hot-seat or `LocalTransport` game on an unstyled debug board | Unit and property tests green; engine coverage above 90%; zero invariant failures over 10k random 12-player games; game-race network scenarios pass; playtest notes captured as issues |
| **3. Bots and balance gate** (1–1.5 weeks) | `@game/bots` (5 strategies, for the sim and tests only); `tools/sim` reports with the human-time model; 48-space preset; boost die; `party12` tuned; drift gate in CI | Modelled median 12-player last-standing game about 2 h or less (p90 under 3 h), stalemate under 2%, seat advantage under 5%. Presets are **provisional** |
| **4. Playable 2D game** (2–2.5 weeks) | Landing, room code, lobby and host controls; Board2D (SVG) with follow-cam, tile list, token rings and colour+shape+initials markers; presentation queue v1 with timing table; panels for buy, auction (with RTT display), trade (partner picker), debt and mortgage; countdowns; event log; "reconnecting…" banner and away digest; per-action timing telemetry | **12 friends finish a real game on phones and laptops**; the 12-context Playwright suite passes at 375 px; telemetry recalibrates the sim's time model; presets **locked** after re-running the Stage 3 gate |
| **5. Hardening and ops** (1–1.5 weeks) | Chaos proxy and weekly soak on staging; graceful deploy, gate and server-first deploy order; admin page (rooms, connections, p95 latency, snapshot age); Litestream restore and host-failure runbook drill; uptime ping; 50×12 load test; `pnpm verify`; replay viewer | 1 h soak with zero mismatches and zero lost actions; volume restored to a new machine from Litestream with a game resumed, inside about 15 minutes |
| **6. Theme and design system** (your design skills; 2–3 weeks) | Final working title; original theme number 1 (names, card text, palette, icons); `@game/ui` tokens; Storybook fed by event logs; full lobby, HUD and panel design; trade builder (client XState); sound; accessibility (keyboard, screen-reader log, reduced motion, colour-blind-safe markers); mobile layout; **Web Push** "your turn" / "you're in an auction" alerts (on iOS only when the PWA is installed to the home screen; otherwise the reconnect timer and auto-actions cover it, and the UI says so); originality review | Themes switchable in the lobby; designers work without a server; all 12 players distinguishable on a 375 px screen; IP checklist signed off and denylist clean |
| **7. 3D board** (your 3D skills; 3–4 weeks) | `@game/board-3d`: R3F 9 + drei 10 + three 0.188 (WebGL); React/R3F peer check; layout from `board-contract`; instanced tokens and buildings; camera director (follow-active on mobile); dice on Rapier's deterministic build with face relabelling; asset pipeline with CI budgets; quality tiers; Board2D fallback | Same hashes pass; the 3D E2E suite (2–3 contexts plus Node clients) passes; 60 fps desktop, at least 30 fps mid-range Android; **zero changes to engine, protocol or server** |
| **8. Polish and extras** | Tutorial (`LocalTransport`); public replays; delayed spectator feed (if wanted); emotes; optional accounts (Better Auth + Neon, fed from the outbox); match history; more themes; multi-party trades; later a WebGPU or R3F v10 port behind `BoardViewProps` | v1.0 for the group, with runbooks |

Stages 0–5 (a solid, resilient 2D game for 12 players) come to about **9–11.5 weeks of estimates, so plan for 11–13 weeks with slack, for one developer working with an AI assistant**.

**When to add each deferred piece:**
- Postgres/Neon: accounts, or a second machine.
- Redis: more than one game-server machine.
- Vercel Pro: monetization.
- Babylon.js: only if a full engine with an editor is ever needed.

---

## 14. Risks and open questions

### Risks

| Risk | Impact | Mitigation |
|---|---|---|
| Colyseus 0.18 is "the last before 1.0", so breaking changes are coming | Medium | Colyseus sits behind `RoomRuntime` and `GameTransport`, no game state lives in Schema, and acks do not use any Colyseus request/response API. Pin 0.18.x. PartyServer escape hatch is about 300 lines |
| Message-only use of Colyseus is unusual | Medium | Stage 0 spike. Fallback: mirror a flat Schema projection without touching the engine |
| 12-player games drag on | High | Last standing chosen (D1), so the economy has to end games on its own: 45 s turn budget, boost die, auto-actions, removal after the reconnect timer, building shortage, parallel trading and building, length distribution in the balance gate, optional timed ending as a house rule, pacing floor, a "your turn" sound, tab-title alert and Web Push, balance gate with a human-time model calibrated by real playtests |
| 60-space economy is unbalanced | High | Stage 3 sim gate, Stage 2 rough playtest, and presets locked only after the Stage 4 playtest; every number is config |
| Deploy mid-game | Medium | Deploy gate (connected humans only), journal restore, `RebaseTimers`, outbox, durable rejections. Restart tests on every server/protocol/engine PR |
| Web and server versions out of step | Medium | Server deploys first, then the Vercel hook; both sides speak N and N−1; previews use staging |
| Single machine or volume lost | Low–Medium | Litestream (about 1 s at risk), daily snapshots, and a rehearsed manual runbook to a new host (RTO about 15 min). Fly auto-restart does not help if the volume's host itself fails |
| Abandoned rooms keep running | Low | No-humans suspend after 10 min, archive after 7 days, gate ignores them |
| Client/server `evolve` skew after a web deploy | Medium | `PROTOCOL_VERSION` + `ENGINE_VERSION` in `hello`, N/N−1 accepted, hash self-heal |
| iOS kills background sockets | Medium | Visibility hooks, snap-to-current, frozen debt deadlines, reconnect timer, Web Push for installed PWAs |
| Friends lose their seat token on phones | Medium | Tokens keyed by `gameId`, personal recovery link, host reissue, in-app-browser warning |
| 12 players unreadable on a phone | Medium | Follow-cam, tile list, token rings, colour+shape+initials, 375 px exit criteria in Stages 4 and 6 |
| R3F caps React below 19.4 | Low | No pin until Stage 7; check the peer range then and pin only if needed |
| 3D bundle (about 1 MB+ gzipped) on mobile | Medium | Route-level lazy load, quality tiers, Board2D fallback, CI budgets, one Rapier build where possible |
| TS 7 / pnpm 11 / Next 16.5 tooling friction | Low–Medium | Settled in Stage 0, with a fallback to TS 6.x for tooling |
| Players far from the server region (D3) | Low–Medium | Turn-based, so 250 ms is fine. Auction anti-snipe (+3 s) is far above any round trip. The bid panel shows your round trip. Move the region if most of the group is elsewhere |
| A friend's phone drops for longer than the reconnect timer | Medium | The host sets the timer length before start (up to 10 min). Deploys and restarts shift the timer. The countdown is shown to everyone, so the group can pause (`HostPause` freezes it) |
| Public repo leaks a secret | Medium | Secrets only in platform stores, gitleaks in CI, GitHub secret scanning |
| Trademark or trade-dress similarity | Legal | Original theme, names, text and art, CI denylist, plus the Stage 6 checklist. Never use the trademarked game name in code, UI or marketing |
| Vercel Hobby is non-commercial | Low | Move to Pro, or serve Next from Fly, if monetized |

### Where the research is unverified or conflicts (settle in Stage 0)

- TS 7.1.2 compatibility with typescript-eslint and `next build`'s type check.
- better-sqlite3 13.2 prebuilt binaries for Node 26 and the Fly base image.
- Colyseus 0.18 custom roomId recipe, `onDrop` reconnection and `setMetadata` replace behaviour (to be confirmed in the spike).
- Litestream 0.5 recommended checkpoint settings.
- Tigris free allowance.
- pnpm 12 maturity (staying on 11).
- Resolved on 2026-12-22: Node 26 is LTS; Playwright is 1.66.x; Fly shared-cpu-1x/512 MB is $3.69 and the Free plan includes $5 of usage; versions of better-sqlite3, Litestream, jose, pino, Sentry and better-auth are pinned in §3; Vitest is 5.1.2.

### Open questions

Answered on 2026-12-23. See "Product decisions" at the top: last player standing (D1), reconnect timer then removal with no bots (D2), players worldwide (D3), theme in Stage 6 (D4), public repo (D5).

Still open. Defaults in bold apply unless you change them:

1. **Trade visibility:** **public, like a real table, with private trades as a house rule**, or private by default?
2. **Boost die on by default at 10+ players:** **yes** / no.
3. **Reconnect timer default:** **3 minutes**, host-adjustable from 1 to 10.
4. **License for the public repo** (Stage 0): MIT, or source-available with all rights reserved?
5. Theme direction and working title (Stage 6).

---

## Appendix: Review notes

All 35 critique items were applied, with these exceptions and corrections:

- **Item 5 (React pin).** The critique said there is no source for an R3F peer cap at 19.4. That is wrong: `npm view @react-three/fiber@9.8.2 peerDependencies` shows `react: '>=19 <19.4'`. Its advice still holds, though. React 3D is not needed until Stage 7, React's latest is 19.3.1 and Next 16.5.3 accepts any React 19, so the hard pin was removed and replaced by a Stage 7 check.
- **Item 34 (timeline arithmetic).** The critique said the stage estimates add up to 8.5–11.5 weeks. The original Stage 0–5 estimates actually add up to about 7.6–9.8 weeks, so "8–10 weeks" was consistent. The estimate was still raised, to 9–11.5 weeks plus slack (11–13 weeks to plan for), because this revision adds scope: the Stage 2 playtest, staging, durable rejections, host controls, mobile layout work and the recalibration step. The package-count fix (13 packages, 3 apps, 3 tools) was applied.
- **Item 1 (Node 26).** Confirmed against nodejs.org: 26.x has been LTS ("Lithium") since 26.13.0 on 2026-10-28; the current release is 26.15.1.
- **Item 3 (Vercel WebSockets).** Confirmed against the Vercel docs: available on all plans, and a connection closes when the function reaches its maximum duration. The exact duration was not re-checked, so the plan says "maximum duration" instead of "about 5 minutes".
- **Item 4 (Fly pricing).** Confirmed against the Fly pricing page: shared-cpu-1x/512 MB is $3.69/month, the Free plan includes $5 of usage a month with a card (personal org, up to 3 machines), and the first 10 GB of snapshots are free. The page lists shared-cpu-2x only at 2 GB.
- **Item 6 (Colyseus 0.18).** `@colyseus/database` and `@colyseus/admin` exist at 0.18.8. The `onDrop` and `setMetadata` behaviour came from the critique's cited migration guide and were not re-read; they are listed as Stage 0 spike items.
- **Item 33 (Rapier).** Confirmed that `@dimforge/rapier3d-deterministic-compat` 0.21.0 exists. Using it next to `@react-three/rapier` (which depends on rapier3d-compat 0.19.2) means two Rapier builds, so a Stage 7 decision on this was added.
- **Item 2 (TS 7 API).** Not checked independently. It was turned into a concrete Stage 0 spike with a fallback, which is safe whether or not the claim is accurate. 7.1.2 is confirmed as the latest on npm.
- **Item 12 (building shortage).** First come, first served in queue order was chosen over a request window. The `buildingShortage` interrupt and the building auction lot were removed.
- **Item 27 (spectator delay).** The delayed feed was dropped from v1 and deferred to Stage 8, not rebuilt as a separate stream.
- **Item 22 (time budget).** The default became 15 rounds or 90 minutes (consistent with about 30 s per turn × 12 players), the turn budget became 45 s, and the roll and buy timers were cut to 15 s to fit. *(Superseded on 2026-12-23 by D1: last player standing. The 45 s turn budget and 15 s timers stay.)*
- **Other version corrections** from the registry check: Playwright 1.66.x (not 1.65), better-sqlite3 13.2.0, jose 6.3.1, pino 10.4.0, Sentry 11.29.0, better-auth 1.7.31, Litestream 0.5.21, drizzle-orm 0.45.4.