// Deck economics per board (effects only; text lives in the theme). Provisional.
// Our own mix: no deck may copy an existing game's card list (REVIEW.md). Keep the
// effects, targets and amounts here different from any published edition.
import type { BoardDef, CardDef, CardEffect, DeckKind } from "@game/engine";

const mk = (deck: DeckKind, prefix: string, effects: CardEffect[]): CardDef[] =>
  effects.map((effect, i) => ({ id: `${prefix}${String(i + 1).padStart(2, "0")}`, deck, effect }));

/** Deck A, "travel": short hops and trips. Targets are board idxs (a rest space, two streets, a transit). */
function deckA(t: { rest: number; mid: number; late: number; transit: number }): CardEffect[] {
  return [
    { t: "moveBy", n: 4 },
    { t: "moveBy", n: -2 },
    { t: "moveBy", n: 7 },
    { t: "moveTo", idx: t.rest, collectStart: true },
    { t: "moveTo", idx: t.mid, collectStart: true },
    { t: "moveTo", idx: t.late, collectStart: false },
    { t: "moveTo", idx: t.transit, collectStart: true },
    { t: "moveToNearest", kind: "transit", rentMultiplier: 1 },
    { t: "moveToNearest", kind: "utility", rentMultiplier: 1 },
    { t: "releasePass" },
    { t: "goToCell" },
    { t: "bank", amount: 75 },
    { t: "bank", amount: -30 },
    { t: "bank", amount: -45 },
    { t: "eachPlayer", amount: 20 },
    { t: "bank", amount: 110 },
  ];
}

/** Deck B, "ledger": mostly money. */
function deckB(): CardEffect[] {
  return [
    { t: "bank", amount: 160 },
    { t: "bank", amount: 55 },
    { t: "bank", amount: 35 },
    { t: "bank", amount: 95 },
    { t: "bank", amount: -70 },
    { t: "bank", amount: -25 },
    { t: "bank", amount: -110 },
    { t: "eachPlayer", amount: -15 },
    { t: "repairs", perSmall: 15, perLarge: 75 },
    { t: "releasePass" },
    { t: "moveBy", n: -4 },
    { t: "moveToNearest", kind: "utility", rentMultiplier: 6, reroll: true },
    { t: "moveTo", idx: 0, collectStart: true },
    { t: "bank", amount: 20 },
    { t: "bank", amount: -50 },
    { t: "moveBy", n: 3 },
  ];
}

export const classic40Decks: BoardDef["decks"] = {
  deckA: mk("deckA", "a", deckA({ rest: 20, mid: 26, late: 33, transit: 15 })),
  deckB: mk("deckB", "b", deckB()),
};

export const party60Decks: BoardDef["decks"] = {
  deckA: mk("deckA", "a", deckA({ rest: 30, mid: 41, late: 52, transit: 28 })),
  deckB: mk("deckB", "b", deckB()),
};

export const mid48Decks: BoardDef["decks"] = {
  deckA: mk("deckA", "a", deckA({ rest: 24, mid: 30, late: 42, transit: 17 })),
  deckB: mk("deckB", "b", deckB()),
};
