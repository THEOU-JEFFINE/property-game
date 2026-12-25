// Group B: auctions (§5.9) and buy/decline (§5.8).
import { describe, expect, it } from "vitest";
import type { Auction, GameEvent } from "../../src";
import { closeAuction, decidePassAuction, decidePlaceBid, legalAuction, minBid, passNow, removeFromAuction, startAuction } from "../../src/economy/auction";
import { decideBuy, decideDecline, declineNow, legalBuy } from "../../src/economy/property";
import { currentAuction } from "../../src/board";
import { T0, Table, pid } from "../fixtures";
import { codeOf, handle, step } from "../fixtures/economy";

const P0 = pid(0);
const P1 = pid(1);
const P2 = pid(2);
const P3 = pid(3);

/** A game with an auction for street 1 started at T0 (10 s, cap 30 s, +3 s anti-snipe, increment 10). */
function auctionTable(players = 4, rules = {}) {
  const t = Table.game({ players, rules });
  step(t, (tx) => startAuction(tx, 1));
  return t;
}
const auc = (t: Table): Auction => currentAuction(t.state)!;
const bid = (t: Table, who: string, amount: number, id = auc(t)?.id ?? "A1") => handle(t, decidePlaceBid, who, { type: "PlaceBid", auctionId: id, amount });
const pass = (t: Table, who: string, id = auc(t)?.id ?? "A1") => handle(t, decidePassAuction, who, { type: "PassAuction", auctionId: id });
const ended = (evs: GameEvent[]) => evs.find((e) => e.e === "AuctionEnded");

describe("startAuction", () => {
  it("eligible: active, connected, no debt, seat order; lot locked", () => {
    const t = Table.game({ players: 5 });
    t.apply([
      { e: "ConnectionChanged", player: P1, connected: false, at: T0, removeAt: null },
      { e: "PlayerBankrupt", player: P2, to: "bank" },
      { e: "DebtOpened", debt: { id: "D7", debtor: P3, creditors: [{ to: "bank", amount: 10 }], total: 10, reason: "tax", hardDeadlineAt: T0 + 150_000, deadlineAt: T0 + 60_000 } },
    ]);
    const evs = step(t, (tx) => startAuction(tx, 1));
    expect(evs).toEqual([
      {
        e: "AuctionStarted",
        auction: { id: "A8", lot: { kind: "property", idx: 1 }, eligible: [P0, pid(4)], passed: [], high: null, bids: [], startedAt: T0, endsAt: T0 + 10_000, hardEndAt: T0 + 30_000 },
      },
    ]);
    expect(t.state.properties[1]!.lockedBy).toEqual({ kind: "auction", ref: "A8" });
    expect(t.state.nextNo).toBe(9);
  });

  it("nobody eligible: nothing happens", () => {
    const t = Table.game({ players: 2, connected: false });
    expect(step(t, (tx) => startAuction(tx, 1))).toEqual([]);
  });

  it("owned lot: nothing happens", () => {
    const t = Table.game({ players: 2 }).own(1, P0);
    expect(step(t, (tx) => startAuction(tx, 1))).toEqual([]);
  });

  it("a second lot queues while one runs; closing starts it", () => {
    const t = auctionTable(2);
    expect(step(t, (tx) => startAuction(tx, 3))).toEqual([{ e: "AuctionQueued", lots: [3] }]);
    expect(step(t, (tx) => startAuction(tx, 3))).toEqual([]);
    expect(step(t, (tx) => startAuction(tx, 5))).toEqual([{ e: "AuctionQueued", lots: [3, 5] }]);
    const evs = step(t, (tx) => closeAuction(tx, auc(t).id));
    expect(evs.map((e) => e.e)).toEqual(["AuctionEnded", "AuctionStarted"]);
    expect(auc(t).lot.idx).toBe(3);
    expect(t.state.auctionQueue).toEqual([5]);
    expect(t.state.properties[1]!.lockedBy).toBeUndefined();
  });

  it("a queued lot with nobody to bid is dropped and the next one starts", () => {
    const t = auctionTable(2);
    step(t, (tx) => startAuction(tx, 3));
    step(t, (tx) => startAuction(tx, 5));
    // Lot 3 got an owner in the meantime (test setup), so it cannot be auctioned.
    t.own(3, P1);
    const evs = step(t, (tx) => closeAuction(tx, auc(t).id));
    expect(evs.map((e) => e.e)).toEqual(["AuctionEnded", "AuctionQueued", "AuctionStarted"]);
    expect(auc(t).lot.idx).toBe(5);
    expect(t.state.auctionQueue).toEqual([]);
  });
});

