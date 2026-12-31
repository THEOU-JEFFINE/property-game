// RoomRuntime with the real engine on a fake clock (plan §11, docs/stage2-design.md §11.6):
// AFK strikes, frozen debts, auction close and hard cap, the pacing floor.
import { boardSel, type Command, type GameState, type Interrupt } from "@game/engine";
import { describe, expect, it } from "vitest";
import type { RecordingConn } from "../../src/runtime/fakes";
import type { RoomRuntime } from "../../src/runtime/RoomRuntime";
import { ackFor, cmd, eventsOf, legalAt, makeWorld, newGame, ok, pidAt, player, playUntil, spectator, startGame, stateOf, type World } from "./world";

const CALM = { rollMs: 600_000, decideMs: 600_000, turnBudgetMs: 1_800_000 };
// The fake clock stands still between commands, so open up the per-player buckets.
const OPEN = { cmdBurst: 100_000, cmdRatePerSec: 100_000, rejectBurst: 100_000, rejectRatePerSec: 100_000 };

/** Any seat's most preferred legal command, until pred holds; idle time jumps to the next deadline. */
function drive(w: World, rt: RoomRuntime, conns: RecordingConn[], prefer: Command["type"][], pred: (s: GameState) => boolean, max = 800) {
  for (let i = 0; i < max; i++) {
    const s = stateOf(rt);
    if (pred(s)) return s;
    let sent = false;
    for (const type of prefer) {
      for (const p of s.players) {
        if (!conns[p.seat]) continue;
        const c = legalAt(rt, p.seat).find((x) => x.type === type);
        if (!c) continue;
        cmd(rt, conns[p.seat]!, c);
        sent = true;
        break;
      }
      if (sent) break;
    }
    if (!sent) {
      const opens = s.phase.t === "awaitRoll" || s.phase.t === "cellDecision" ? s.phase.opensAt : Infinity;
      const due = Math.min(opens, nextDeadline(s));
      w.sched.advance(Math.max(1, due === Infinity ? 1000 : due - rt.roomNow()));
    }
  }
  const s = stateOf(rt);
  throw new Error(`condition not reached: phase ${s.phase.t}, round ${s.turn.round}, pending ${s.pending.map((i) => i.kind).join(",")}, cash ${s.players.map((p) => p.cash).join(",")}`);
}

function nextDeadline(s: GameState): number {
  let best = s.turn.deadlineAt ?? Infinity;
  for (const it of s.pending) {
    if (it.kind === "auction") best = Math.min(best, it.auction.endsAt);
    if (it.kind === "debt" && it.debt.deadlineAt !== null) best = Math.min(best, it.debt.deadlineAt);
    if (it.kind === "mortgageTransfer") best = Math.min(best, it.deadlineAt);
  }
  return best;
}

const DECLINING: Command["type"][] = ["PassAuction", "Decline", "ChooseShuttle", "PayCellFine", "Roll", "EndTurn"];
const topAuction = (s: GameState) => {
  const it = s.pending.at(-1);
  return it?.kind === "auction" ? it.auction : null;
};
const debtOf = (s: GameState) => s.pending.find((i): i is Extract<Interrupt, { kind: "debt" }> => i.kind === "debt")?.debt ?? null;
const minBid = (rt: RoomRuntime, seat: number) =>
  legalAt(rt, seat)
    .filter((c): c is Extract<Command, { type: "PlaceBid" }> => c.type === "PlaceBid")
    .sort((a, b) => a.amount - b.amount)[0];

