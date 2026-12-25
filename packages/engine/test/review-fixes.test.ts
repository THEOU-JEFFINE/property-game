// Regression tests for the Stage 2 review fixes (ADR 0004, "Review fixes").
import { describe, expect, it } from "vitest";
import { RESUME_MIN_MS, legalActions, nextDeadlines, type DebtCreditor, type GameEvent, type TradeOffer } from "../src";
import { charge } from "../src/deals/debt";
import { voidInvalidTrades } from "../src/deals/trade";
import { T0, Table, pid } from "./fixtures";
import { within } from "./fixtures/deals";
import { code, connect, ofType } from "./fixtures/table";

const RAISE = 60_000;
const RECONNECT = 180_000;
const offer = (o: Partial<TradeOffer> = {}): TradeOffer => ({ cash: 0, properties: [], releasePasses: [], ...o });
const openDebt = (id: string, debtor: string, creditors: DebtCreditor[]): GameEvent => ({
  e: "DebtOpened",
  debt: { id, debtor, creditors, total: creditors.reduce((n, c) => n + c.amount, 0), reason: "test", deadlineAt: T0 + RAISE, hardDeadlineAt: T0 + RAISE + RECONNECT },
});

describe("mortgage transfer: paying off is never on credit", () => {
  function received() {
    // p1 gives mortgaged 5 to p0, who has no cash.
    const t = Table.game({ players: 3 }).own(5, pid(1), { mortgaged: true }).setCash(pid(0), 0);
    t.ok(pid(1), { type: "ProposeTrade", to: pid(0), give: offer({ properties: [5] }), get: offer() });
    t.ok(pid(0), { type: "AcceptTrade", tradeId: "T1", revision: 1 });
    return t;
  }

  it("rejects payOffNow without the cash, and legalActions offers only keep", () => {
    const t = received();
    expect(code(t, pid(0), { type: "ResolveMortgageTransfer", choices: [{ idx: 5, payOffNow: true }] })).toBe("INSUFFICIENT_FUNDS");
    expect(t.state.properties[5]!.mortgaged).toBe(true);
    const mt = legalActions(t.state, pid(0), t.now).filter((c) => c.type === "ResolveMortgageTransfer");
    expect(mt).toEqual([{ type: "ResolveMortgageTransfer", choices: [{ idx: 5, payOffNow: false }] }]);
  });

  it("allows it with the cash", () => {
    const t = received().setCash(pid(0), 1000);
    const evs = t.ok(pid(0), { type: "ResolveMortgageTransfer", choices: [{ idx: 5, payOffNow: true }] });
    expect(ofType(evs, "MortgageChanged")).toHaveLength(1);
    expect(ofType(evs, "DebtOpened")).toEqual([]);
  });
});

describe("conceding while solvent pays the creditor first", () => {
  it("liquidates and pays p1 before going bankrupt to the bank", () => {
    const t = Table.game({ players: 3 }).setCash(pid(0), 0).own(5, pid(0)).own(15, pid(0));
    t.apply([openDebt("D1", pid(0), [{ to: pid(1), amount: 100 }])]);
    const before = t.player(pid(1)).cash;
    const evs = t.ok(pid(0), { type: "DeclareBankruptcy", debtId: "D1" });
    expect(t.player(pid(1)).cash).toBe(before + 100);
    expect(evs).toContainEqual({ e: "DebtSettled", debtId: "D1", outcome: "paid" });
    expect(evs).toContainEqual({ e: "PlayerBankrupt", player: pid(0), to: "bank" });
  });
});

describe("a debtor cannot give the estate away", () => {
  it("rejects gifts and below-value sales, both as proposer and as receiver", () => {
    const t = Table.game({ players: 3 }).setCash(pid(0), 0).own(5, pid(0)).own(1, pid(1));
    t.apply([openDebt("D1", pid(0), [{ to: pid(1), amount: 400 }])]);
    expect(code(t, pid(0), { type: "ProposeTrade", to: pid(2), give: offer({ properties: [5] }), get: offer() })).toBe("INVALID_TRADE");
    // Transit 5 mortgages for 100: less than that is a gift.
    expect(code(t, pid(0), { type: "ProposeTrade", to: pid(2), give: offer({ properties: [5] }), get: offer({ cash: 99 }) })).toBe("INVALID_TRADE");
    expect(code(t, pid(2), { type: "ProposeTrade", to: pid(0), give: offer(), get: offer({ properties: [5] }) })).toBe("INVALID_TRADE");
    // Raising funds is fine.
    expect(code(t, pid(0), { type: "ProposeTrade", to: pid(2), give: offer({ properties: [5] }), get: offer({ cash: 150 }) })).toBe("ok");
    // Receiving assets is fine too.
    expect(code(t, pid(1), { type: "ProposeTrade", to: pid(0), give: offer({ properties: [1] }), get: offer() })).toBe("ok");
  });

  it("voids an open gift once the giver goes into debt", () => {
    const t = Table.game({ players: 3 }).setCash(pid(0), 0).own(5, pid(0));
    t.ok(pid(0), { type: "ProposeTrade", to: pid(2), give: offer({ properties: [5] }), get: offer() });
    within(t, (tx) => charge(tx, pid(0), [{ to: pid(1), amount: 400 }], "rent"));
    const evs = within(t, (tx) => voidInvalidTrades(tx));
    expect(evs).toMatchObject([{ e: "TradeUpdated", trade: { id: "T1", status: "void" } }]);
  });
});