describe("PlaceBid and PassAuction", () => {
  it("minBid", () => {
    expect(minBid(null, 10)).toBe(10);
    expect(minBid({ amount: 35 }, 10)).toBe(45);
  });

  it.each([
    { name: "first bid at the increment", setup: () => {}, who: P0, amount: 10, code: "ok" },
    { name: "first bid below the increment", setup: () => {}, who: P0, amount: 9, code: "OUTBID" },
    { name: "raise by the increment", setup: (t: Table) => bid(t, P1, 50), who: P0, amount: 60, code: "ok" },
    { name: "raise below the increment", setup: (t: Table) => bid(t, P1, 50), who: P0, amount: 59, code: "OUTBID" },
    { name: "high bidder bids again", setup: (t: Table) => bid(t, P0, 50), who: P0, amount: 100, code: "INVALID" },
    { name: "after passing", setup: (t: Table) => pass(t, P0), who: P0, amount: 10, code: "INVALID" },
    { name: "not eligible", setup: (t: Table) => t.apply([{ e: "AuctionUpdated", auction: { ...auc(t), eligible: [P1, P2, P3] } }]), who: P0, amount: 10, code: "INVALID" },
    { name: "more than cash", setup: (t: Table) => t.setCash(P0, 40), who: P0, amount: 50, code: "INSUFFICIENT_FUNDS" },
    { name: "all cash", setup: (t: Table) => t.setCash(P0, 50), who: P0, amount: 50, code: "ok" },
    { name: "not a whole amount", setup: () => {}, who: P0, amount: 10.5, code: "INVALID" },
    {
      name: "in debt",
      setup: (t: Table) => t.apply([{ e: "DebtOpened", debt: { id: "D20", debtor: P0, creditors: [{ to: "bank", amount: 5 }], total: 5, reason: "tax", hardDeadlineAt: T0 + 150_000, deadlineAt: T0 + 60_000 } }]),
      who: P0,
      amount: 10,
      code: "INVALID",
    },
  ])("$name: $code", ({ setup, who, amount, code }) => {
    const t = auctionTable();
    setup(t);
    expect(codeOf(bid(t, who, amount))).toBe(code);
  });

  it("STALE for another auction id; AUCTION_CLOSED at endsAt", () => {
    const t = auctionTable();
    expect(codeOf(bid(t, P0, 10, "A99"))).toBe("STALE");
    expect(codeOf(pass(t, P0, "A99"))).toBe("STALE");
    t.now = T0 + 9_999;
    expect(codeOf(bid(t, P0, 10))).toBe("ok");
    t.now = auc(t).endsAt;
    expect(codeOf(bid(t, P1, 20))).toBe("AUCTION_CLOSED");
    expect(codeOf(pass(t, P1))).toBe("AUCTION_CLOSED");
  });

  it("anti-snipe extends a late bid, never past the hard cap", () => {
    const t = auctionTable();
    // Early bid: no extension.
    t.now = T0 + 1_000;
    expect(bid(t, P0, 10)).toMatchObject({ ok: true, events: [{ e: "BidPlaced", endsAt: T0 + 10_000 }] });
    // Inside the last 3 s: endsAt = now + 3 s.
    t.now = T0 + 8_000;
    expect(bid(t, P1, 20)).toMatchObject({ ok: true, events: [{ e: "BidPlaced", endsAt: T0 + 11_000 }] });
    // Keep sniping up to the cap.
    let who = 0;
    while (t.now < T0 + 29_500) {
      t.now = auc(t).endsAt - 500;
      if (t.now >= T0 + 30_000) break;
      expect(codeOf(bid(t, pid(who), auc(t).high!.amount + 10))).toBe("ok");
      who = (who + 1) % 4;
      expect(auc(t).endsAt).toBeLessThanOrEqual(T0 + 30_000);
    }
    expect(auc(t).endsAt).toBe(T0 + 30_000);
    t.now = T0 + 30_000;
    expect(codeOf(bid(t, pid(who), auc(t).high!.amount + 10))).toBe("AUCTION_CLOSED");
  });

  it("early close: everyone else passed after a bid", () => {
    const t = auctionTable(3);
    bid(t, P1, 40);
    expect(codeOf(pass(t, P0))).toBe("ok");
    const r = pass(t, P2);
    expect(r.ok && r.events.map((e) => e.e)).toEqual(["AuctionPassed", "AuctionEnded", "PropertyBought", "MoneyTransferred"]);
    expect(t.state.properties[1]).toMatchObject({ owner: P1 });
    expect(t.state.properties[1]!.lockedBy).toBeUndefined();
    expect(t.player(P1).cash).toBe(1460);
    expect(t.state.pending).toEqual([]);
  });

  it("early close: everyone passed with no bid, the lot stays unowned", () => {
    const t = auctionTable(2);
    pass(t, P0);
    const r = pass(t, P1);
    expect(r.ok && ended(r.events)).toEqual({ e: "AuctionEnded", auctionId: "A1", winner: null, amount: 0 });
    expect(t.state.properties[1]!.owner).toBeNull();
  });

  it("a lone bidder wins at once", () => {
    const t = auctionTable(3);
    pass(t, P0);
    pass(t, P1);
    const r = bid(t, P2, 10);
    expect(r.ok && ended(r.events)).toMatchObject({ winner: P2, amount: 10 });
  });
});