describe("RoomRuntime with the real engine: game rules on a fake clock", () => {
  it("AFK strikes start the reconnect timer for a connected player; acting clears it", async () => {
    const w = makeWorld(OPEN);
    const { rt, tokens } = await newGame(w, 2);
    const conns = startGame(rt, tokens);
    const maxStrikes = stateOf(rt).rules.afk.maxStrikes;
    // Nobody acts: every deadline is an AutoAction with a strike.
    for (let i = 0; i < 60 && !stateOf(rt).players.some((p) => p.conn.removeAt !== null); i++) {
      w.sched.advance(Math.max(1, nextDeadline(stateOf(rt)) - rt.roomNow()));
    }
    const s = stateOf(rt);
    const afk = s.players.find((p) => p.conn.removeAt !== null)!;
    expect(afk.conn).toMatchObject({ connected: true, afkStrikes: maxStrikes });
    const auto = eventsOf(conns[0]!).filter((e) => e.e === "AutoAction" && e.player === afk.id);
    expect(auto.map((e) => (e as { afkStrikes: number }).afkStrikes)).toEqual(Array.from({ length: maxStrikes }, (_, i) => i + 1));
    expect(auto.at(-1)).toMatchObject({ removeAt: afk.conn.removeAt });
    expect(afk.conn.removeAt! - rt.roomNow()).toBeLessThanOrEqual(s.rules.afk.reconnectMs);

    // Any accepted command clears the strikes and the timer.
    ok(rt, conns[afk.seat]!, { type: "VoteEndGame", yes: true });
    expect(boardSel.findPlayer(stateOf(rt), afk.id)!.conn).toMatchObject({ afkStrikes: 0, removeAt: null });
    expect(eventsOf(conns[0]!).at(-1)).toEqual({ e: "AfkReset", player: afk.id });
  });

  it("a debt's deadline is frozen while the debtor is away and runs again on return", async () => {
    const w = makeWorld(OPEN);
    const { rt, tokens } = await newGame(w, 3);
    const conns = startGame(rt, tokens, { startingCash: 0, salary: 0, timers: { ...CALM, raiseFundsMs: 60_000 } });
    const s = drive(w, rt, conns, DECLINING, (x) => debtOf(x) !== null, 4000);
    const debt = debtOf(s)!;
    const debtor = boardSel.findPlayer(s, debt.debtor)!;
    expect(debt.deadlineAt).not.toBeNull();

    rt.leave(conns[debtor.seat]!);
    w.sched.advance(3_100); // past the disconnect grace
    const frozen = debtOf(stateOf(rt))!;
    expect(frozen.deadlineAt).toBeNull();
    expect(frozen.frozenRemainingMs).toBeGreaterThan(0);

    // 70 s away is longer than the 60 s raise-funds window, and nothing happens.
    w.sched.advance(70_000);
    expect(boardSel.findPlayer(stateOf(rt), debt.debtor)!.status).toBe("active");
    expect(debtOf(stateOf(rt))!.id).toBe(debt.id);
    // Only the away debtor must survive; a connected player may go bankrupt on a debt of their own.
    expect(eventsOf(conns[(debtor.seat + 1) % 3]!).some((e) => e.e === "PlayerBankrupt" && e.player === debt.debtor)).toBe(false);

    player(rt, tokens[debtor.seat]!);
    const live = debtOf(stateOf(rt))!;
    expect(live.deadlineAt).toBe(rt.roomNow() + frozen.frozenRemainingMs!);
  });

  it("auction: a bid at endsAt is AUCTION_CLOSED; anti-snipe stops at the hard cap", async () => {
    const w = makeWorld(OPEN);
    const { rt, tokens } = await newGame(w, 3);
    const conns = startGame(rt, tokens, { timers: CALM });
    const a0 = topAuction(drive(w, rt, conns, DECLINING.slice(1), (x) => topAuction(x) !== null))!;
    const bidders = stateOf(rt).players.filter((p) => a0.eligible.includes(p.id)).map((p) => p.seat);
    expect(bidders.length).toBeGreaterThanOrEqual(2);

    // Bid just before the end each time: endsAt moves out, never past hardEndAt.
    let last = -1;
    for (let i = 0; i < 100; i++) {
      const a = topAuction(stateOf(rt))!;
      if (a.endsAt === a.hardEndAt) break;
      w.clock.monoNow += a.endsAt - 1 - rt.roomNow(); // move time without firing the Timeout
      last = bidders[i % bidders.length]!;
      ok(rt, conns[last]!, minBid(rt, last)!);
      expect(topAuction(stateOf(rt))!.endsAt).toBeLessThanOrEqual(a.hardEndAt);
    }
    const capped = topAuction(stateOf(rt))!;
    expect(capped.endsAt).toBe(capped.hardEndAt);

    // At endsAt, before the Timeout runs: AUCTION_CLOSED, stored like any rule error.
    const other = bidders.find((x) => x !== last)!;
    const bid = minBid(rt, other)!;
    w.clock.monoNow += capped.endsAt - rt.roomNow();
    const id = cmd(rt, conns[other]!, bid);
    expect(ackFor(conns[other]!, id)).toMatchObject({ ok: false, error: { code: "AUCTION_CLOSED" } });
    expect(w.db.findRejected(rt.gameId, id)).toBeTruthy();

    // The Timeout then closes it for the high bidder.
    w.sched.advance(1);
    expect(topAuction(stateOf(rt))).toBeNull();
    expect(eventsOf(conns[0]!).find((e) => e.e === "AuctionEnded" && e.auctionId === capped.id)).toMatchObject({ winner: pidAt(rt, last) });
  });

  it("pacing floor: a roll before opensAt is NOT_YET (not stored); at opensAt the same cmdId is accepted", async () => {
    const w = makeWorld({ ...OPEN, animBudgetMs: 2_500 });
    const { rt, tokens } = await newGame(w, 2);
    const conns = startGame(rt, tokens, { timers: CALM });
    const s = stateOf(rt);
    if (s.phase.t !== "awaitRoll") throw new Error(`expected awaitRoll, got ${s.phase.t}`);
    expect(s.phase.opensAt - rt.roomNow()).toBe(2_500);
    const seat = boardSel.findPlayer(s, s.phase.player)!.seat;
    // legalActions agrees: no Roll yet.
    expect(legalAt(rt, seat).some((c) => c.type === "Roll")).toBe(false);
    const early = cmd(rt, conns[seat]!, { type: "Roll", stepId: s.stepId });
    expect(ackFor(conns[seat]!, early)).toMatchObject({ ok: false, error: { code: "NOT_YET" } });
    expect(w.db.findRejected(rt.gameId, early)).toBeNull();
    w.sched.advance(2_500);
    expect(legalAt(rt, seat).some((c) => c.type === "Roll")).toBe(true);
    // A client whose clock ran behind re-sends the same cmdId: now it goes through.
    cmd(rt, conns[seat]!, { type: "Roll", stepId: s.stepId }, early);
    expect(ackFor(conns[seat]!, early)).toMatchObject({ ok: true });
  });

  it("private trades: a non-party's batch carries no cause, live or in catch-up", async () => {
    const w = makeWorld({ animBudgetMs: 0, ...OPEN });
    const { rt, tokens } = await newGame(w, 3);
    const conns = startGame(rt, tokens, { privateTrades: true, timers: CALM });
    const s = playUntil(w, rt, conns, (x) => Object.values(x.properties).some((p) => p.owner !== null));
    const owner = s.players.find((p) => Object.values(s.properties).some((x) => x.owner === p.id))!;
    const fromSeat = s.players.find((p) => p.id !== owner.id && legalAt(rt, p.seat).some((c) => c.type === "ProposeTrade" && c.to === owner.id))!.seat;
    const otherSeat = [0, 1, 2].find((x) => x !== fromSeat && x !== owner.seat)!;
    const watcher = spectator(rt);
    const offer = legalAt(rt, fromSeat).find((c) => c.type === "ProposeTrade" && c.to === owner.id)!;
    const seq = ok(rt, conns[fromSeat]!, offer);
    const batch = (c: RecordingConn) => c.of("ev").find((e) => e.seq === seq)!;
    expect(batch(conns[fromSeat]!).cause).toMatchObject({ by: fromSeat });
    expect(batch(conns[owner.seat]!).cause).toMatchObject({ by: fromSeat });
    for (const c of [conns[otherSeat]!, watcher]) {
      expect(batch(c).events.map((e) => e.e)).toEqual(["TradeActivity"]);
      expect(batch(c)).not.toHaveProperty("cause");
    }
    // Catch-up from the ring: same redaction, no cause.
    const late = spectator(rt, { lastSeq: seq - 1 });
    const caught = late.last("welcome")!;
    const b = "events" in caught ? caught.events!.find((e) => e.seq === seq)! : null;
    expect(b?.events.map((e) => e.e)).toEqual(["TradeActivity"]);
    expect(b).not.toHaveProperty("cause");
  });
});
