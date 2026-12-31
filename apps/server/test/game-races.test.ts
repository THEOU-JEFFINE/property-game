// Game-race network scenarios (docs/stage2-design.md §11.6): the real server in-process,
// testkit bots with strictHash, and a warp clock so long deadlines pass in a moment.
import { nextDeadlines, nextTimer, type Command, type GameEvent, type GameState, type Interrupt, type RulesOverrides } from "@game/engine";
import { Close } from "@game/protocol";
import { ColyseusTransport, GameEndedError, RestClient, memoryStorage } from "@game/sync-client";
import { expectHashesMatch, randomActions, sendTogether, spawnTable, startGame, waitQuiet, withTimeout, type Bot, type Table, type Watcher } from "@game/testkit";
import { afterEach, describe, expect, it } from "vitest";
import { verifySeedReveal } from "../src/crypto/hmacRng";
import { matchMaker } from "@colyseus/core";
import { boot, cutSocket, rawJoin, readJournal, rest, sleep, tempDataDir, until, warpClock, type Booted, type RawPlayer, type Warp } from "./harness";

const SCALE = { restLimitScale: 10 };
// No pacing floor, and room for stale picks in the stored-rejection bucket.
const LIMITS = { animBudgetMs: 0, rejectBurst: 1000, rejectRatePerSec: 1000 };
// Turn timers long enough that only the deadline a test is about can fire.
const CALM_TIMERS = { rollMs: 600_000, decideMs: 600_000, turnBudgetMs: 1_800_000 };

let srv: Booted | null = null;
let warp: Warp | null = null;
const tables: Table[] = [];
const extras: ColyseusTransport[] = [];
const raws: RawPlayer[] = [];

afterEach(async () => {
  await Promise.all(tables.splice(0).map((t) => t.close().catch(() => {})));
  await Promise.all(extras.splice(0).map((t) => t.close().catch(() => {})));
  await Promise.all(raws.splice(0).map((r) => r.room.leave().catch(() => {})));
  await srv?.stop(0);
  srv = null;
  warp?.stop();
  warp = null;
});

const runtime = (t: Table) => srv!.registry.byCode(t.code)!;
const serverState = (t: Table): GameState => runtime(t).debugState().state;
const pid = (b: Bot) => b.playerId!;
const top = (s: GameState): Interrupt | undefined => s.pending.at(-1);
const journalEvents = (t: Table): GameEvent[] => readJournal(srv!.dataDir, t.gameId).flatMap((j) => j.events);

async function game(players: number, overrides: RulesOverrides = {}, spectators = 1): Promise<Table> {
  warp = warpClock();
  srv = await boot(tempDataDir(), undefined, 10, SCALE, { limits: LIMITS, clock: warp.clock, scheduler: warp.scheduler });
  const t = await spawnTable({ api: srv.http, rt: srv.ws, players, spectators });
  tables.push(t);
  const timers = { ...CALM_TIMERS, ...(overrides.timers ?? {}) };
  await startGame(t, { rules: { type: "HostSetRules", preset: "auto", overrides: { ...overrides, timers } } });
  await quiet(t);
  return t;
}

const quiet = (t: Table, watchers: Watcher[] = t.all, quietMs = 250) => waitQuiet(watchers, { headSeq: () => runtime(t).seq, timeoutMs: 15_000, quietMs });

async function ok(bot: Bot, cmd: Command): Promise<number> {
  const a = await withTimeout(bot.send(cmd).ack, 10_000, `${bot.name} ${cmd.type}`);
  if (!a.ok) throw new Error(`${bot.name} ${cmd.type}: ${a.error.code} ${a.error.msg}`);
  return a.seq;
}

/** Plays the most preferred legal command of any bot until done(server state). */
async function drive(t: Table, prefer: Command["type"][], done: (s: GameState) => boolean, maxSteps = 800) {
  for (let i = 0; i < maxSteps; i++) {
    if (done(serverState(t))) return;
    let pick: { b: Bot; cmd: Command } | null = null;
    for (const type of prefer) {
      for (const b of t.players) {
        if (b.t.status !== "live") continue;
        const cmd = b.legal().find((c) => c.type === type);
        if (cmd) {
          pick = { b, cmd };
          break;
        }
      }
      if (pick) break;
    }
    if (pick) await withTimeout(pick.b.send(pick.cmd).ack, 10_000, `${pick.b.name} ${pick.cmd.type}`);
    else await sleep(50);
    await quiet(
      t,
      t.players.filter((b) => b.t.status === "live"),
      20,
    );
  }
  throw new Error("drive: condition not reached");
}

