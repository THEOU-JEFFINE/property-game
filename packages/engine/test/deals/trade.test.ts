// Group C: trades (revisions, STALE, void, expiry, private redaction) and mortgage transfer.
import { describe, expect, it } from "vitest";
import { fold, nextDeadlines, offerError, projectFor, redactFor, stateHash, type GameEvent, type TradeOffer } from "../../src";
import { legalTrade, voidInvalidTrades } from "../../src/deals/trade";
import { legalMortgageTransfer, openMortgageTransfer } from "../../src/deals/mortgageTransfer";
import { T0, Table, pid } from "../fixtures";
import { within } from "../fixtures/deals";

const offer = (o: Partial<TradeOffer> = {}): TradeOffer => ({ cash: 0, properties: [], releasePasses: [], ...o });
const pass = (player: string, cardId: string): GameEvent => ({ e: "CardDrawn", player, deck: "deckA", cardId, kept: true });

/** p0 owns 1 and 5, p1 owns 3 and 9, p1 holds pass a11. */
function table(players = 3, rules = {}) {
  return Table.game({ players, rules }).own(1, pid(0)).own(5, pid(0)).own(3, pid(1)).own(9, pid(1)).apply([pass(pid(1), "a11")]);
}

describe("offerError", () => {
  const cases: { name: string; setup?: (t: Table) => void; from?: string; to?: string; give: TradeOffer; get: TradeOffer; err: RegExp | null }[] = [
    { name: "property for cash", give: offer({ properties: [1] }), get: offer({ cash: 50 }), err: null },
    { name: "pass for a property", give: offer({ properties: [5] }), get: offer({ releasePasses: ["a11"] }), err: null },
    { name: "one-sided gift of a property", give: offer({ properties: [1] }), get: offer(), err: null },
    { name: "mortgaged property is fine", setup: (t) => t.apply([{ e: "MortgageChanged", idx: 1, mortgaged: true, amount: 30 }]), give: offer({ properties: [1] }), get: offer(), err: null },
    { name: "yourself", to: pid(0), give: offer({ properties: [1] }), get: offer(), err: /yourself/ },
    { name: "cash only", give: offer({ cash: 10 }), get: offer(), err: /at least one property/ },
    { name: "cash both sides", give: offer({ cash: 10, properties: [1] }), get: offer({ cash: 5 }), err: /one side/ },
    { name: "negative cash", give: offer({ properties: [1] }), get: offer({ cash: -5 }), err: /whole number/ },
    { name: "fractional cash", give: offer({ properties: [1] }), get: offer({ cash: 2.5 }), err: /whole number/ },
    { name: "not yours", give: offer({ properties: [3] }), get: offer(), err: /not theirs/ },
    { name: "not theirs", give: offer(), get: offer({ properties: [5] }), err: /not theirs/ },
    { name: "not a property", give: offer({ properties: [2] }), get: offer(), err: /not a property/ },
    { name: "duplicate property", give: offer({ properties: [1, 1] }), get: offer(), err: /twice/ },
    { name: "duplicate pass", give: offer(), get: offer({ releasePasses: ["a11", "a11"] }), err: /twice/ },
    { name: "pass not held", give: offer({ releasePasses: ["b05"] }), get: offer(), err: /not held/ },
    { name: "buildings in the group", setup: (t) => t.own(3, pid(0), { small: 1 }), give: offer({ properties: [1] }), get: offer(), err: /buildings/ },
    { name: "locked", setup: (t) => t.apply([{ e: "MortgageTransferOpened", player: pid(0), props: [1], deadlineAt: T0 + 1 }]), give: offer({ properties: [1] }), get: offer(), err: /locked/ },
    { name: "offline partner", setup: (t) => t.apply([{ e: "ConnectionChanged", player: pid(1), connected: false, at: T0, removeAt: T0 + 1 }]), give: offer({ properties: [1] }), get: offer(), err: /offline/ },
    { name: "partner out of the game", setup: (t) => t.apply([{ e: "PlayerBankrupt", player: pid(1), to: "bank" }]), give: offer({ properties: [1] }), get: offer(), err: /out of the game/ },
    { name: "unknown partner", to: "ghost", give: offer({ properties: [1] }), get: offer(), err: /no player/ },
  ];
  it.each(cases)("$name", ({ setup, from, to, give, get, err }) => {
    const t = table();
    setup?.(t);
    const res = offerError(t.state, from ?? pid(0), to ?? pid(1), give, get);
    if (err === null) expect(res).toBeNull();
    else expect(res).toMatch(err);
  });

  it("not in a game", () => {
    expect(offerError(Table.lobby().state, pid(0), pid(1), offer({ properties: [1] }), offer())).toMatch(/not in a game/);
  });
});

