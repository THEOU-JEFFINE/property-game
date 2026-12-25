// Cross-module flows end to end, only through decide and Timeout:
// landing -> rent or tax -> debt -> raise funds -> bankruptcy -> assets (transfer or auction) -> next turn.
import { describe, expect, it } from "vitest";
import { boardSel, legalActions, nextDeadlines, type GameEvent, type HouseRules } from "../src";
import { T0, Table, dice, pid } from "./fixtures";

const P0 = pid(0);
const P1 = pid(1);
const P2 = pid(2);
const names = (evs: GameEvent[]) => evs.map((e) => e.e);

/** Fire the deadline of the given kind (it must be listed) at its time. */
function fire(t: Table, kind: string): GameEvent[] {
  const d = nextDeadlines(t.state).find((x) => x.kind === kind);
  if (!d) throw new Error(`no ${kind} deadline in ${JSON.stringify(nextDeadlines(t.state))}`);
  t.now = Math.max(t.now, d.at);
  return t.ok("system", { type: "Timeout", timerToken: d.timerToken });
}

/** p1 owns group g2 fully built (rent on 8 with a large building is 600). */
function rentTrap(rules: Partial<HouseRules> = {}, cash = 100): Table {
  return Table.game({ players: 3, rules })
    .own(6, P1, { small: 4 })
    .own(7, P1, { small: 4 })
    .own(8, P1, { large: true })
    .own(1, P0)
    .setCash(P0, cash);
}

