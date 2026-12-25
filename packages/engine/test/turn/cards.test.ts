// Group A: decks and every card effect (stage2-design §5.6, §3.4).
import { describe, expect, it } from "vitest";
import type { BoardDef, DeckKind, GameEvent } from "../../src";
import { applyCardEffect, drawCard, initDecks, shuffleDeck } from "../../src/turn/cards";
import { Tx } from "../../src/tx";
import { TEST_BOARD, Table, pid, scriptedRng } from "../fixtures";
import { names, only, rollVals } from "../fixtures/turn";

/** Put cardId at the front of the deck's draw order. */
function front(t: Table, deck: DeckKind, cardId: string): Table {
  const rest = t.secret.deckOrder[deck].filter((c) => c !== cardId);
  t.secret = { ...t.secret, deckOrder: { ...t.secret.deckOrder, [deck]: [cardId, ...rest] } };
  return t;
}

/** p0 rolls 1 + 2 from 19 onto card space 22 (deckA) or from 9 onto 12 (deckB). Extra rng values follow the roll. */
function landOnCard(t: Table, deck: DeckKind, extra: number[] = []): GameEvent[] {
  t.moveTo(pid(0), deck === "deckA" ? 19 : 9);
  t.rng.push(...rollVals(1, 2), ...extra);
  return t.ok(pid(0), { type: "Roll", stepId: t.stepId });
}

const cash = (t: Table) => t.state.players.map((p) => p.cash);

describe("shuffle", () => {
  it("Fisher-Yates in the given draw order, secret only", () => {
    const t = Table.game();
    const bounds: number[] = [];
    const rng = scriptedRng([0, 1, 0]);
    const tx = new Tx(t.state, t.secret, { now: t.now, rng: { int: (n) => (bounds.push(n), rng.int(n)) }, content: t.content });
    shuffleDeck(tx, "deckA", ["w", "x", "y", "z"]);
    // i=3 j=0: z x y w; i=2 j=1: z y x w; i=1 j=0: y z x w
    expect(bounds).toEqual([4, 3, 2]);
    expect(tx.secret.deckOrder.deckA).toEqual(["y", "z", "x", "w"]);
    expect(tx.secret.deckOrder.deckB).toBe(t.secret.deckOrder.deckB);
    expect(t.secret.deckOrder.deckA).not.toEqual(["y", "z", "x", "w"]);
    expect(tx.events).toEqual([{ e: "DeckShuffled", deck: "deckA", count: 4 }]);
    expect(JSON.stringify(tx.state)).not.toContain('"y"');
  });

  it("initDecks shuffles deckA then deckB with every card", () => {
    const t = Table.game();
    const tx = new Tx(t.state, t.secret, { now: t.now, rng: scriptedRng([], 3), content: t.content });
    initDecks(tx);
    expect(tx.events).toEqual([
      { e: "DeckShuffled", deck: "deckA", count: TEST_BOARD.decks.deckA.length },
      { e: "DeckShuffled", deck: "deckB", count: TEST_BOARD.decks.deckB.length },
    ]);
    expect([...tx.secret.deckOrder.deckA].sort()).toEqual(TEST_BOARD.decks.deckA.map((c) => c.id));
    expect([...tx.secret.deckOrder.deckB].sort()).toEqual(TEST_BOARD.decks.deckB.map((c) => c.id));
  });
});

