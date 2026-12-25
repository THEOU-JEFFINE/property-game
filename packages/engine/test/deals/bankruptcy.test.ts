// Group C: bankruptcy target, to a player, to the bank, turn player and host going bankrupt.
import { describe, expect, it } from "vitest";
import { boardSel, type Debt, type DebtCreditor, type GameEvent } from "../../src";
import { bankrupt, bankruptcyTarget } from "../../src/deals/bankruptcy";
import { T0, Table, pid } from "../fixtures";
import { activeIds, within } from "../fixtures/deals";

const open = (id: string, debtor: string, creditors: DebtCreditor[]): GameEvent => {
  const d: Debt = { id, debtor, creditors, total: creditors.reduce((n, c) => n + c.amount, 0), reason: "test", hardDeadlineAt: T0 + 150_000, deadlineAt: T0 + 60_000 };
  return { e: "DebtOpened", debt: d };
};
const pass = (player: string, cardId: string): GameEvent => ({ e: "CardDrawn", player, deck: cardId.startsWith("a") ? "deckA" : "deckB", cardId, kept: true });

describe("bankruptcyTarget", () => {
  const cases: { name: string; debts: DebtCreditor[][]; setup?: GameEvent[]; to: string }[] = [
    { name: "no debts: bank", debts: [], to: "bank" },
    { name: "one player creditor: that player", debts: [[{ to: pid(2), amount: 10 }]], to: pid(2) },
    { name: "same player over two debts: that player", debts: [[{ to: pid(2), amount: 10 }], [{ to: pid(2), amount: 5 }]], to: pid(2) },
    { name: "two creditors across debts: bank", debts: [[{ to: pid(2), amount: 10 }], [{ to: pid(3), amount: 5 }]], to: "bank" },
    { name: "player plus jackpot: bank", debts: [[{ to: pid(2), amount: 10 }, { to: "jackpot", amount: 5 }]], to: "bank" },
    { name: "paid-off creditor entries do not count", debts: [[{ to: pid(2), amount: 10 }, { to: pid(3), amount: 0 }]], to: pid(2) },
    { name: "creditor out of the game: bank", debts: [[{ to: pid(2), amount: 10 }]], setup: [{ e: "PlayerBankrupt", player: pid(2), to: "bank" }], to: "bank" },
  ];
  it.each(cases)("$name", ({ debts, setup, to }) => {
    const t = Table.game({ players: 4 });
    t.apply(debts.map((c, i) => open(`D${i + 1}`, pid(1), c))).apply(setup ?? []);
    expect(bankruptcyTarget(t.state, pid(1))).toBe(to);
  });
});

describe("bankrupt to a player", () => {
  it("clears buildings with refund, moves cash, properties (mortgages kept) and passes, then opens a mortgage transfer", () => {
    const t = Table.game({ players: 3 }).own(1, pid(1), { small: 1 }).own(3, pid(1), { small: 1 }).own(5, pid(1), { mortgaged: true }).own(9, pid(1));
    t.apply([pass(pid(1), "a11"), open("D1", pid(1), [{ to: pid(2), amount: 5_000 }])]).setCash(pid(1), 40);
    const evs = within(t, (tx) => bankrupt(tx, pid(1), pid(2)));
    const kinds = evs.map((e) => e.e);
    expect(kinds.indexOf("DebtSettled")).toBe(0);
    expect(kinds.filter((k) => k === "BuildingChanged")).toHaveLength(2);
    // 40 cash + 2 x half of 50 refunded, all to the creditor.
    expect(evs).toContainEqual({ e: "MoneyTransferred", from: pid(1), to: pid(2), amount: 90, reason: "bankruptcy" });
    expect([1, 3, 5, 9].map((i) => t.state.properties[i]!.owner)).toEqual([pid(2), pid(2), pid(2), pid(2)]);
    expect(t.state.properties[5]!.mortgaged).toBe(true);
    expect(t.player(pid(2)).releasePasses).toEqual(["a11"]);
    expect(t.state.pending).toEqual([{ kind: "mortgageTransfer", player: pid(2), props: [5], deadlineAt: T0 + 15_000 }]);
    expect(t.state.properties[5]!.lockedBy).toEqual({ kind: "mortgageTransfer", ref: pid(2) });
    expect(t.player(pid(1))).toMatchObject({ status: "bankrupt", cash: 0, releasePasses: [] });
    expect(evs.at(-1)).toEqual({ e: "PlayerBankrupt", player: pid(1), to: pid(2) });
    expect(t.state.bank.small).toBe(8);
  });

  it("an heir who is out of the game becomes the bank", () => {
    const t = Table.game({ players: 3 }).own(9, pid(1)).apply([{ e: "PlayerBankrupt", player: pid(2), to: "bank" }]);
    const evs = within(t, (tx) => bankrupt(tx, pid(1), pid(2)));
    expect(evs).toContainEqual({ e: "PlayerBankrupt", player: pid(1), to: "bank" });
    expect(t.state.properties[9]!.owner).toBeNull();
  });
});