describe("landing to bankruptcy to the next turn", () => {
  it("rent opens a debt; raising funds pays part at once; the deadline bankrupts to the creditor, who gets a mortgage transfer; then the next turn", () => {
    const t = rentTrap();
    t.rng.push(...dice(3, 5));
    const roll = t.ok(P0, { type: "Roll", stepId: t.stepId });
    expect(names(roll)).toContain("DebtOpened");
    const debt = boardSel.topInterrupt(t.state);
    // settleDebts applies the cash at once: 100 paid, 500 still owed.
    expect(debt).toMatchObject({ kind: "debt", debt: { debtor: P0, total: 600, creditors: [{ to: P1, amount: 500 }] } });
    expect(t.player(P0).cash).toBe(0);

    // Raising funds while in debt pays the creditor in the same command.
    const m = t.ok(P0, { type: "Mortgage", idx: 1 });
    expect(m.filter((e) => e.e === "MoneyTransferred").map((e) => e.e === "MoneyTransferred" && [e.from, e.to, e.amount])).toEqual([
      ["bank", P0, 30],
      [P0, P1, 30],
    ]);
    expect(t.player(P0).cash).toBe(0);

    const out = fire(t, "debt");
    expect(names(out)).toContain("PlayerBankrupt");
    expect(out).toContainEqual({ e: "PlayerBankrupt", player: P0, to: P1 });
    expect(t.state.properties[1]).toMatchObject({ owner: P1, mortgaged: true });
    expect(boardSel.topInterrupt(t.state)).toMatchObject({ kind: "mortgageTransfer", player: P1 });

    // The heir keeps the mortgage at 10% of its value (30 -> 3).
    const before = t.player(P1).cash;
    t.ok(P1, { type: "ResolveMortgageTransfer", choices: [{ idx: 1, payOffNow: false }] });
    expect(t.player(P1).cash).toBe(before - 3);
    expect(t.state.pending).toEqual([]);
    expect(t.state.turn.player).toBe(P1);
    expect(t.state.phase.t).toBe("awaitRoll");
    expect(t.player(P0).status).toBe("bankrupt");
  });

  it("a debt that liquidation covers is paid at the deadline, liquidation stops at the amount, nobody goes bankrupt", () => {
    const t = rentTrap({}, 400).own(11, P0).own(13, P0).own(14, P0).own(23, P0);
    t.rng.push(...dice(3, 5));
    t.ok(P0, { type: "Roll", stepId: t.stepId });
    // 400 paid at once, 200 owed. Mortgages cheapest first: 1 (30), 11 (70), 13 (70), 14 (80) = 250 >= 200.
    const out = fire(t, "debt");
    expect(names(out)).not.toContain("PlayerBankrupt");
    expect(names(out)).toContain("DebtSettled");
    expect([1, 11, 13, 14, 23].map((i) => t.state.properties[i]!.mortgaged)).toEqual([true, true, true, true, false]);
    expect(t.player(P0)).toMatchObject({ status: "active", cash: 50 });
    expect(t.player(P1).cash).toBe(1500 + 600);
    // Back to the turn: p0 may end it.
    expect(legalActions(t.state, P0, t.now).map((c) => c.type)).toContain("EndTurn");
  });

  it.each([
    { split: "seatOrder" as const, atRoll: [[P1, 10]], atMortgage: [[P2, 10]] },
    { split: "proRata" as const, atRoll: [[P1, 5], [P2, 5]], atMortgage: [[P1, 5], [P2, 5]] },
  ])("a card paying each player opens a multi-creditor debt, split $split, paid off by raising funds", ({ split, atRoll, atMortgage }) => {
    const t = Table.game({ players: 3, rules: { multiCreditorSplit: split } }).own(1, P0).setCash(P0, 10);
    // a08 (pay 10 to each player) is the only card left in deckA.
    t.secret = { ...t.secret, deckOrder: { ...t.secret.deckOrder, deckA: ["a08"] } };
    t.apply([{ e: "DeckShuffled", deck: "deckA", count: 1 }]);
    t.rng.push(...dice(1, 1)); // 2 steps: space 2 draws from deckA
    const paidBy = (evs: GameEvent[]) => evs.flatMap((e) => (e.e === "MoneyTransferred" && e.from === P0 ? [[e.to, e.amount]] : []));
    const roll = t.ok(P0, { type: "Roll", stepId: t.stepId });
    expect(names(roll)).toEqual(expect.arrayContaining(["CardDrawn", "DebtOpened"]));
    expect(paidBy(roll)).toEqual(atRoll);
    const m = t.ok(P0, { type: "Mortgage", idx: 1 });
    expect(paidBy(m)).toEqual(atMortgage);
    expect(names(m)).toContain("DebtSettled");
    expect(t.state.pending).toEqual([]);
    expect(t.player(P0).cash).toBe(20);
    // The doubles roll again is still due.
    expect(t.state.phase.t).toBe("awaitRoll");
  });

  it("tax beyond liquidation value bankrupts to the bank; auctionAll auctions the lots; the winner pays; play goes on", () => {
    const t = Table.game({ players: 3, rules: { bankBankruptcy: "auctionAll" } }).own(1, P0).own(3, P0).setCash(P0, 5);
    t.moveTo(P0, 14);
    t.rng.push(...dice(1, 3)); // 14 + 4 = 18: tax 100
    const roll = t.ok(P0, { type: "Roll", stepId: t.stepId });
    expect(names(roll)).toContain("DebtOpened");
    const out = fire(t, "debt");
    expect(out).toContainEqual({ e: "PlayerBankrupt", player: P0, to: "bank" });
    const a = boardSel.currentAuction(t.state)!;
    expect(a.lot).toEqual({ kind: "property", idx: 1 });
    expect(a.eligible).toEqual([P1, P2]);
    expect(t.state.auctionQueue).toEqual([3]);

    t.ok(P1, { type: "PlaceBid", auctionId: a.id, amount: 10 });
    t.ok(P2, { type: "PassAuction", auctionId: a.id });
    expect(t.state.properties[1]!.owner).toBe(P1);
    expect(t.player(P1).cash).toBe(1490);
    // The queued lot starts next; nobody bids, it stays with the bank.
    const b = boardSel.currentAuction(t.state)!;
    expect(b.lot).toEqual({ kind: "property", idx: 3 });
    fire(t, "auction");
    expect(t.state.properties[3]!.owner).toBeNull();
    expect(t.state.pending).toEqual([]);
    expect(t.state.turn.player).toBe(P1);
    expect(t.state.phase.t).toBe("awaitRoll");
  });

  it("the last but one going bankrupt ends the game for the last one standing", () => {
    const t = Table.game({ players: 2 }).own(6, P1, { small: 4 }).own(7, P1, { small: 4 }).own(8, P1, { large: true }).setCash(P0, 0);
    t.rng.push(...dice(3, 5));
    t.ok(P0, { type: "Roll", stepId: t.stepId });
    const out = fire(t, "debt");
    expect(out).toContainEqual(expect.objectContaining({ e: "GameEnded", reason: "lastStanding", winners: [P1] }));
    expect(t.state.phase.t).toBe("gameOver");
    expect(nextDeadlines(t.state)).toEqual([]);
    expect(t.now).toBeGreaterThan(T0);
  });
});
