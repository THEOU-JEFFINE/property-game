# ADR 0004: Stage 2 rules engine

- **Status:** accepted (the playtest is still to run)
- **Date:** 2026-12-24
- **Context:** Plan §13, Stage 2: the full rules engine, with the server, client and debug board running on it, and a rough playtest. The contract is [stage2-design.md](../stage2-design.md). Its decisions are listed in its §12. This record covers how the exit criteria are proven and where the build differs from the plan.

## Exit criteria

Evidence re-checked on 2026-12-25 after the gap closure (below), with one end-to-end `pnpm run ci` (turbo cache off, `TURBO_FORCE=true`).

| Criterion (plan §13) | Evidence | Result |
|---|---|---|
| Unit and property tests green | `pnpm run ci` on 2026-12-25: denylist (270 files clean), lint, `check:boundaries` (50 probes), `check:phases`, typecheck 18/18, tests, build. Tests: engine 28 files / 687, server 13 files / 107, sync-client 38, content 15, protocol 9, db 5, testkit 4, sim 3 (the 200-game slice). | green, 2 min 20 s |
| Engine coverage above 90% | `pnpm --filter @game/engine test` (thresholds 90 on all four; `src/testing` is not counted). | 96.46% statements, 93.93% branches, 98.38% functions, 99.04% lines; `hash.ts` 100% |
| Zero invariant failures over 10k random 12-player games | `.github/workflows/nightly.yml` runs `invariants:10k` nightly and on demand in 10 shards (seeds 1-10000, `--every 1`). Locally on 2026-12-25, after the D2 change: `pnpm --filter @game/sim invariants:10k -- --games 1000 --shards 8 --seed 1 --every 1 --players 12`. | **1,000 games (seeds 1-1000): 0 failures, 0 dead ends, 0 capped, 1,000 reached gameOver** (772 last player standing, 228 end vote), 50 private-trade games with the convergence oracle, 6,804,809 steps, median 32-39 rounds per shard, 8 min 31 s wall (62 CPU-min). The full 10k has not been re-run since the D2 change; the last complete 10k run (2026-12-24, before D2) had 0 failures. The first nightly run is the 10k evidence. |
| Game-race network scenarios pass | `apps/server/test/game-races.test.ts`. R6b uses the default 3 min reconnect timer. R11 also checks the finished-room REST paths. | in the 107/107 server run above |
| Playtest notes captured as issues | [PLAYTEST.md](../PLAYTEST.md) and the `.github/ISSUE_TEMPLATE/playtest.md` template | **open:** the playtest has not happened |

Also run on 2026-12-25 after `pnpm run ci`: `pnpm e2e` 4/4 (desktop and Pixel 7: two browsers in sync with reload, and hot-seat with reload and resume), and `bash apps/server/scripts/docker-smoke.sh`, which printed OK (production refusals, boot, `/healthz`, Litestream replicate and restore). Not re-run: the server suite three times in a row (last done 2026-12-24, 107/107 three times).

### Game races (plan §11 "Network: game races")

The real server runs in the test process, with `@game/testkit` bots on `ColyseusTransport` (`strictHash: true`) and a spectator. A "warp clock" (real time plus a jump the test controls, polled timers that can be held) lets long deadlines pass in a moment. Every test ends by checking that all viewer hashes equal the server's.

| Test | What it proves |
|---|---|
| R1 | Two accepts of one trade revision in the same tick: one executes, the other gets `STALE`. One `TradeExecuted` in the journal. |
| R2 | Two equal bids in the same tick: one wins, the other gets `OUTBID`. |
| R3 | A bid decided after `endsAt` but before the auction's Timeout ran gets `AUCTION_CLOSED`. The lot then closes with no winner. |
| R4 | A client killed mid-auction (socket cut with no close frame, SDK reconnect off, so the server holds the seat) reconnects with a fresh transport inside the grace. The new socket supersedes the held one. It sees the bid made while it was away, matches, and bids again. |
| R4b | The same kill, but the clock passes the 3 s disconnect grace first: the bidder is auto-passed with an AFK strike, then reconnects and matches. |
| R5 | A client killed mid-trade (same hard kill) reconnects, sees the counter-offer made while it was away, matches, and accepts it. |
| R6 | A debtor disconnected for 70 s: the debt deadline is frozen, nobody goes bankrupt, the player stays active. On return the deadline runs again. |
| R6b | A debtor who stays away (default 3 min reconnect timer, D2) is removed by the reconnect timer. Nothing is sold and there is no debt timeout before that. |
| R7 | Reconnect timer expiry: `PlayerRemoved{reconnectTimeout}` and `PlayerBankrupt{to: bank}`. |
| R8 | `HostReissueSeat`: the new token is only in the host's ack, the old socket closes with 4105, the token is never in the journal, and a retried `cmdId` gets `STALE`. |
| R9 | The host pauses and drops. Nothing moves for 50 s. After 60 s seat 1 is host on every client and can resume. |
| R10 | Pause and resume shift every deadline (turn, trade) by `GameResumed.deltaMs` on every client. Nothing fires during a 300 s pause. |
| R11 | A full 12-bot game with weighted random legal actions, with deadlines fired by the clock, runs to gameOver (about 15,000 commands, about 36 rounds). 11 bankruptcies, last player standing, 12 players and 2 spectators match, the seed reveal verifies against the commitment. |

