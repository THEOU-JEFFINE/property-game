// A small board that has every space kind and every card effect. Engine tests only;
// the real presets live in @game/content (which the engine may not import).
import type { BoardDef, CardDef, Space } from "../../src";

const street = (idx: number, group: string, price: number, buildCost: number, rent: [number, number, number, number, number, number]): Space => ({
  kind: "street",
  idx,
  group,
  price,
  buildCost,
  rent,
});

export const TEST_SPACES: Space[] = [
  { kind: "start", idx: 0 },
  street(1, "g1", 60, 50, [2, 10, 30, 90, 160, 250]),
  { kind: "card", idx: 2, deck: "deckA" },
  street(3, "g1", 60, 50, [4, 20, 60, 180, 320, 450]),
  { kind: "tax", idx: 4, amount: 200, pctOfNetWorth: 10 },
  { kind: "transit", idx: 5, price: 200, baseRent: 25 },
  street(6, "g2", 100, 50, [6, 30, 90, 270, 400, 550]),
  street(7, "g2", 100, 50, [6, 30, 90, 270, 400, 550]),
  street(8, "g2", 120, 50, [8, 40, 100, 300, 450, 600]),
  { kind: "utility", idx: 9, price: 150, multipliers: [4, 10] },
  { kind: "holdingCell", idx: 10 },
  street(11, "g3", 140, 100, [10, 50, 150, 450, 625, 750]),
  { kind: "card", idx: 12, deck: "deckB" },
  street(13, "g3", 140, 100, [10, 50, 150, 450, 625, 750]),
  street(14, "g3", 160, 100, [12, 60, 180, 500, 700, 900]),
  { kind: "transit", idx: 15, price: 200, baseRent: 25 },
  { kind: "free", idx: 16 },
  street(17, "g4", 200, 100, [16, 80, 220, 600, 800, 1000]),
  { kind: "tax", idx: 18, amount: 100 },
  street(19, "g4", 220, 100, [18, 90, 250, 700, 875, 1050]),
  { kind: "goToCell", idx: 20 },
  { kind: "utility", idx: 21, price: 150, multipliers: [4, 10] },
  { kind: "card", idx: 22, deck: "deckA" },
  street(23, "g4", 240, 100, [20, 100, 300, 750, 925, 1100]),
];

const A = (id: string, effect: CardDef["effect"]): CardDef => ({ id, deck: "deckA", effect });
const B = (id: string, effect: CardDef["effect"]): CardDef => ({ id, deck: "deckB", effect });

export const TEST_DECK_A: CardDef[] = [
  A("a01", { t: "moveTo", idx: 0, collectStart: true }),
  A("a02", { t: "moveBy", n: -3 }),
  A("a03", { t: "moveToNearest", kind: "transit", rentMultiplier: 2 }),
  A("a04", { t: "moveToNearest", kind: "utility", rentMultiplier: 10, reroll: true }),
  A("a05", { t: "bank", amount: 50 }),
  A("a06", { t: "bank", amount: -50 }),
  A("a07", { t: "eachPlayer", amount: 10 }),
  A("a08", { t: "eachPlayer", amount: -10 }),
  A("a09", { t: "repairs", perSmall: 25, perLarge: 100 }),
  A("a10", { t: "goToCell" }),
  A("a11", { t: "releasePass" }),
];

export const TEST_DECK_B: CardDef[] = [
  B("b01", { t: "moveTo", idx: 11, collectStart: true }),
  B("b02", { t: "moveBy", n: 2 }),
  B("b03", { t: "bank", amount: 100 }),
  B("b04", { t: "repairs", perSmall: 40, perLarge: 115 }),
  B("b05", { t: "releasePass" }),
  B("b06", { t: "goToCell" }),
];

export const TEST_BOARD: BoardDef = {
  id: "test24",
  version: 1,
  spaces: TEST_SPACES,
  groups: { g1: [1, 3], g2: [6, 7, 8], g3: [11, 13, 14], g4: [17, 19, 23] },
  decks: { deckA: TEST_DECK_A, deckB: TEST_DECK_B },
  stock: { small: 8, large: 2 },
  economy: { startingCash: 1500, salary: 200, transitMultipliers: [1, 2] },
};