describe("draw", () => {
  it("takes the front card, records it publicly and discards it", () => {
    const t = front(Table.game(), "deckA", "a05");
    const evs = landOnCard(t, "deckA");
    expect(only(evs, "CardDrawn")[0]).toEqual({ e: "CardDrawn", player: pid(0), deck: "deckA", cardId: "a05", kept: false });
    expect(t.secret.deckOrder.deckA).not.toContain("a05");
    expect(t.secret.deckOrder.deckA).toHaveLength(10);
    expect(t.state.decks.deckA).toEqual({ remaining: 10, discards: ["a05"] });
  });

  it("reshuffles the discards when the pile is empty", () => {
    const t = Table.game();
    t.apply([
      { e: "DeckShuffled", deck: "deckA", count: 0 },
      { e: "CardDrawn", player: pid(1), deck: "deckA", cardId: "a05", kept: false },
      { e: "CardDrawn", player: pid(1), deck: "deckA", cardId: "a06", kept: false },
    ]);
    t.secret = { ...t.secret, deckOrder: { ...t.secret.deckOrder, deckA: [] } };
    const evs = landOnCard(t, "deckA", [0]); // shuffle [a05, a06], i=1 j=0 -> [a06, a05]
    expect(names(evs).slice(names(evs).indexOf("DeckShuffled"))).toEqual(expect.arrayContaining(["DeckShuffled", "CardDrawn"]));
    expect(only(evs, "DeckShuffled")[0]).toEqual({ e: "DeckShuffled", deck: "deckA", count: 2 });
    expect(only(evs, "CardDrawn")[0]).toMatchObject({ cardId: "a06" });
    expect(t.secret.deckOrder.deckA).toEqual(["a05"]);
    expect(t.state.decks.deckA).toEqual({ remaining: 1, discards: ["a06"] });
  });

  it("both pile and discards empty: nothing happens, the landing is done", () => {
    const t = Table.game();
    t.apply([{ e: "DeckShuffled", deck: "deckA", count: 0 }]);
    t.secret = { ...t.secret, deckOrder: { ...t.secret.deckOrder, deckA: [] } };
    const evs = landOnCard(t, "deckA");
    expect(names(evs)).not.toContain("CardDrawn");
    expect(names(evs)).not.toContain("DeckShuffled");
    expect(t.state.phase.t).toBe("postRoll");
  });

  it("a release pass is held out of the deck and survives a reshuffle", () => {
    const t = front(Table.game(), "deckA", "a11");
    const evs = landOnCard(t, "deckA");
    expect(only(evs, "CardDrawn")[0]).toMatchObject({ cardId: "a11", kept: true });
    expect(t.player(pid(0)).releasePasses).toEqual(["a11"]);
    expect(t.state.decks.deckA.discards).toEqual([]);
    expect(t.state.phase.t).toBe("postRoll");
    // Empty the pile: the reshuffle uses only the discards.
    t.apply([{ e: "DeckShuffled", deck: "deckA", count: 0 }, { e: "CardDrawn", player: pid(1), deck: "deckA", cardId: "a05", kept: false }]);
    t.secret = { ...t.secret, deckOrder: { ...t.secret.deckOrder, deckA: [] } };
    const tx = new Tx(t.state, t.secret, { now: t.now, rng: scriptedRng([]), content: t.content });
    drawCard(tx, pid(1), "deckA");
    expect(only(tx.events, "DeckShuffled")[0]).toMatchObject({ count: 1 });
    expect(tx.player(pid(0)).releasePasses).toEqual(["a11"]);
  });

  it("a state and secret that disagree is a bug", () => {
    const t = Table.game();
    t.secret = { ...t.secret, deckOrder: { ...t.secret.deckOrder, deckA: [] } };
    const tx = new Tx(t.state, t.secret, { now: t.now, rng: scriptedRng([]), content: t.content });
    expect(() => drawCard(tx, pid(0), "deckA")).toThrow(/disagree/);
  });
});