describe("closeAuction (deadline)", () => {
  it("highest bid wins and pays the bank", () => {
    const t = auctionTable();
    bid(t, P0, 10);
    bid(t, P1, 30);
    t.now = auc(t).endsAt;
    const evs = step(t, (tx) => closeAuction(tx, "A1"));
    expect(evs).toEqual([
      { e: "AuctionEnded", auctionId: "A1", winner: P1, amount: 30 },
      { e: "PropertyBought", player: P1, idx: 1, price: 30 },
      { e: "MoneyTransferred", from: P1, to: "bank", amount: 30, reason: "auction" },
    ]);
  });

  it("a winner who spent the cash since bidding gets a debt", () => {
    const t = auctionTable();
    bid(t, P1, 300);
    t.setCash(P1, 100);
    const evs = step(t, (tx) => closeAuction(tx, "A1"));
    expect(evs.map((e) => e.e)).toContain("DebtOpened");
    expect(t.state.properties[1]!.owner).toBe(P1);
  });

  it("no bids: the lot stays unowned and unlocked", () => {
    const t = auctionTable();
    const evs = step(t, (tx) => closeAuction(tx, "A1"));
    expect(evs).toEqual([{ e: "AuctionEnded", auctionId: "A1", winner: null, amount: 0 }]);
    expect(t.state.properties[1]).toEqual({ owner: null, mortgaged: false, small: 0, large: false });
  });

  it("unknown id: nothing", () => {
    const t = auctionTable();
    expect(step(t, (tx) => closeAuction(tx, "A5"))).toEqual([]);
  });

  it("Timeout re-check: a bid that moved endsAt makes the old token stale", async () => {
    const { nextDeadlines } = await import("../../src/deadlines");
    const t = auctionTable();
    const before = nextDeadlines(t.state).find((d) => d.kind === "auction")!;
    t.now = T0 + 9_000;
    bid(t, P0, 10);
    const after = nextDeadlines(t.state).find((d) => d.kind === "auction")!;
    expect(after.at).toBe(T0 + 12_000);
    expect(after.timerToken).not.toBe(before.timerToken);
    expect(nextDeadlines(t.state).some((d) => d.timerToken === before.timerToken)).toBe(false);
  });
});