describe("propose, counter, accept", () => {
  it("revisions: counter bumps the revision, old revision accepts are STALE, the counterer cannot accept", () => {
    const t = table();
    t.ok(pid(0), { type: "ProposeTrade", to: pid(1), give: offer({ properties: [1] }), get: offer({ properties: [3] }) });
    expect(t.state.trades["T1"]).toMatchObject({ revision: 1, from: pid(0), to: pid(1), lastActor: pid(0), status: "open", expiresAt: T0 + 120_000 });
    expect(t.run(pid(0), { type: "AcceptTrade", tradeId: "T1", revision: 1 })).toMatchObject({ ok: false, error: { code: "INVALID_TRADE" } });
    t.now += 1_000;
    t.ok(pid(1), { type: "CounterTrade", tradeId: "T1", revision: 1, give: offer({ properties: [1] }), get: offer({ properties: [3], cash: 0, releasePasses: ["a11"] }) });
    expect(t.state.trades["T1"]).toMatchObject({ revision: 2, lastActor: pid(1), expiresAt: T0 + 121_000 });
    expect(t.run(pid(0), { type: "AcceptTrade", tradeId: "T1", revision: 1 })).toMatchObject({ ok: false, error: { code: "STALE" } });
    expect(t.run(pid(1), { type: "AcceptTrade", tradeId: "T1", revision: 2 })).toMatchObject({ ok: false, error: { code: "INVALID_TRADE" } });
    const evs = t.ok(pid(0), { type: "AcceptTrade", tradeId: "T1", revision: 2 });
    expect(evs.slice(0, 5).map((e) => e.e)).toEqual(["TradeUpdated", "OwnershipTransferred", "OwnershipTransferred", "ReleasePassTransferred", "TradeExecuted"]);
    expect(t.state.properties[1]!.owner).toBe(pid(1));
    expect(t.state.properties[3]!.owner).toBe(pid(0));
    expect(t.player(pid(0)).releasePasses).toEqual(["a11"]);
    expect(t.state.trades).toEqual({});
    // A second accept of the same revision: the trade is gone.
    expect(t.run(pid(0), { type: "AcceptTrade", tradeId: "T1", revision: 2 })).toMatchObject({ ok: false, error: { code: "STALE" } });
  });

  it("cash moves both ways at execution and is re-checked", () => {
    const t = table();
    t.ok(pid(1), { type: "ProposeTrade", to: pid(0), give: offer({ properties: [3] }), get: offer({ cash: 700 }) });
    t.setCash(pid(0), 600);
    expect(t.run(pid(0), { type: "AcceptTrade", tradeId: "T1", revision: 1 })).toMatchObject({ ok: false, error: { code: "INSUFFICIENT_FUNDS" } });
    t.setCash(pid(0), 700);
    t.ok(pid(0), { type: "AcceptTrade", tradeId: "T1", revision: 1 });
    expect([t.player(pid(0)).cash, t.player(pid(1)).cash]).toEqual([0, 2_200]);
  });

  it("propose checks: INVALID_TRADE, INSUFFICIENT_FUNDS, LIMIT_REACHED", () => {
    const t = table(3);
    expect(t.run(pid(0), { type: "ProposeTrade", to: pid(1), give: offer({ cash: 5 }), get: offer() })).toMatchObject({ ok: false, error: { code: "INVALID_TRADE" } });
    expect(t.run(pid(0), { type: "ProposeTrade", to: pid(1), give: offer({ cash: 5_000 }), get: offer({ properties: [3] }) })).toMatchObject({ ok: false, error: { code: "INSUFFICIENT_FUNDS" } });
    for (let i = 0; i < 5; i++) t.ok(pid(0), { type: "ProposeTrade", to: pid(1), give: offer({ cash: 1 }), get: offer({ properties: [3] }) });
    expect(t.run(pid(0), { type: "ProposeTrade", to: pid(1), give: offer({ cash: 1 }), get: offer({ properties: [3] }) })).toMatchObject({ ok: false, error: { code: "LIMIT_REACHED" } });
    expect(t.run(pid(1), { type: "ProposeTrade", to: pid(0), give: offer({ properties: [3] }), get: offer() }).ok).toBe(true);
  });

  it("counter checks: STALE, not a party, bad terms, own cash", () => {
    const t = table();
    t.ok(pid(0), { type: "ProposeTrade", to: pid(1), give: offer({ properties: [1] }), get: offer() });
    const c = (actor: string, revision: number, give: TradeOffer, get: TradeOffer) => t.run(actor, { type: "CounterTrade", tradeId: "T1", revision, give, get });
    expect(c(pid(1), 2, offer({ properties: [1] }), offer())).toMatchObject({ ok: false, error: { code: "STALE" } });
    expect(t.run(pid(1), { type: "CounterTrade", tradeId: "T9", revision: 1, give: offer(), get: offer() })).toMatchObject({ ok: false, error: { code: "STALE" } });
    expect(c(pid(2), 1, offer({ properties: [1] }), offer())).toMatchObject({ ok: false, error: { code: "INVALID_TRADE" } });
    expect(c(pid(1), 1, offer({ properties: [3] }), offer())).toMatchObject({ ok: false, error: { code: "INVALID_TRADE" } });
    expect(c(pid(1), 1, offer({ properties: [1] }), offer({ cash: 9_999 }))).toMatchObject({ ok: false, error: { code: "INSUFFICIENT_FUNDS" } });
    // The counterer pays their own side; that is the cash checked.
    expect(c(pid(1), 1, offer({ properties: [1], cash: 0 }), offer({ cash: 100 })).ok).toBe(true);
    t.now = T0 + 120_000;
    expect(c(pid(0), 2, offer({ properties: [1] }), offer())).toMatchObject({ ok: false, error: { code: "STALE" } });
    expect(t.run(pid(0), { type: "AcceptTrade", tradeId: "T1", revision: 2 })).toMatchObject({ ok: false, error: { code: "STALE" } });
  });

  it("reject only by the receiver, withdraw only by the proposer, closed trades STALE", () => {
    const t = table();
    t.ok(pid(0), { type: "ProposeTrade", to: pid(1), give: offer({ properties: [1] }), get: offer() });
    t.ok(pid(0), { type: "ProposeTrade", to: pid(1), give: offer({ properties: [5] }), get: offer() });
    expect(t.run(pid(0), { type: "RejectTrade", tradeId: "T1" })).toMatchObject({ ok: false, error: { code: "INVALID_TRADE" } });
    expect(t.run(pid(1), { type: "WithdrawTrade", tradeId: "T1" })).toMatchObject({ ok: false, error: { code: "INVALID_TRADE" } });
    expect(t.ok(pid(1), { type: "RejectTrade", tradeId: "T1" })[0]).toMatchObject({ e: "TradeUpdated", trade: { id: "T1", status: "rejected" } });
    expect(t.ok(pid(0), { type: "WithdrawTrade", tradeId: "T2" })[0]).toMatchObject({ e: "TradeUpdated", trade: { id: "T2", status: "withdrawn" } });
    expect(t.run(pid(1), { type: "RejectTrade", tradeId: "T1" })).toMatchObject({ ok: false, error: { code: "STALE" } });
    expect(t.run(pid(0), { type: "WithdrawTrade", tradeId: "T2" })).toMatchObject({ ok: false, error: { code: "STALE" } });
  });

  it("trade commands in the lobby are ILLEGAL_PHASE", () => {
    const t = Table.lobby({ players: 2 });
    expect(t.run(pid(0), { type: "ProposeTrade", to: pid(1), give: offer({ properties: [1] }), get: offer() })).toMatchObject({ ok: false, error: { code: "ILLEGAL_PHASE" } });
  });
});