describe("card effects", () => {
  it("moveTo start, collect: salary (double on exact landing with the rule)", () => {
    for (const [double, pay] of [
      [false, 200],
      [true, 400],
    ] as const) {
      const t = front(Table.game({ rules: { doubleSalaryOnExactLanding: double } }), "deckA", "a01");
      const evs = landOnCard(t, "deckA");
      expect(only(evs, "SalaryPaid").map((e) => e.amount)).toEqual([pay]);
      expect(t.player(pid(0)).position).toBe(0);
      expect(t.state.phase.t).toBe("postRoll");
    }
  });

  it("moveTo a street, passing start, then the landing resolves there", () => {
    const t = front(Table.game(), "deckB", "b01");
    t.own(11, pid(1));
    const evs = landOnCard(t, "deckB"); // 12 -> 11 wraps past start
    expect(only(evs, "SalaryPaid")).toHaveLength(1);
    expect(only(evs, "MoneyTransferred").filter((e) => e.to === pid(1)).map((e) => e.amount)).toEqual([10]);
  });

  it("moveBy back: no salary, landing resolves", () => {
    const t = front(Table.game(), "deckA", "a02");
    const evs = landOnCard(t, "deckA");
    expect(only(evs, "TokenMoved").at(-1)).toMatchObject({ from: 22, to: 19, path: [21, 20, 19] });
    expect(names(evs)).not.toContain("SalaryPaid");
    expect(t.state.phase).toMatchObject({ t: "buyDecision", idx: 19 });
  });

  it("moveBy forward onto the next card space draws again", () => {
    const t = Table.game();
    const tx = new Tx(t.moveTo(pid(0), 0).state, t.secret, { now: t.now, rng: scriptedRng([]), content: t.content });
    // moveBy 2 from 0 lands on 2 (deckA); a01 is front: moveTo start.
    tx.emit({ e: "PhaseChanged", phase: { t: "resolvingLanding", player: pid(0), idx: 0 }, stepId: tx.state.stepId + 1, deadlineAt: null });
    applyCardEffect(tx, pid(0), { t: "moveBy", n: 2 });
    expect(only(tx.events, "CardDrawn")[0]).toMatchObject({ cardId: "a01" });
    expect(tx.player(pid(0)).position).toBe(0);
  });

  it.each([
    { owner: null, want: { phase: "buyDecision", rent: [] as number[] } },
    { owner: 1, want: { phase: "postRoll", rent: [50] } },
    { owner: 0, want: { phase: "postRoll", rent: [] as number[] } },
  ])("moveToNearest transit x2, owner $owner", ({ owner, want }) => {
    const t = front(Table.game(), "deckA", "a03");
    if (owner !== null) t.own(5, pid(owner));
    const evs = landOnCard(t, "deckA");
    expect(t.player(pid(0)).position).toBe(5);
    expect(only(evs, "SalaryPaid")).toHaveLength(1);
    expect(t.state.phase.t).toBe(want.phase);
    expect(only(evs, "MoneyTransferred").filter((e) => e.reason !== "salary" && e.from === pid(0)).map((e) => e.amount)).toEqual(want.rent);
  });

  it("moveToNearest utility with reroll: the rent roll is drawn when rent is due", () => {
    const t = front(Table.game(), "deckA", "a04").own(9, pid(1));
    const evs = landOnCard(t, "deckA", rollVals(3, 4));
    const rolls = only(evs, "DiceRolled");
    expect(rolls.map((r) => r.purpose)).toEqual(["move", "rent"]);
    expect(only(evs, "MoneyTransferred").filter((e) => e.to === pid(1)).map((e) => e.amount)).toEqual([70]);
    expect(t.state.lastDice).toEqual({ d1: 1, d2: 2 });
  });

  it.each([
    { name: "unowned", setup: (t: Table) => t, phase: "buyDecision" },
    { name: "own", setup: (t: Table) => t.own(9, pid(0)), phase: "postRoll" },
    { name: "mortgaged", setup: (t: Table) => t.own(9, pid(1), { mortgaged: true }), phase: "postRoll" },
  ])("moveToNearest utility with reroll, $name: no rent roll", ({ setup, phase }) => {
    const t = setup(front(Table.game(), "deckA", "a04"));
    const evs = landOnCard(t, "deckA");
    expect(only(evs, "DiceRolled").map((r) => r.purpose)).toEqual(["move"]);
    expect(t.player(pid(0)).position).toBe(9);
    expect(t.state.phase.t).toBe(phase);
  });

  it("moveToNearest utility without reroll: lastDice x multiplier", () => {
    const board: BoardDef = {
      ...TEST_BOARD,
      decks: { ...TEST_BOARD.decks, deckB: [{ id: "b99", deck: "deckB", effect: { t: "moveToNearest", kind: "utility", rentMultiplier: 3 } }] },
    };
    const t = front(Table.game({ board }), "deckB", "b99").own(21, pid(1));
    const evs = landOnCard(t, "deckB"); // 12 -> 21; dice 1 + 2 = 3; utility x4 (one owned) x3 = 36
    expect(only(evs, "DiceRolled")).toHaveLength(1);
    expect(only(evs, "MoneyTransferred").filter((e) => e.to === pid(1)).map((e) => e.amount)).toEqual([36]);
  });

  it("moveToNearest with no such space does nothing", () => {
    const board: BoardDef = {
      ...TEST_BOARD,
      spaces: TEST_BOARD.spaces.map((s) => (s.kind === "transit" ? { kind: "free", idx: s.idx } : s)),
      decks: { ...TEST_BOARD.decks, deckA: TEST_BOARD.decks.deckA },
    };
    const t = front(Table.game({ board }), "deckA", "a03");
    const evs = landOnCard(t, "deckA");
    expect(only(evs, "TokenMoved")).toHaveLength(1);
    expect(t.state.phase.t).toBe("postRoll");
  });

  it.each([
    { name: "bank pays", card: "a05", jackpot: "off" as const, cash: [1550, 1500, 1500, 1500], pot: 0 },
    { name: "pay the bank", card: "a06", jackpot: "off" as const, cash: [1450, 1500, 1500, 1500], pot: 0 },
    { name: "pay the jackpot (fixed)", card: "a06", jackpot: "taxesFinesAndFixed" as const, cash: [1450, 1500, 1500, 1500], pot: 50 },
    { name: "pay the bank (taxes and fines only)", card: "a06", jackpot: "taxesAndFines" as const, cash: [1450, 1500, 1500, 1500], pot: 0 },
    { name: "each player pays the drawer", card: "a07", jackpot: "off" as const, cash: [1530, 1490, 1490, 1490], pot: 0 },
    { name: "the drawer pays each player", card: "a08", jackpot: "off" as const, cash: [1470, 1510, 1510, 1510], pot: 0 },
  ])("$name", ({ card, jackpot, cash: want, pot }) => {
    const t = front(Table.game({ rules: { jackpot } }), "deckA", card);
    landOnCard(t, "deckA");
    expect(cash(t)).toEqual(want);
    expect(t.state.bank.jackpot).toBe(pot);
    expect(t.state.phase.t).toBe("postRoll");
  });

  it("eachPlayer charges in seat order after the drawer and skips players who are out", () => {
    const t = Table.game({ players: 4 });
    t.apply([{ e: "PlayerBankrupt", player: pid(2), to: "bank" }]);
    // Make p1 the turn player so the order wraps: p2 (out), p3, p0.
    t.apply([
      { e: "TurnStarted", player: pid(1), round: 1, opensAt: t.now, budgetAt: t.now + 45_000 },
      { e: "PhaseChanged", phase: { t: "awaitRoll", player: pid(1), opensAt: t.now }, stepId: t.stepId + 1, deadlineAt: t.now + 15_000 },
    ]);
    front(t, "deckA", "a07").moveTo(pid(1), 19);
    t.rng.push(...rollVals(1, 2));
    const evs = t.ok(pid(1), { type: "Roll", stepId: t.stepId });
    expect(only(evs, "MoneyTransferred").map((e) => e.from)).toEqual([pid(3), pid(0)]);
  });

  it("eachPlayer a player cannot pay: one debt per short debtor", () => {
    const t = front(Table.game(), "deckA", "a07").setCash(pid(1), 4).setCash(pid(3), 0);
    landOnCard(t, "deckA");
    const debts = t.state.pending.flatMap((it) => (it.kind === "debt" ? [it.debt] : []));
    expect(debts.map((d) => d.debtor)).toEqual([pid(1), pid(3)]);
    expect(t.player(pid(0)).cash).toBe(1500 + 10 + 4);
    expect(t.state.phase.t).toBe("resolvingLanding");
  });

  it("the drawer short of cash for eachPlayer gets one multi-creditor debt", () => {
    const t = front(Table.game(), "deckA", "a08").setCash(pid(0), 5);
    landOnCard(t, "deckA");
    const debt = t.state.pending.find((it) => it.kind === "debt");
    expect(debt).toMatchObject({ debt: { debtor: pid(0), total: 30 } });
    expect(t.player(pid(0)).cash).toBe(0);
  });

  it.each([
    { name: "small and large", own: [{ idx: 1, small: 2 }, { idx: 3, large: true }], total: 2 * 25 + 100 },
    { name: "no buildings", own: [{ idx: 1 }], total: 0 },
    { name: "transit and utility do not count", own: [{ idx: 5 }, { idx: 9 }, { idx: 6, small: 1 }], total: 25 },
  ])("repairs: $name", ({ own, total }) => {
    const t = front(Table.game(), "deckA", "a09");
    for (const o of own) t.own(o.idx, pid(0), o);
    const evs = landOnCard(t, "deckA");
    const paid = only(evs, "MoneyTransferred").filter((e) => e.from === pid(0));
    expect(paid.map((e) => e.amount)).toEqual(total > 0 ? [total] : []);
  });

  it("goToCell: to the cell, postRoll", () => {
    const t = front(Table.game(), "deckA", "a10");
    const evs = landOnCard(t, "deckA");
    expect(only(evs, "SentToCell")[0]).toMatchObject({ reason: "card" });
    expect(t.player(pid(0))).toMatchObject({ position: 10, cell: { detained: true } });
    expect(t.state.phase.t).toBe("postRoll");
  });

  it("a card move on a double still rolls again", () => {
    const t = front(Table.game(), "deckA", "a05").moveTo(pid(0), 20);
    t.rng.push(...rollVals(1, 1));
    t.ok(pid(0), { type: "Roll", stepId: t.stepId });
    expect(t.state.phase.t).toBe("awaitRoll");
  });
});