describe("removeFromAuction and passNow", () => {
  it("dropping the high bidder restores the best remaining bid, clears passes, extends the clock", () => {
    const t = auctionTable();
    bid(t, P0, 10);
    bid(t, P1, 20);
    pass(t, P2);
    bid(t, P0, 30);
    t.now = T0 + 9_000;
    const evs = step(t, (tx) => removeFromAuction(tx, P0));
    expect(evs).toHaveLength(1);
    expect(auc(t)).toMatchObject({ eligible: [P1, P2, P3], passed: [], high: { by: P1, amount: 20 }, bids: [{ by: P1, amount: 20 }], endsAt: T0 + 12_000 });
  });

  it("dropping the only bidder leaves no high bid", () => {
    const t = auctionTable();
    bid(t, P0, 10);
    step(t, (tx) => removeFromAuction(tx, P0));
    expect(auc(t).high).toBeNull();
    expect(auc(t).endsAt).toBe(T0 + 10_000);
  });

  it("dropping a non-high player keeps the high bid and can close early", () => {
    const t = auctionTable(3);
    bid(t, P0, 10);
    pass(t, P1);
    const evs = step(t, (tx) => removeFromAuction(tx, P2));
    expect(evs.map((e) => e.e)).toEqual(["AuctionUpdated", "AuctionEnded", "PropertyBought", "MoneyTransferred"]);
  });

  it("dropping everyone closes with no winner; not in the auction: nothing", () => {
    const t = auctionTable(2);
    expect(step(t, (tx) => removeFromAuction(tx, "ghost"))).toEqual([]);
    step(t, (tx) => removeFromAuction(tx, P0));
    const evs = step(t, (tx) => removeFromAuction(tx, P1));
    expect(ended(evs)).toMatchObject({ winner: null });
    expect(step(t, (tx) => removeFromAuction(tx, P1))).toEqual([]);
  });

  it("passNow passes an eligible player; skips the high bidder and repeat passes", () => {
    const t = auctionTable(3);
    bid(t, P0, 10);
    expect(step(t, (tx) => passNow(tx, P0))).toEqual([]);
    expect(step(t, (tx) => passNow(tx, P1))).toEqual([{ e: "AuctionPassed", auctionId: "A1", by: P1 }]);
    expect(step(t, (tx) => passNow(tx, P1))).toEqual([]);
    const evs = step(t, (tx) => passNow(tx, P2));
    expect(ended(evs)).toMatchObject({ winner: P0, amount: 10 });
    expect(step(t, (tx) => passNow(tx, P2))).toEqual([]);
  });
});

describe("legalAuction", () => {
  it("bid at minBid and pass, only for those who may act", () => {
    const t = auctionTable(3);
    bid(t, P0, 10);
    t.setCash(P2, 15);
    expect(legalAuction(t.state, t.player(P0), t.now)).toEqual([]);
    expect(legalAuction(t.state, t.player(P1), t.now)).toEqual([
      { type: "PlaceBid", auctionId: "A1", amount: 20 },
      { type: "PassAuction", auctionId: "A1" },
    ]);
    expect(legalAuction(t.state, t.player(P2), t.now)).toEqual([{ type: "PassAuction", auctionId: "A1" }]);
    expect(legalAuction(t.state, t.player(P1), auc(t).endsAt)).toEqual([]);
    for (const c of legalAuction(t.state, t.player(P1), t.now)) {
      const copy = auctionTable(3);
      copy.state = t.state;
      expect(codeOf(c.type === "PlaceBid" ? bid(copy, P1, c.amount) : pass(copy, P1))).toBe("ok");
    }
  });
  it("no auction: nothing", () => {
    const t = Table.game({ players: 2 });
    expect(legalAuction(t.state, t.player(P0), t.now)).toEqual([]);
  });
});