describe("void and expiry", () => {
  const voidCases: { name: string; ev: GameEvent[] }[] = [
    { name: "property changed hands", ev: [{ e: "OwnershipTransferred", idx: 1, from: pid(0), to: pid(2) }] },
    { name: "buildings in a traded group", ev: [{ e: "OwnershipTransferred", idx: 7, from: null, to: pid(1) }, { e: "BuildingChanged", idx: 7, small: 1, large: false, bankSmall: 7, bankLarge: 2, reason: "build" }] },
    { name: "asset locked", ev: [{ e: "MortgageTransferOpened", player: pid(0), props: [1], deadlineAt: T0 + 1 }] },
    { name: "pass used", ev: [{ e: "ReleasePassReturned", player: pid(1), cardId: "a11", reason: "used" }] },
    { name: "partner disconnected", ev: [{ e: "ConnectionChanged", player: pid(1), connected: false, at: T0, removeAt: T0 + 1 }] },
    { name: "partner bankrupt", ev: [{ e: "PlayerBankrupt", player: pid(1), to: "bank" }] },
    { name: "partner removed", ev: [{ e: "PlayerRemoved", player: pid(1), reason: "kicked" }] },
  ];
  it.each(voidCases)("voided when $name", ({ ev }) => {
    const t = table();
    t.own(6, pid(0));
    t.ok(pid(0), { type: "ProposeTrade", to: pid(1), give: offer({ properties: [1] }), get: offer({ releasePasses: ["a11"] }) });
    t.ok(pid(0), { type: "ProposeTrade", to: pid(1), give: offer({ properties: [6] }), get: offer({ releasePasses: ["a11"] }) });
    t.apply(ev);
    const evs = within(t, (tx) => voidInvalidTrades(tx));
    expect(evs.length).toBeGreaterThan(0);
    expect(evs.every((e) => e.e === "TradeUpdated" && e.trade.status === "void")).toBe(true);
    expect(within(t, (tx) => voidInvalidTrades(tx))).toEqual([]);
  });

  it("mortgaging or cash changes do not void", () => {
    const t = table();
    t.ok(pid(0), { type: "ProposeTrade", to: pid(1), give: offer({ properties: [1] }), get: offer({ cash: 100 }) });
    t.apply([{ e: "MortgageChanged", idx: 1, mortgaged: true, amount: 30 }]).setCash(pid(1), 0);
    expect(within(t, (tx) => voidInvalidTrades(tx))).toEqual([]);
  });

  it("voids in numeric id order", () => {
    const t = table().apply([
      { e: "TradeUpdated", trade: { id: "T10", revision: 1, from: pid(0), to: pid(1), give: offer({ properties: [1] }), get: offer(), lastActor: pid(0), status: "open", expiresAt: T0 + 1 } },
      { e: "TradeUpdated", trade: { id: "T2", revision: 1, from: pid(0), to: pid(1), give: offer({ properties: [1] }), get: offer(), lastActor: pid(0), status: "open", expiresAt: T0 + 1 } },
      { e: "ConnectionChanged", player: pid(1), connected: false, at: T0, removeAt: T0 + 1 },
    ]);
    expect(within(t, (tx) => voidInvalidTrades(tx)).map((e) => e.e === "TradeUpdated" && e.trade.id)).toEqual(["T2", "T10"]);
  });

  it("expires at the trade TTL through Timeout", () => {
    const t = table();
    t.ok(pid(0), { type: "ProposeTrade", to: pid(1), give: offer({ properties: [1] }), get: offer() });
    const d = nextDeadlines(t.state).find((x) => x.kind === "trade")!;
    expect(d.at).toBe(T0 + 120_000);
    t.now = d.at;
    expect(t.ok("system", { type: "Timeout", timerToken: d.timerToken })).toContainEqual(expect.objectContaining({ e: "TradeUpdated", trade: expect.objectContaining({ status: "expired" }) }));
    expect(t.state.trades).toEqual({});
  });
});