const BUYING: Command["type"][] = ["Buy", "ChooseShuttle", "PayCellFine", "Roll", "EndTurn"];
const DECLINING: Command["type"][] = ["Decline", "ChooseShuttle", "PayCellFine", "Roll", "EndTurn"];

/** Someone owns a property. Returns [owner, a non-owner with a canned offer for it]. */
async function ownedPair(t: Table): Promise<[Bot, Bot, Extract<Command, { type: "ProposeTrade" }>]> {
  await drive(t, BUYING, (s) => Object.values(s.properties).some((p) => p.owner !== null));
  const s = serverState(t);
  const owner = t.players.find((b) => Object.values(s.properties).some((p) => p.owner === pid(b)))!;
  const isOffer = (c: Command): c is Extract<Command, { type: "ProposeTrade" }> => c.type === "ProposeTrade" && c.to === pid(owner);
  const from = t.players.find((b) => b !== owner && b.legal().some(isOffer))!;
  return [owner, from, from.legal().find(isOffer)!];
}

/** An auction is on top of the stack. Returns it. */
async function openAuction(t: Table) {
  await drive(t, DECLINING, (s) => top(s)?.kind === "auction");
  const it = top(serverState(t))!;
  if (it.kind !== "auction") throw new Error("no auction");
  return it.auction;
}

const minBid = (b: Bot) =>
  b
    .legal()
    .filter((c): c is Extract<Command, { type: "PlaceBid" }> => c.type === "PlaceBid")
    .sort((x, y) => x.amount - y.amount)[0];

/** A fresh client for a bot's seat (the old one is gone). */
async function reconnect(t: Table, b: Bot): Promise<Watcher> {
  const tr = await ColyseusTransport.connect({
    api: srv!.http,
    rt: srv!.ws,
    code: t.code,
    gameId: t.gameId,
    seatToken: b.seatToken,
    storage: memoryStorage(),
    bc: null,
    visibility: false,
    strictHash: true,
  });
  extras.push(tr);
  const w: Watcher = { name: `${b.name}-again`, t: tr, errors: [] };
  tr.onError((e) => w.errors.push(e));
  return w;
}

const connected = (t: Table, b: Bot) => serverState(t).players.find((p) => p.id === pid(b))!.conn.connected;

/** The GameRoom's connection for a session (test access to private fields). */
const roomConn = (t: Table, sessionId: string) =>
  (matchMaker.getLocalRoomById(t.code) as unknown as { conns: Map<string, { hold: unknown }> }).conns.get(sessionId);

/**
 * Kills a bot's client like a crashed tab: the socket dies with no close frame (so the
 * server's onDrop runs and holds the seat for an SDK reconnect) and the client never comes back.
 */
async function killBot(t: Table, b: Bot): Promise<string> {
  const holders = (runtime(t) as unknown as { holders: Map<number, { connId: string }> }).holders;
  const sessionId = holders.get(b.seat)!.connId;
  (b.t as unknown as { link: { disableReconnect(): void } }).link.disableReconnect();
  cutSocket(t.code, sessionId);
  await until(() => !!roomConn(t, sessionId)?.hold, 5000, `${b.name} held`);
  // The dead client's own close never reaches the server.
  await b.t.close();
  expect(roomConn(t, sessionId)?.hold).toBeTruthy();
  return sessionId;
}

/** Closes a bot's client and waits (warping past the grace) until the server marks it away. */
async function dropBot(t: Table, b: Bot) {
  await b.t.close();
  warp!.advance(3_100);
  await until(() => !connected(t, b), 5000, `${b.name} marked away`);
}

function hashesMatch(t: Table, watchers: Watcher[]) {
  expectHashesMatch(watchers, (v) => runtime(t).viewerHash(v));
  expect(watchers.flatMap((w) => w.errors)).toEqual([]);
}