### Stage 1 scenarios on the real engine

`apps/server/test/sync-core.test.ts` keeps S1-S8 under the same names, with the substitutions of design §10.7. S1 sends one `SetReady` 50 times. S2, S2b, S3 and S6-S8 use random `legalActions` play with 12 bots. S4 sends `Roll` in the lobby (`ILLEGAL_PHASE`, stored). S5 sets `rollMs: 2000` with `HostSetRules`. "Private card" became "private trade never reaches other viewers" with `privateTrades: true`.

### Browser

`e2e/game.spec.ts`, desktop and Pixel 7:

- Two contexts create and join, the host starts, and the players roll, buy and end turns until a property is owned. Both show the same seq and `data-state-hash`. A reload keeps the seat, and the seat link moves it to a fresh context.
- Hot-seat: two players on one screen play until a property is bought and a turn ended.

`bash apps/server/scripts/docker-smoke.sh` passes on the new image.

## Decisions

1. **The design note's §12 decisions stand** (D1-D35), except D27 (frozen debts), which was revised to follow product decision D2 (see "Gap closure"). The rules-level ones are not repeated here.
2. **Seed commitment is `sha256(seed || salt)`** with a 16-byte salt, as the plan says. This fixes ADR 0003 #11. The seed and salt are revealed in `GameEnded.seedReveal` and stored in `rooms.seed_reveal`, and `verifySeedReveal` checks it (R11 does over the network).
3. **decide runs only on the server, in engine tests and tools, and in `LocalTransport`.** The random-play driver and invariant checker (which call decide) are not in the engine's main entry: they are the subpath export `@game/engine/testing`, and ESLint lets only `tools/sim` import it (engine tests use a relative path). In `apps/web`, `packages/sync-client` and `packages/testkit`, ESLint bans `decide` and `finalize` from `@game/engine` (named imports, namespace imports, re-exports, and `import()`/`require`). The one allowance, written out in `eslint.config.mjs` as `decideAllowed`: `packages/sync-client/src/local.ts` (LocalTransport) and the test fakes of sync-client and testkit. Hot-seat play in the web app goes through `LocalTransport`. `pnpm check:boundaries` lints 50 probe files to prove each ban and each allowance.
4. **The journal actor is the playerId**, not the seat. The ring rebuild maps it back to a seat for `Cause.by`.
5. **Snapshots on `TurnStarted`** (the Stage 1 `TurnEnded` trigger no longer exists), plus every N seqs.
6. **`RuntimeLimits.animBudgetMs`** (default null, the engine's pacing) lets network tests turn the pacing floor off. Production is unchanged.
7. **testkit random play takes a `weight`.** Uniform random play never ends a game: over 16,000 commands, 12 bots mostly proposed, countered and withdrew trades and were still in round 3. R11 weights turn commands 20, building 5, other commands 0.5 and conceding 0.05, like the sim's `mixed` profile.
8. **Network race tests use a warp clock** instead of real waits. R3 holds the server's timers, because a late arrival over a real network cannot be timed reliably.

## Deviations from the plan

- **Silent connected bidders are not auto-passed and get no AFK strike** (design D12). Disconnected bidders are auto-passed with a strike, as D2 says. Kept on purpose: a connected player who lets an auction run out is declining, and striking them would push players who skip auctions toward AFK removal.
- **"Net worth below the debt" is read as "liquidation value below the debt"** (design D14).
- **A debtor who drops and reconnects more than once can be liquidated while away.** Under D2 (see "Gap closure" below) one drop always waits for the reconnect timer. The `hardDeadlineAt` cap (opened + raise-funds time + reconnect timer) still applies, so a debtor who cycles can hold the table for at most that long, and the debt then falls due even if they are offline at that moment.
- **The table can wait up to one reconnect timer** (default 3 min) for an absent debtor. The host can kick sooner.
- **Rooms from the toy engine are refused at restore** with an engine-version message. Old data dirs need wiping; there is no migration.

## Gap closure (2026-12-25)

A completeness check against the plan's exit criteria found eight gaps. What was done for each:

| # | Gap | Resolution | Test |
|---|---|---|---|
| 1 | No playtest, no issues filed | **Still open.** It needs 4-6 people with [PLAYTEST.md](../PLAYTEST.md); an agent cannot run it. | - |
| 2 | Frozen debts capped at 90 s, against product decision D2 | Follows D2 now. `DEBT_FREEZE_MS` is gone. A frozen debt is listed only at `hardDeadlineAt`, which is now opened + raise-funds time + `afk.reconnectMs`. One drop while the debt runs always hits the reconnect timer first (`removeAt = now + reconnectMs`, and now is before the debt deadline), so nothing is sold while the debtor is away and removal bankrupts them to the bank. The cap still stops drop/reconnect cycling. Design §5.14 and D27 revised. | engine `debt.test.ts` "a frozen debt waits for the debtor (D2)", "still falls due at its hard deadline"; `connection.test.ts`; `review-fixes.test.ts` cycling test; server R6b with the default 3 min timer |
| 3 | No Mermaid phase diagram from a static table (plan §5.2) | `packages/engine/src/phases.ts` holds `PHASE_TRANSITIONS` (flow, turn passes, game ends). `pnpm phases` writes [docs/phases.md](../phases.md); `pnpm check:phases` fails CI when it is stale. | `phases.test.ts`: 300 random games make no transition outside the table and reach every flow edge |
| 4 | `apps/web` could import the `testing` namespace (its driver calls decide) | Export-path split plus lint. `testing` is gone from `@game/engine`'s main entry; the driver is the subpath `@game/engine/testing`, which ESLint allows only in `tools/sim`. Web, sync-client and testkit may not import `decide`/`finalize` by name, namespace, re-export or dynamic `import()`. The allowance is explicit and narrow (`decideAllowed`: `sync-client/src/local.ts` and test fakes). `scripts/check-boundaries.mjs` (`pnpm check:boundaries`, in `pnpm run ci` and CI) lints 50 probes: every ban in four client paths, `local.ts` may run decide but not import the driver, the server may run decide but not import the driver, `tools/sim` may import the driver, and the web app may import `LocalTransport`. | `pnpm check:boundaries` |
| 5 | 10k invariant run was manual | `pnpm --filter @game/sim invariants:10k` runs it in parallel shards and merges the reports (`tools/sim/src/shards.ts`). `.github/workflows/nightly.yml` (schedule and `workflow_dispatch`) runs it as 10 matrix shards of 1,000 seeds (`--shard-index`), each split into 4 processes (`--parallel 4`), uploads each shard's log, and a `summary` job is red if any shard is. The 200-game slice (`tools/sim/test`) stays in every `pnpm test`. | the run below |
| 6 | Coverage gate counted `src/testing`; `hash.ts` at 68% / 53% | `src/testing/**` (driver, invariant checker) is excluded from the gate. New `hash.test.ts`: published FNV-1a 64 vectors ("", a, b, c, foo, foobar, chongo), UTF-8 vectors from an independent implementation, a BigInt reference with fast-check, and canonical JSON key order (code-unit order at every depth, `"10"` before `"9"`), nesting, numbers (-0, exponents, float rounding), unicode and control escapes in keys and values. Also `rng.test.ts`. `hash.ts` is now 100%. | coverage below |
| 7 | e2e, docker-smoke and full `pnpm run ci` not re-run | Re-run on 2026-12-25; results under "Exit criteria". | - |
| 8a | Protocol accepted only v3 | The rule is in code: `SUPPORTED_PROTOCOL_VERSIONS = [N-1, N]` filtered to `>= MIN_COMPATIBLE_PROTOCOL` (3). Today that is `[3]`; v4 will accept v3 with no change. | protocol "accepts N and N-1 but never below..." |
| 8b | `NOT_YET` rejections were stored | `NOT_YET` is transient (not stored, not re-sent by the outbox), so a client whose clock was behind can send the same `cmdId` again. | runtime `rules.test.ts` pacing floor test re-sends the same cmdId |
| 8c | No `game_results` table | Migration `0002_stage2` adds it. The `GameEnded` journal row writes it in the same transaction (winners, reason, net worths, rounds, duration). | `sqlitePersistence.test.ts` commit extras; R11 |
| 8d | REST rejoin of a finished room was 404 | Rejoin answers 410 `GAME_ENDED` (sync-client `GameEndedError`). New `GET /rooms/:code/result` returns the outcome, names and seed reveal; the debug board shows it after a reload. | R11 checks 410, the result body and 404 for an unknown code |
| 8e | Hot-seat lost on reload | `LocalTransport.save()` / `restore()`. The debug board saves to `localStorage` after every change and offers "Resume saved table". The restored RNG is seeded from (seed, seq), and `RebaseTimers` shifts deadlines by the time away. | sync-client "LocalTransport save and restore"; e2e hot-seat reloads and resumes |
| 8f | Silent connected bidders not auto-passed | Kept (D12), see deviations. | - |

Still open after the gap closure:

- The playtest (gap 1).
- The 10k invariant run on the current code: 1,000 games were re-run locally; the full 10,000 is left to the first run of `nightly.yml` (or `workflow_dispatch`).
- Gap 2 (frozen debts): the working tree follows D2 (no 90 s cap), but the choice is waiting for the user's confirmation. It was not changed again in this pass.
- `nightly.yml` has not run on GitHub yet: the workflow is uncommitted. Its YAML parses and the shard and `--parallel` split was checked locally (seeds 5-8 as shard 1 of 2 in 2 processes).

## Review fixes

An adversarial review of the Stage 2 build confirmed 15 bugs, numbered here in the review's order. Each is fixed at the cause and has a regression test. Most engine regressions are in `packages/engine/test/review-fixes.test.ts`.

| # | Bug | Fix | Test |
|---|---|---|---|
| 1 | The text of utility card a09 said "roll and pay 1x the roll", but without `reroll` the engine charges the usual utility rent from the last dice (4 to 20 times as much). | `placeholder.ts` says "roll" only for `reroll` cards. Other utility cards say "pay rent as usual" (or "pay Nx the usual rent"). | content: "says 'roll' on a utility card only when the engine rolls fresh dice" |
| 2 | `ResolveMortgageTransfer` accepted `payOffNow` with no cash. The property was unmortgaged on credit, could be traded away, and the bank was never paid. | `payOffNow` is `INSUFFICIENT_FUNDS` while the actor is in debt or short of the total cost. `legalMortgageTransfer` agrees. | mortgage transfer block |
| 3 | A solvent debtor who conceded sent everything to the bank, so the creditor got nothing. | A solvent concession first runs `liquidateUpTo` and `settleDebts`, as removal does, and then goes bankrupt (to the bank, or to the creditor if anything is still owed). | "liquidates and pays p1 before going bankrupt to the bank" |
| 4 | A debtor could give the whole estate to an ally in a one-sided trade, then let the debt time out. | `offerError`: a side with an open debt gives no cash, and for any asset it gives it must receive cash of at least the mortgage value of the unmortgaged properties it gives. Since void re-runs `offerError`, an open gift is voided once its giver goes into debt. The canned proposal to a debtor now checks the cash it offers. | debtor trade block |
| 5 | Dropping and reconnecting before each 90 s freeze cap held a debt, and the table, open forever. | `Debt.hardDeadlineAt = opened + raiseFundsMs + afk.reconnectMs` (first written with a 90 s `DEBT_FREEZE_MS`, replaced per D2; see gap 2). Only pauses and rebases shift it, and the listed debt deadline is never later. Protocol `Debt` gained the field. | "falls due at the hard deadline however often the debtor cycles" |
| 6 | A bankruptcy that closed an auction started the next queued lot with the bankrupt player still eligible, so that lot could never close early. | `bankrupt()` calls `removeFromAuction` again after `PlayerBankrupt`. | auction block |
| 7 | A host who went bankrupt while nobody else was connected kept the role. Nobody could pause or kick for the rest of the game. | On connect, the role passes to `hostCandidate` whenever the host is not active (bankrupt or left), not only when they left. | `host.test.ts` "keeps it when nobody else is connected..." (now expects the handover) |
| 8 | With `privateTrades`, `cause.by` on every viewer's batch, and a public `AfkReset`, named who proposed, countered or rejected. | `RoomRuntime` leaves `cause` off a batch whose events were redacted for that viewer, live (`broadcast`) and in catch-up (`toBatch`). With `privateTrades`, propose, counter, reject and withdraw emit no `AfkReset` (an accepted public command resets strikes later). | runtime `rules.test.ts` "a non-party's batch carries no cause", engine "no public AfkReset" |
| 9 | A non-party could read a private trade's revision from the `STALE` text (`trade is at revision N`). | `liveTrade` checks the party before the revision and expiry. With `privateTrades` a non-party gets the same `STALE` "that trade is closed" as for an unknown id. | "a non-party gets the same STALE as for an unknown trade" |
| 10 | Design §8 said revision counts stay private, but each counter is another `TradeActivity` and `TradeExecuted` carries the revision. | Design §8 now says the count is public. Every hidden command is a new seq, so a stand-in could not hide it anyway. The design also notes the known inference when a party's trades are voided in the same batch as their disconnect or bankruptcy. | docs only |
| 11 | Random play never sent `CounterTrade` (no legal function made one), never traded release passes, and the reshuffle path was not shown to run. | `legalTrade` adds a canned counter (same items, 1 more cash for the actor) and a canned 50-cash offer for a partner's release pass. | `invariants.test.ts` "random play reaches counters, release-pass trades and deck reshuffles", updated `legalTrade` table |
| 12 | The 10k run checked no information hiding (party12 has public trades, so `views` skipped everything), and the `deckOrder`/`seedReveal` walk looked only at `GameState`, where those keys cannot be. | The checker now checks every step's sent events per viewer: no secret key outside `GameEnded`, `GameEnded` only at gameOver, equal event counts, and no `TradeUpdated` to a non-party. A new `converge` option folds every viewer's redacted events (the convergence oracle) and compares them every `convergeEvery` steps and at gameOver. The sim runs one seed in 20 with `privateTrades` and the oracle (`--private-every`). | `checker.test.ts` invariants 9 and 10, sim `privateGames` |
| 13 | A host who reissued their own seat locked themselves out at the next reload or REST rejoin. The client kept the dead token. | `ColyseusTransport` adopts `ack.seatToken` for its own seat, in the role and in storage. Reissuing your own seat stays allowed, since it is how a host kills a leaked link. | sync-client "a host who reissues their own seat keeps the new token" |
| 14 | During a pause, `RebaseTimers` did nothing, so a restart's downtime ate into the 60 s host-migrate window. | `RebaseTimers` now applies while paused. `shiftDeadlines` also moves `pause.since`, so the later `GameResumed` leaves out the downtime and the total shift is the same. | core "RebaseTimers while paused with the host away" |
| 15 | R4 and R5 closed clients gracefully, so the hard-drop path (onDrop, reconnect hold, superseding a held socket) never ran in the race tests, and no bidder was auto-passed mid-auction. | R4 and R5 cut the socket with no close frame (`cutSocket`, SDK reconnect off) and check the hold and that it is superseded. The new R4b passes the disconnect grace first and checks the auto-pass and strike. | R4, R4b, R5 |

Other choices made along the way:

- `ENGINE_VERSION` stays 2. `Debt` gained a required field, but Stage 2 is unreleased, so stored dev rooms from before this fix need wiping, as noted for v2 under deviations.
- Under `--every 1`, private sim games hash their views every 25 steps, not every step. Hashing 13 views on every step made those games about 100 times slower. Folding still runs on every step, so a divergence is still caught at the next sample.

### Results after the fixes (2026-12-24, before the gap closure)

- `pnpm run ci`: green. Denylist 259 files clean, lint, typecheck, build. Tests: engine 632, server 107, sync-client 36, content 15, protocol 8, db 5, testkit 4, sim 3.
- Server suite 3 times in a row: 107/107, 107/107, 107/107.
- Engine coverage: 95.31% statements, 92.13% branches, 98.33% functions, 98.24% lines.
- 10k invariant run (`--games 1000 --players 12 --every 1`, seeds 1-10 000 in 10 shards): 10,000 games, 0 failures, 0 dead ends, 0 capped, all reached gameOver (7,933 last player standing, 2,067 end vote), 500 private-trade games with the convergence oracle, 70,013,154 steps checked, median 35-37 rounds per shard. About 1 h 53 min wall time with the shards in parallel.
- `pnpm e2e`: 4/4 (desktop and phone: two browsers in sync with reload, and hot-seat).
- `bash apps/server/scripts/docker-smoke.sh`: OK.

## Facts learned

- Under CPU load (the whole server suite in parallel), a 3-player game with no starting cash often has two debts open at once. The first version of R6b assumed only one and failed in 3 of 3 full-suite runs while passing on its own. It now checks only the debtor's own events and deadlines.
- Random 12-player games over the network take about 45 s to finish in-process (about 15,000 commands). Fast enough for every CI run.