describe("private trades", () => {
  it("non-parties see only TradeActivity and the public result; views converge", () => {
    const t = table(3, { privateTrades: true });
    const start = t.state;
    t.ok(pid(0), { type: "ProposeTrade", to: pid(1), give: offer({ properties: [1] }), get: offer({ cash: 50 }) });
    t.ok(pid(1), { type: "AcceptTrade", tradeId: "T1", revision: 1 });
    const all = t.log.flat();
    for (const v of [pid(0), pid(1), pid(2), "spectator"] as const) {
      const red = redactFor(t.state, all, v);
      expect(red).toHaveLength(all.length);
      const party = v === pid(0) || v === pid(1);
      expect(red.some((e) => e.e === "TradeUpdated")).toBe(party);
      if (!party) {
        expect(red.filter((e) => e.e === "TradeActivity")).toEqual([
          { e: "TradeActivity", tradeId: "T1", status: "open" },
          { e: "TradeActivity", tradeId: "T1", status: "accepted" },
        ]);
        expect(red).toContainEqual({ e: "TradeExecuted", tradeId: "T1", revision: 1 });
      }
      expect(stateHash(fold(projectFor(start, v), red))).toBe(stateHash(projectFor(t.state, v)));
    }
  });

  it("an open private trade is hidden from others", () => {
    const t = table(3, { privateTrades: true });
    t.ok(pid(0), { type: "ProposeTrade", to: pid(1), give: offer({ properties: [1] }), get: offer() });
    expect(Object.keys(projectFor(t.state, pid(2)).trades)).toEqual([]);
    expect(Object.keys(projectFor(t.state, pid(1)).trades)).toEqual(["T1"]);
    // nextNo stays in step for a viewer who saw only the stand-in.
    const red = redactFor(t.state, t.log.flat(), pid(2));
    expect(fold(projectFor(Table.game({ players: 3, rules: { privateTrades: true } }).state, pid(2)), red).nextNo).toBe(t.state.nextNo);
  });
});