describe("a debt cannot be held open by dropping and reconnecting", () => {
  it("falls due at the hard deadline however often the debtor cycles", () => {
    const t = Table.game({ players: 3 }).setCash(pid(1), 0);
    within(t, (tx) => charge(tx, pid(1), [{ to: "bank", amount: 50 }], "test"));
    const hard = T0 + RAISE + RECONNECT;
    const due = () => nextDeadlines(t.state).find((d) => d.kind === "debt")!.at;
    for (let i = 0; i < 50 && t.now + 179_000 < hard; i++) {
      t.now += 1_000;
      connect(t, 1, false);
      t.now += 178_000;
      connect(t, 1, true);
      expect(due()).toBeLessThanOrEqual(hard);
    }
    // The cap holds even where a reconnect would give a fresh RESUME_MIN_MS.
    t.now = hard - 1_000;
    connect(t, 1, false);
    connect(t, 1, true);
    expect(due()).toBe(hard);
    expect(hard - t.now).toBeLessThan(RESUME_MIN_MS);
    t.now = hard;
    const d = nextDeadlines(t.state).find((x) => x.kind === "debt")!;
    const evs = t.ok("system", { type: "Timeout", timerToken: d.timerToken });
    expect(evs).toContainEqual(expect.objectContaining({ e: "PlayerBankrupt", player: pid(1) }));
  });
});

describe("bankruptcy during an auction with a queued lot", () => {
  it("the bankrupt player is not eligible in the next lot, so it can close early", () => {
    const t = Table.game({ players: 3 });
    t.apply([
      { e: "AuctionStarted", auction: { id: "A1", lot: { kind: "property", idx: 1 }, eligible: [pid(0), pid(1), pid(2)], passed: [], high: null, bids: [], startedAt: T0, endsAt: T0 + 10_000, hardEndAt: T0 + 30_000 } },
      { e: "BidPlaced", auctionId: "A1", by: pid(2), amount: 10, endsAt: T0 + 10_000 },
      { e: "AuctionPassed", auctionId: "A1", by: pid(1) },
      { e: "AuctionQueued", lots: [3] },
    ]);
    const evs = t.ok(pid(0), { type: "DeclareBankruptcy" });
    const a2 = ofType(evs, "AuctionStarted")[0]!.auction;
    expect(t.state.pending.find((it) => it.kind === "auction" && it.auction.id === a2.id && it.auction.eligible.includes(pid(0)))).toBeUndefined();
    const live = t.state.pending.find((it) => it.kind === "auction");
    expect(live?.kind === "auction" ? live.auction.eligible : null).toEqual([pid(1), pid(2)]);
    t.ok(pid(1), { type: "PassAuction", auctionId: a2.id });
    const closed = t.ok(pid(2), { type: "PassAuction", auctionId: a2.id });
    expect(ofType(closed, "AuctionEnded")).toHaveLength(1);
  });
});

describe("private trades leak nothing to non-parties", () => {
  it("a non-party gets the same STALE as for an unknown trade, whatever the revision", () => {
    const t = Table.game({ players: 3, rules: { privateTrades: true } }).own(1, pid(0)).own(3, pid(1));
    t.ok(pid(0), { type: "ProposeTrade", to: pid(1), give: offer({ properties: [1] }), get: offer() });
    t.ok(pid(1), { type: "CounterTrade", tradeId: "T1", revision: 1, give: offer({ properties: [1] }), get: offer({ cash: 5 }) });
    const unknown = t.run(pid(2), { type: "AcceptTrade", tradeId: "T9", revision: 1 });
    for (const revision of [0, 1, 2, 3]) {
      expect(t.run(pid(2), { type: "CounterTrade", tradeId: "T1", revision, give: offer({ properties: [1] }), get: offer() })).toEqual(unknown);
      expect(t.run(pid(2), { type: "AcceptTrade", tradeId: "T1", revision })).toEqual(unknown);
    }
    expect(t.run(pid(2), { type: "RejectTrade", tradeId: "T1" })).toEqual(unknown);
    expect(t.run(pid(2), { type: "WithdrawTrade", tradeId: "T1" })).toEqual(unknown);
  });

  it("without privateTrades a non-party gets 'not your trade'", () => {
    const t = Table.game({ players: 3 }).own(1, pid(0));
    t.ok(pid(0), { type: "ProposeTrade", to: pid(1), give: offer({ properties: [1] }), get: offer() });
    expect(t.run(pid(2), { type: "AcceptTrade", tradeId: "T1", revision: 5 })).toMatchObject({ ok: false, error: { code: "INVALID_TRADE" } });
  });

  it("hidden trade commands emit no public AfkReset naming the actor", () => {
    const t = Table.game({ players: 3, rules: { privateTrades: true } }).own(1, pid(0));
    t.apply([{ e: "AutoAction", player: pid(0), action: "Roll", afkStrikes: 1, removeAt: null }]);
    const evs = t.ok(pid(0), { type: "ProposeTrade", to: pid(1), give: offer({ properties: [1] }), get: offer() });
    expect(ofType(evs, "AfkReset")).toEqual([]);
    // Without privateTrades the reset still happens.
    const u = Table.game({ players: 3 }).own(1, pid(0));
    u.apply([{ e: "AutoAction", player: pid(0), action: "Roll", afkStrikes: 1, removeAt: null }]);
    expect(ofType(u.ok(pid(0), { type: "ProposeTrade", to: pid(1), give: offer({ properties: [1] }), get: offer() }), "AfkReset")).toHaveLength(1);
  });
});