describe("network: game races", () => {
  it("R1 two accepts of one trade revision in the same tick: one executes, the other gets STALE", async () => {
    const t = await game(3);
    const [owner, from, offer] = await ownedPair(t);
    await ok(from, offer);
    await quiet(t);
    const trade = Object.values(serverState(t).trades)[0]!;
    const accept: Command = { type: "AcceptTrade", tradeId: trade.id, revision: trade.revision };
    const acks = await sendTogether([
      [owner, accept],
      [owner, accept],
    ]);
    const codes = acks.map((a) => (a.ok ? "ok" : a.error.code)).sort();
    expect(codes).toEqual(["STALE", "ok"]);
    expect(journalEvents(t).filter((e) => e.e === "TradeExecuted")).toHaveLength(1);
    await quiet(t);
    expect(serverState(t).properties[offer.get.properties[0]!]!.owner).toBe(pid(from));
    hashesMatch(t, t.all);
  }, 60_000);

  it("R2 two bids in the same tick: one wins, the other gets OUTBID", async () => {
    const t = await game(3);
    await openAuction(t);
    const [a, b] = t.players.filter((x) => minBid(x) !== undefined);
    expect(a && b).toBeTruthy();
    const bid = minBid(a!)!;
    expect(minBid(b!)!.amount).toBe(bid.amount);
    const acks = await sendTogether([
      [a!, bid],
      [b!, bid],
    ]);
    const codes = acks.map((x) => (x.ok ? "ok" : x.error.code));
    expect([...codes].sort()).toEqual(["OUTBID", "ok"]);
    const winner = codes[0] === "ok" ? a! : b!;
    await quiet(t);
    const it = top(serverState(t))!;
    expect(it.kind === "auction" && it.auction.high).toEqual({ by: pid(winner), amount: bid.amount });
    hashesMatch(t, t.all);
  }, 60_000);

  it("R3 a bid after endsAt gets AUCTION_CLOSED even if sent before", async () => {
    const t = await game(3);
    const auction = await openAuction(t);
    const bidder = t.players.find((x) => minBid(x) !== undefined)!;
    // The bid leaves the client "in time" (its clock is behind) but is decided after
    // endsAt, before the server's Timeout for the auction has run.
    warp!.hold(true);
    warp!.advance(auction.endsAt - runtime(t).roomNow() + 50);
    const bid = minBid(bidder)!;
    const ack = await withTimeout(bidder.send(bid).ack, 10_000, "late bid");
    expect(ack).toMatchObject({ ok: false, error: { code: "AUCTION_CLOSED" } });
    warp!.hold(false);
    await until(() => journalEvents(t).some((e) => e.e === "AuctionEnded" && e.auctionId === auction.id), 5000, "auction ended");
    expect(journalEvents(t).find((e) => e.e === "AuctionEnded" && e.auctionId === auction.id)).toMatchObject({ winner: null, amount: 0 });
    await quiet(t);
    hashesMatch(t, t.all);
  }, 60_000);

  it("R4 a client killed mid-auction reconnects and matches", async () => {
    const t = await game(3);
    const auction = await openAuction(t);
    const [victim, other] = t.players.filter((x) => minBid(x) !== undefined);
    const held = await killBot(t, victim!);
    // The room goes on while it is away; the held socket is sent nothing.
    await ok(other!, minBid(other!)!);
    const back = await reconnect(t, victim!);
    const watchers = [...t.all.filter((w) => w !== victim), back];
    await quiet(t, watchers);
    // The new socket superseded the held one.
    await until(() => roomConn(t, held) === undefined, 5000, "held socket released");
    const local = top(back.t.state!)!;
    expect(local.kind === "auction" && local.auction.id).toBe(auction.id);
    expect(local.kind === "auction" && local.auction.high?.by).toBe(pid(other!));
    hashesMatch(t, watchers);
    // And it can bid again.
    const again = back.t.send({ type: "PlaceBid", auctionId: auction.id, amount: (local.kind === "auction" ? local.auction.high!.amount : 0) + 10 });
    expect(await withTimeout(again.ack, 10_000, "bid after reconnect")).toMatchObject({ ok: true });
    await quiet(t, watchers);
    hashesMatch(t, watchers);
  }, 60_000);

  it("R4b a bidder killed past the disconnect grace is auto-passed, then reconnects and matches", async () => {
    const t = await game(3);
    const auction = await openAuction(t);
    const victim = t.players.find((x) => minBid(x) !== undefined)!;
    await killBot(t, victim);
    warp!.advance(3_100);
    await until(() => !connected(t, victim), 5000, `${victim.name} marked away`);
    await until(() => journalEvents(t).some((e) => e.e === "AuctionPassed" && e.by === pid(victim)), 5000, "auto-pass");
    expect(journalEvents(t)).toContainEqual(expect.objectContaining({ e: "AutoAction", player: pid(victim), action: "PassAuction" }));
    const back = await reconnect(t, victim);
    const watchers = [...t.all.filter((w) => w !== victim), back];
    await quiet(t, watchers);
    await until(() => connected(t, victim), 5000, `${victim.name} back`);
    const local = top(back.t.state!);
    if (local?.kind === "auction" && local.auction.id === auction.id) expect(local.auction.passed).toContain(pid(victim));
    hashesMatch(t, watchers);
  }, 60_000);

  it("R5 a client killed mid-trade reconnects and matches", async () => {
    const t = await game(3);
    const [owner, from, offer] = await ownedPair(t);
    await ok(from, offer);
    await quiet(t);
    const trade = Object.values(serverState(t).trades)[0]!;
    // The owner's client dies; inside the grace the proposer sweetens the offer.
    await killBot(t, owner);
    await ok(from, { type: "CounterTrade", tradeId: trade.id, revision: trade.revision, give: { ...offer.give, cash: offer.give.cash + 1 }, get: offer.get });
    const back = await reconnect(t, owner);
    const watchers = [...t.all.filter((w) => w !== owner), back];
    await quiet(t, watchers);
    const seen = back.t.state!.trades[trade.id]!;
    expect(seen).toMatchObject({ revision: trade.revision + 1, give: { cash: offer.give.cash + 1 } });
    hashesMatch(t, watchers);
    const acc = back.t.send({ type: "AcceptTrade", tradeId: trade.id, revision: seen.revision });
    expect(await withTimeout(acc.ack, 10_000, "accept after reconnect")).toMatchObject({ ok: true });
    await quiet(t, watchers);
    expect(serverState(t).properties[offer.get.properties[0]!]!.owner).toBe(pid(from));
    hashesMatch(t, watchers);
  }, 60_000);

  it("R6 a debtor disconnected for 70 s is not bankrupted", async () => {
    // No cash and no salary, so the first tax, fine or card charge opens a debt. Raise-funds 60 s.
    const t = await game(3, { startingCash: 0, salary: 0, timers: { raiseFundsMs: 60_000 } });
    await drive(t, ["PassAuction", ...DECLINING], (s) => s.pending.some((i) => i.kind === "debt"), 5000);
    const debt = serverState(t).pending.find((i): i is Extract<Interrupt, { kind: "debt" }> => i.kind === "debt")!.debt;
    const debtor = t.players.find((b) => pid(b) === debt.debtor)!;
    await dropBot(t, debtor);
    const frozen = serverState(t).pending.find((i) => i.kind === "debt" && i.debt.id === debt.id);
    expect(frozen?.kind === "debt" && frozen.debt.deadlineAt).toBeNull();

    warp!.advance(70_000);
    await sleep(300);
    // Only the away debtor must survive: with no cash a connected player can open a debt of
    // their own and go bankrupt legitimately when it times out.
    expect(journalEvents(t).some((e) => e.e === "PlayerBankrupt" && e.player === debt.debtor)).toBe(false);
    expect(serverState(t).players.find((p) => p.id === debt.debtor)!.status).toBe("active");

    const back = await reconnect(t, debtor);
    await until(() => connected(t, debtor), 5000, "debtor back");
    const watchers = [...t.all.filter((w) => w !== debtor), back];
    await quiet(t, watchers);
    const live = serverState(t).pending.find((i) => i.kind === "debt" && i.debt.id === debt.id);
    expect(live?.kind === "debt" && live.debt.deadlineAt).toBeGreaterThan(runtime(t).roomNow());
    hashesMatch(t, watchers);
  }, 90_000);

  it("R7 reconnect timer expiry removes the player (bankrupt to the bank)", async () => {
    const t = await game(3);
    const gone = t.players[2]!;
    await dropBot(t, gone);
    const removeAt = serverState(t).players.find((p) => p.id === pid(gone))!.conn.removeAt;
    expect(removeAt).not.toBeNull();
    warp!.advance(removeAt! - runtime(t).roomNow() + 100);
    await until(() => journalEvents(t).some((e) => e.e === "PlayerRemoved"), 5000, "removed");
    const evs = journalEvents(t);
    expect(evs).toContainEqual({ e: "PlayerRemoved", player: pid(gone), reason: "reconnectTimeout" });
    expect(evs).toContainEqual({ e: "PlayerBankrupt", player: pid(gone), to: "bank" });
    const watchers = t.all.filter((w) => w !== gone);
    await quiet(t, watchers);
    hashesMatch(t, watchers);
  }, 60_000);

  it("R8 host reissue: token only in the host ack, old socket closed, not in the journal", async () => {
    warp = warpClock();
    srv = await boot(tempDataDir(), undefined, 10, SCALE, { limits: LIMITS, clock: warp.clock, scheduler: warp.scheduler });
    const created = (await rest.create(srv.http)).body;
    const seat1 = (await rest.seat(srv.http, created.code)).body;
    const seat2 = (await rest.seat(srv.http, created.code)).body;
    const join = async () => {
      const r = await rawJoin(srv!.ws, created.code);
      r.room.reconnection.enabled = false;
      raws.push(r);
      return r;
    };
    const host = await join();
    const p1 = await join();
    const p2 = await join();
    const spec = await join();
    await host.hello({ seatToken: created.seatToken });
    await p1.hello({ seatToken: seat1.seatToken });
    await p2.hello({ seatToken: seat2.seatToken });
    await spec.hello({ spectatorTicket: (await rest.spectate(srv.http, created.code)).body.ticket });

    const cmdId = "reissue-seat-1-0001";
    const ack = await host.cmd({ type: "HostReissueSeat", seat: 1 }, cmdId);
    expect(ack).toMatchObject({ cmdId, ok: true, seatToken: expect.any(String) });
    const token = (ack as { seatToken: string }).seatToken;
    expect(token).not.toBe(seat1.seatToken);
    expect(await p1.left).toBe(Close.AuthFailed);

    // Nobody else ever sees it: not on the wire to them, not on disk.
    await until(() => p2.of("ev").some((e) => e.cause?.cmdId === cmdId) && spec.of("ev").length > 0, 3000, "ev seen");
    for (const r of [p2, spec]) expect(JSON.stringify(r.got)).not.toContain(token);
    expect(JSON.stringify(host.got.filter((g) => g.type !== "ack"))).not.toContain(token);
    expect(JSON.stringify(readJournal(srv.dataDir, created.gameId))).not.toContain(token);

    // A retried cmdId cannot bring the token back: STALE, reissue again.
    expect(await host.cmd({ type: "HostReissueSeat", seat: 1 }, cmdId)).toMatchObject({ cmdId, ok: false, error: { code: "STALE" } });
    // The new token binds; the old one is dead.
    expect(await rest.rejoin(srv.http, created.code, { seatToken: token })).toMatchObject({ status: 200, body: { seat: 1 } });
    expect((await rest.rejoin(srv.http, created.code, { seatToken: seat1.seatToken })).status).toBe(401);
  }, 60_000);

  it("R6b a debtor who stays away is removed by the reconnect timer, not by the frozen debt", async () => {
    // Default 3 min reconnect timer (D2): the frozen debt waits for removal, nothing is sold meanwhile.
    const t = await game(3, { startingCash: 0, salary: 0, timers: { raiseFundsMs: 60_000 } });
    await drive(t, ["PassAuction", ...DECLINING], (s) => s.pending.some((i) => i.kind === "debt"), 5000);
    const debt = serverState(t).pending.find((i): i is Extract<Interrupt, { kind: "debt" }> => i.kind === "debt")!.debt;
    const debtor = t.players.find((b) => pid(b) === debt.debtor)!;
    await dropBot(t, debtor);
    const removeAt = serverState(t).players.find((p) => p.id === debt.debtor)!.conn.removeAt!;
    expect(removeAt - runtime(t).roomNow()).toBeGreaterThan(170_000);
    // The frozen debt is listed, but due after the reconnect timer.
    const debtDue = nextDeadlines(serverState(t)).find((d) => d.kind === "debt" && d.ref === debt.id)!;
    expect(debtDue.at).toBeGreaterThan(removeAt);
    // Another player's debt may time out meanwhile; only the debtor's events count here.
    const mine = (e: GameEvent) =>
      ((e.e === "PlayerRemoved" || e.e === "PlayerBankrupt") && e.player === debt.debtor) || (e.e === "AutoAction" && e.action === "Liquidate" && e.player === debt.debtor);

    // Just before the timer: still active, nothing sold, no strike for the debt.
    warp!.advance(removeAt - runtime(t).roomNow() - 2_000);
    await sleep(300);
    expect(journalEvents(t).filter(mine)).toEqual([]);
    expect(serverState(t).players.find((p) => p.id === debt.debtor)!.status).toBe("active");

    warp!.advance(2_100);
    await until(() => journalEvents(t).some((e) => e.e === "PlayerRemoved" && e.player === debt.debtor), 5000, "removed");
    const evs = journalEvents(t);
    expect(evs).toContainEqual({ e: "PlayerRemoved", player: debt.debtor, reason: "reconnectTimeout" });
    expect(evs.some((e) => e.e === "AutoAction" && e.action === "Liquidate" && e.player === debt.debtor)).toBe(false);
    expect(serverState(t).pending.some((i) => i.kind === "debt" && i.debt.id === debt.id)).toBe(false);
    const watchers = t.all.filter((w) => w !== debtor);
    await quiet(t, watchers);
    hashesMatch(t, watchers);
  }, 60_000);

  it("R9 host migration: 60 s after the host drops the next connected seat is host and can resume", async () => {
    const t = await game(4);
    const [host, next] = t.players;
    await ok(host!, { type: "HostPause" });
    await quiet(t);
    await dropBot(t, host!);
    // Before 60 s nothing moves.
    warp!.advance(50_000);
    await sleep(300);
    expect(serverState(t).hostSeat).toBe(0);
    warp!.advance(10_100);
    await until(() => serverState(t).hostSeat === 1, 5000, "host moved");
    expect(journalEvents(t)).toContainEqual({ e: "HostChanged", from: 0, to: 1, reason: "migrate" });
    const watchers = t.all.filter((w) => w !== host);
    await quiet(t, watchers);
    for (const w of watchers) expect(w.t.state!.hostSeat, w.name).toBe(1);
    expect(next!.legal()).toContainEqual({ type: "HostResume" });
    await ok(next!, { type: "HostResume" });
    await quiet(t, watchers);
    expect(serverState(t).pause).toBeNull();
    hashesMatch(t, watchers);
  }, 60_000);

  it("R10 pause and resume shift every deadline by the paused time, for every client", async () => {
    const t = await game(3, { timers: { rollMs: 30_000, turnBudgetMs: 120_000 } });
    const [owner, from, offer] = await ownedPair(t);
    await ok(from, offer); // an open trade adds a trade deadline
    await quiet(t);
    const key = (s: GameState) => nextDeadlines(s).map((d) => ({ id: `${d.kind}:${d.ref}`, at: d.at }));
    const before = key(serverState(t));
    expect(before.length).toBeGreaterThanOrEqual(2);
    for (const w of t.all) expect(key(w.t.state!), w.name).toEqual(before);

    await ok(t.players[0]!, { type: "HostPause" });
    await quiet(t);
    for (const w of t.all) expect(nextDeadlines(w.t.state!), w.name).toEqual([]);
    const seqPaused = runtime(t).seq;
    warp!.advance(300_000); // longer than every deadline
    await sleep(300);
    expect(runtime(t).seq).toBe(seqPaused); // nothing fired
    await ok(t.players[0]!, { type: "HostResume" });
    await quiet(t);

    const resumed = journalEvents(t).find((e) => e.e === "GameResumed");
    expect(resumed?.e === "GameResumed" && resumed.deltaMs).toBeGreaterThanOrEqual(300_000);
    const delta = resumed?.e === "GameResumed" ? resumed.deltaMs : 0;
    const after = before.map((d) => ({ id: d.id, at: d.at + delta }));
    for (const w of t.all) expect(key(w.t.state!), w.name).toEqual(after);
    expect(key(serverState(t))).toEqual(after);
    // The trade survived the pause.
    expect(Object.values(serverState(t).trades).some((x) => x.to === pid(owner))).toBe(true);
    hashesMatch(t, t.all);
  }, 60_000);

  it("R11 a full 12-bot game with random legal actions converges for 12 players and 2 spectators", async () => {
    const t = await game(12, { timers: { rollMs: 20_000, decideMs: 20_000, turnBudgetMs: 60_000 } }, 2);
    expect(t.all).toHaveLength(14);
    // Random legal play weighted toward the turn (as the sim's mixed profile): trades and
    // mortgages stay in but rarer, host tools and end votes stay out, conceding is rare.
    const TURN = new Set<Command["type"]>(["Roll", "Buy", "Decline", "EndTurn", "PayCellFine", "UseReleasePass", "ChooseShuttle", "PlaceBid", "PassAuction", "ResolveMortgageTransfer"]);
    const SKIP = new Set<Command["type"]>(["HostPause", "HostResume", "HostKick", "HostLock", "HostReissueSeat", "HostSetRules", "VoteEndGame"]);
    const weight = (_b: Bot, c: Command) => (SKIP.has(c.type) ? 0 : TURN.has(c.type) ? 20 : c.type === "DeclareBankruptcy" ? 0.05 : c.type === "Build" ? 5 : 0.5);
    let steps = 0;
    for (let chunk = 0; chunk < 1000 && serverState(t).phase.t !== "gameOver"; chunk++) {
      const res = await randomActions(t.players, { seed: 9000 + chunk, steps: 40, idleMs: 100, allowPause: true, weight });
      steps += res.sent;
      // Then let the next deadline fire (auto-roll, auction close, removal...).
      const next = nextTimer(serverState(t));
      if (next) warp!.advance(Math.max(0, next.dueAt - runtime(t).roomNow()) + 10);
      await sleep(30);
    }
    const s = serverState(t);
    expect(s.phase.t).toBe("gameOver");
    expect(steps).toBeGreaterThan(200);
    const live = t.all.filter((w) => w.t.status === "live");
    await quiet(t, live);
    expect(live).toHaveLength(14);
    hashesMatch(t, t.all);
    const ended = journalEvents(t).find((e) => e.e === "GameEnded");
    expect(ended).toBeDefined();
    if (ended?.e === "GameEnded") expect(verifySeedReveal(s.seedCommitment, ended.seedReveal)).toBe(true);
    // Last player standing: the other 11 went bankrupt (by rent, a debt, removal or conceding).
    expect(ended).toMatchObject({ reason: "lastStanding", winners: [expect.any(String)] });
    expect(journalEvents(t).filter((e) => e.e === "PlayerBankrupt")).toHaveLength(11);

    // The finished room: rejoin says GAME_ENDED, and the result is readable (game_results row).
    expect(await rest.rejoin(srv!.http, t.code, {})).toEqual({ status: 410, body: { error: "GAME_ENDED" } });
    await expect(new RestClient(srv!.http).rejoin(t.code, {})).rejects.toBeInstanceOf(GameEndedError);
    const result = await new RestClient(srv!.http).result(t.code);
    if (ended?.e !== "GameEnded") throw new Error("no GameEnded");
    expect(result).toMatchObject({ code: t.code, gameId: t.gameId, reason: "lastStanding", seedReveal: ended.seedReveal, seedCommitment: s.seedCommitment });
    expect(result.rounds).toBe(s.turn.round);
    expect(result.players).toHaveLength(12);
    expect(result.players.filter((p) => p.winner).map((p) => p.playerId)).toEqual(ended.winners);
    for (const p of result.players) expect(p.netWorth).toBe(ended.netWorths[p.playerId]);
    expect((await rest.result(srv!.http, "ZZZZZZ")).status).toBe(404);
  }, 300_000);
});