describe("mortgage transfer", () => {
  function received() {
    const t = table();
    t.apply([{ e: "MortgageChanged", idx: 1, mortgaged: true, amount: 30 }, { e: "MortgageChanged", idx: 5, mortgaged: true, amount: 100 }]);
    t.ok(pid(0), { type: "ProposeTrade", to: pid(1), give: offer({ properties: [1, 5] }), get: offer({ properties: [3] }) });
    t.ok(pid(1), { type: "AcceptTrade", tradeId: "T1", revision: 1 });
    return t;
  }

  it("a trade with mortgaged property opens one transfer for the receiver, locking it", () => {
    const t = received();
    expect(t.state.pending).toEqual([{ kind: "mortgageTransfer", player: pid(1), props: [1, 5], deadlineAt: T0 + 15_000 }]);
    expect(t.state.properties[5]!.lockedBy).toEqual({ kind: "mortgageTransfer", ref: pid(1) });
    expect(legalMortgageTransfer(t.state, t.player(pid(1)), t.now)).toHaveLength(2);
    expect(legalMortgageTransfer(t.state, t.player(pid(0)), t.now)).toEqual([]);
  });

  it("keep: pays 10% of the mortgage value (rounded up) per property", () => {
    const t = received();
    const cash = t.player(pid(1)).cash;
    t.ok(pid(1), { type: "ResolveMortgageTransfer", choices: [{ idx: 5, payOffNow: false }, { idx: 1, payOffNow: false }] });
    expect(t.player(pid(1)).cash).toBe(cash - 3 - 10);
    expect(t.state.pending).toEqual([]);
    expect(t.state.properties[1]).toMatchObject({ mortgaged: true });
    expect(t.state.properties[1]!.lockedBy).toBeUndefined();
  });

  it("pay off: value plus interest, unmortgaged", () => {
    const t = received();
    const cash = t.player(pid(1)).cash;
    t.ok(pid(1), { type: "ResolveMortgageTransfer", choices: [{ idx: 1, payOffNow: true }, { idx: 5, payOffNow: false }] });
    expect(t.player(pid(1)).cash).toBe(cash - 33 - 10);
    expect(t.state.properties[1]!.mortgaged).toBe(false);
  });

  it("short of cash: the cost becomes a debt", () => {
    const t = received();
    t.setCash(pid(1), 5);
    t.ok(pid(1), { type: "ResolveMortgageTransfer", choices: [{ idx: 1, payOffNow: false }, { idx: 5, payOffNow: false }] });
    expect(t.state.pending).toMatchObject([{ kind: "debt", debt: { debtor: pid(1), creditors: [{ to: "bank", amount: 8 }], total: 13 } }]);
  });

  it("checks: only its player, only on top, exact choices", () => {
    const t = received();
    expect(t.run(pid(0), { type: "ResolveMortgageTransfer", choices: [] })).toMatchObject({ ok: false, error: { code: "ILLEGAL_PHASE" } });
    expect(t.run(pid(1), { type: "ResolveMortgageTransfer", choices: [{ idx: 1, payOffNow: false }] })).toMatchObject({ ok: false, error: { code: "INVALID" } });
    expect(t.run(pid(1), { type: "ResolveMortgageTransfer", choices: [{ idx: 1, payOffNow: false }, { idx: 1, payOffNow: true }] })).toMatchObject({ ok: false, error: { code: "INVALID" } });
    expect(t.run(pid(1), { type: "ResolveMortgageTransfer", choices: [{ idx: 1, payOffNow: false }, { idx: 9, payOffNow: false }] })).toMatchObject({ ok: false, error: { code: "INVALID" } });
  });

  it("timeout keeps everything, pays the fees and strikes", () => {
    const t = received();
    const d = nextDeadlines(t.state).find((x) => x.kind === "mortgageTransfer")!;
    t.now = d.at;
    const evs = t.ok("system", { type: "Timeout", timerToken: d.timerToken });
    expect(evs[0]).toMatchObject({ e: "AutoAction", player: pid(1), action: "ResolveMortgageTransfer" });
    expect(evs).toContainEqual({ e: "MoneyTransferred", from: pid(1), to: "bank", amount: 13, reason: "mortgageTransfer" });
    expect(t.state.pending).toEqual([]);
  });

  it("a second transfer for the same player merges the props", () => {
    const t = received();
    t.own(21, pid(1), { mortgaged: true });
    within(t, (tx) => openMortgageTransfer(tx, pid(1), [21, 3]), T0 + 5_000);
    expect(t.state.pending).toEqual([{ kind: "mortgageTransfer", player: pid(1), props: [1, 5, 21], deadlineAt: T0 + 20_000 }]);
  });
});