describe("bankrupt to the bank", () => {
  it("returnUnowned: properties back unowned and unmortgaged, passes back to their decks, no refund", () => {
    const t = Table.game({ players: 3 }).own(1, pid(1), { small: 2 }).own(3, pid(1), { small: 2 }).own(5, pid(1), { mortgaged: true });
    t.apply([pass(pid(1), "b05")]).setCash(pid(1), 10);
    const evs = within(t, (tx) => bankrupt(tx, pid(1), "bank"));
    expect(evs).toContainEqual({ e: "MoneyTransferred", from: pid(1), to: "bank", amount: 10, reason: "bankruptcy" });
    expect(evs).toContainEqual({ e: "ReleasePassReturned", player: pid(1), cardId: "b05", reason: "bankrupt" });
    expect([1, 3, 5].map((i) => t.state.properties[i])).toEqual([1, 3, 5].map(() => ({ owner: null, mortgaged: false, small: 0, large: false })));
    expect(t.state.decks.deckB.discards).toEqual(["b05"]);
    expect(t.state.pending).toEqual([]);
    expect(t.state.bank.small).toBe(8);
  });

  it("auctionAll: the first lot is auctioned, the rest queue in idx order", () => {
    const t = Table.game({ players: 3, rules: { bankBankruptcy: "auctionAll" } }).own(9, pid(1)).own(1, pid(1)).own(5, pid(1));
    within(t, (tx) => bankrupt(tx, pid(1), "bank"));
    const a = boardSel.currentAuction(t.state)!;
    expect(a.lot.idx).toBe(1);
    expect(a.eligible).toEqual([pid(0), pid(2)]);
    expect(t.state.auctionQueue).toEqual([5, 9]);
  });

  it("drops the player from a running auction and their own mortgage transfer", () => {
    const t = Table.game({ players: 3 }).own(5, pid(1), { mortgaged: true });
    t.apply([
      { e: "MortgageTransferOpened", player: pid(1), props: [5], deadlineAt: T0 + 15_000 },
      { e: "AuctionStarted", auction: { id: "A1", lot: { kind: "property", idx: 1 }, eligible: [pid(0), pid(1), pid(2)], passed: [], high: null, bids: [], startedAt: T0, endsAt: T0 + 10_000, hardEndAt: T0 + 30_000 } },
    ]);
    within(t, (tx) => bankrupt(tx, pid(1), "bank"));
    expect(t.state.pending.map((i) => i.kind)).toEqual(["auction"]);
    expect(boardSel.currentAuction(t.state)!.eligible).not.toContain(pid(1));
    expect(t.state.properties[5]).toEqual({ owner: null, mortgaged: false, small: 0, large: false });
  });
});

describe("bankruptcy through decide", () => {
  it("the turn player going bankrupt mid-landing ends their turn", () => {
    const t = Table.game({ players: 3 });
    t.apply([{ e: "PhaseChanged", phase: { t: "buyDecision", player: pid(0), idx: 9 }, stepId: 2, deadlineAt: T0 + 15_000 }]);
    t.ok(pid(0), { type: "DeclareBankruptcy" });
    expect(t.state.turn.player).toBe(pid(1));
    expect(t.state.phase).toMatchObject({ t: "awaitRoll", player: pid(1) });
  });

  it("the host role moves on at once", () => {
    const t = Table.game({ players: 3 });
    const evs = t.ok(pid(0), { type: "DeclareBankruptcy" });
    expect(evs).toContainEqual({ e: "HostChanged", from: 0, to: 1, reason: "bankrupt" });
  });

  it("the last but one going bankrupt ends the game for the last one standing", () => {
    const t = Table.game({ players: 2 }).own(9, pid(1));
    const evs = t.ok(pid(1), { type: "DeclareBankruptcy" });
    expect(t.state.phase).toEqual({ t: "gameOver", winners: [pid(0)], reason: "lastStanding" });
    expect(evs.find((e) => e.e === "GameEnded")).toMatchObject({ winners: [pid(0)], reason: "lastStanding", seedReveal: "00.11" });
    expect(evs.filter((e) => e.e === "TurnStarted")).toEqual([]);
  });

  it("voids their trades and moves debts owed to them to the bank", () => {
    const t = Table.game({ players: 3 }).own(1, pid(1)).own(3, pid(2)).setCash(pid(2), 0);
    t.apply([open("D1", pid(2), [{ to: pid(1), amount: 100 }])]);
    t.ok(pid(1), { type: "ProposeTrade", to: pid(0), give: { cash: 0, properties: [1], releasePasses: [] }, get: { cash: 10, properties: [], releasePasses: [] } });
    expect(Object.keys(t.state.trades)).toHaveLength(1);
    const evs = t.ok(pid(1), { type: "DeclareBankruptcy" });
    expect(t.state.trades).toEqual({});
    expect(evs.some((e) => e.e === "TradeUpdated" && e.trade.status === "void")).toBe(true);
    const d = t.state.pending.find((i) => i.kind === "debt");
    expect(d && d.kind === "debt" && d.debt.creditors).toEqual([{ to: "bank", amount: 100 }]);
    expect(activeIds(t.state)).toEqual([pid(0), pid(2)]);
  });

  it("bankrupt on a player already out does nothing", () => {
    const t = Table.game({ players: 3 }).apply([{ e: "PlayerBankrupt", player: pid(1), to: "bank" }]);
    expect(within(t, (tx) => bankrupt(tx, pid(1), "bank"))).toEqual([]);
  });
});