describe("Buy and Decline", () => {
  /** p0 standing on unowned street 6 in buyDecision. */
  function buyTable(rules = {}) {
    const t = Table.game({ players: 3, rules }).moveTo(P0, 6);
    t.apply([{ e: "PhaseChanged", phase: { t: "buyDecision", player: P0, idx: 6 }, stepId: 2, deadlineAt: T0 + 15_000 }]);
    return t;
  }
  const buy = (t: Table, who = P0, stepId = t.stepId) => handle(t, decideBuy, who, { type: "Buy", stepId });
  const decline = (t: Table, who = P0, stepId = t.stepId) => handle(t, decideDecline, who, { type: "Decline", stepId });

  it.each([
    { name: "ok", setup: () => {}, who: P0, stale: false, code: "ok" },
    { name: "not your turn", setup: () => {}, who: P1, stale: false, code: "NOT_YOUR_TURN" },
    { name: "stale step", setup: () => {}, who: P0, stale: true, code: "STALE" },
    { name: "short of cash", setup: (t: Table) => t.setCash(P0, 99), who: P0, stale: false, code: "INSUFFICIENT_FUNDS" },
    { name: "exact cash", setup: (t: Table) => t.setCash(P0, 100), who: P0, stale: false, code: "ok" },
    {
      name: "stack not empty",
      setup: (t: Table) => t.apply([{ e: "DebtOpened", debt: { id: "D3", debtor: P1, creditors: [{ to: "bank", amount: 5 }], total: 5, reason: "tax", hardDeadlineAt: T0 + 150_000, deadlineAt: T0 + 1 } }]),
      who: P0,
      stale: false,
      code: "ILLEGAL_PHASE",
    },
    {
      name: "wrong phase",
      setup: (t: Table) => t.apply([{ e: "PhaseChanged", phase: { t: "postRoll", player: P0 }, stepId: 3, deadlineAt: T0 + 1 }]),
      who: P0,
      stale: false,
      code: "ILLEGAL_PHASE",
    },
  ])("Buy $name: $code", ({ setup, who, stale, code }) => {
    const t = buyTable();
    setup(t);
    expect(codeOf(buy(t, who, stale ? t.stepId - 1 : t.stepId))).toBe(code);
  });

  it("Buy pays the price and resolves the landing", () => {
    const t = buyTable();
    const r = buy(t);
    expect(r.ok && r.events).toEqual([
      { e: "MoneyTransferred", from: P0, to: "bank", amount: 100, reason: "buy" },
      { e: "PropertyBought", player: P0, idx: 6, price: 100 },
      { e: "PhaseChanged", phase: { t: "resolvingLanding", player: P0, idx: 6 }, stepId: 3, deadlineAt: null },
    ]);
    expect(t.state.properties[6]!.owner).toBe(P0);
  });

  it("Decline starts an auction with every eligible player, the decliner too", () => {
    const t = buyTable();
    const r = decline(t);
    expect(r.ok && r.events.map((e) => e.e)).toEqual(["PhaseChanged", "AuctionStarted"]);
    expect(t.state.phase).toEqual({ t: "resolvingLanding", player: P0, idx: 6 });
    expect(auc(t)).toMatchObject({ lot: { idx: 6 }, eligible: [P0, P1, pid(2)] });
    expect(codeOf(decline(t))).toBe("ILLEGAL_PHASE");
  });

  it("Decline without auctionOnDecline leaves it unowned", () => {
    const t = buyTable({ auctionOnDecline: false });
    const r = decline(t);
    expect(r.ok && r.events.map((e) => e.e)).toEqual(["PhaseChanged"]);
    expect(t.state.pending).toEqual([]);
  });

  it("Decline checks the turn too", () => {
    const t = buyTable();
    expect(codeOf(decline(t, P1))).toBe("NOT_YOUR_TURN");
    expect(codeOf(decline(t, P0, 1))).toBe("STALE");
  });

  it("declineNow outside buyDecision does nothing", () => {
    const t = Table.game({ players: 2 });
    expect(step(t, (tx) => declineNow(tx))).toEqual([]);
  });

  it("legalBuy", () => {
    const t = buyTable();
    expect(legalBuy(t.state, t.player(P0), t.now)).toEqual([
      { type: "Buy", stepId: t.stepId },
      { type: "Decline", stepId: t.stepId },
    ]);
    expect(legalBuy(t.state, t.player(P1), t.now)).toEqual([]);
    t.setCash(P0, 99);
    expect(legalBuy(t.state, t.player(P0), t.now)).toEqual([{ type: "Decline", stepId: t.stepId }]);
    expect(legalBuy(Table.game({ players: 2 }).state, t.player(P0), t.now)).toEqual([]);
  });
});