describe("legalTrade", () => {
  it("offers accept, a counter, reject/withdraw and one canned proposal per partner; each is accepted", () => {
    const t = table(3);
    t.own(13, pid(2));
    t.ok(pid(1), { type: "ProposeTrade", to: pid(0), give: offer({ properties: [3] }), get: offer({ cash: 10 }) });
    const mine = legalTrade(t.state, t.player(pid(0)), t.now);
    expect(mine).toEqual([
      { type: "AcceptTrade", tradeId: "T1", revision: 1 },
      // The counter asks 1 better for p0: pay 9 instead of 10.
      { type: "CounterTrade", tradeId: "T1", revision: 1, give: offer({ properties: [3] }), get: offer({ cash: 9 }) },
      { type: "RejectTrade", tradeId: "T1" },
      // p1 holds a release pass, so the canned offer is for the pass.
      { type: "ProposeTrade", to: pid(1), give: offer({ cash: 50 }), get: offer({ releasePasses: ["a11"] }) },
      { type: "ProposeTrade", to: pid(2), give: offer({ cash: 140 }), get: offer({ properties: [13] }) },
    ]);
    expect(legalTrade(t.state, t.player(pid(1)), t.now)).toContainEqual({ type: "WithdrawTrade", tradeId: "T1" });
    expect(legalTrade(t.state, t.player(pid(0)), T0 + 120_000).some((c) => c.type === "AcceptTrade")).toBe(false);
    for (const cmd of mine) {
      const copy = table(3).own(13, pid(2));
      copy.ok(pid(1), { type: "ProposeTrade", to: pid(0), give: offer({ properties: [3] }), get: offer({ cash: 10 }) });
      expect(copy.run(pid(0), cmd).ok).toBe(true);
    }
  });

  it("nothing for a disconnected player, bankrupt player, or in the lobby", () => {
    const t = table(3).apply([{ e: "ConnectionChanged", player: pid(0), connected: false, at: T0, removeAt: T0 + 1 }]);
    expect(legalTrade(t.state, t.player(pid(0)), t.now)).toEqual([]);
    const l = Table.lobby();
    expect(legalTrade(l.state, l.state.players[0]!, l.now)).toEqual([]);
  });
});
