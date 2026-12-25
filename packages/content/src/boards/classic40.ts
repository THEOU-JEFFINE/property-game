// 40 spaces, 28 properties: 22 streets in 8 groups, 4 transit, 2 utilities, 6 card
// spaces, 2 taxes, 4 corners. For 2-9 players. Names live in the theme.
import type { BoardDef, Space } from "@game/engine";
import { classic40Decks } from "../decks";
import { rentRow } from "./rent";

const st = (idx: number, group: string, price: number, buildCost: number): Space => ({ kind: "street", idx, group, price, buildCost, rent: rentRow(price) });
const tr = (idx: number): Space => ({ kind: "transit", idx, price: 200, baseRent: 25 });
const ut = (idx: number): Space => ({ kind: "utility", idx, price: 150, multipliers: [4, 10] });

const spaces: Space[] = [
  { kind: "start", idx: 0 },
  st(1, "c1", 60, 50),
  st(2, "c1", 70, 50),
  { kind: "card", idx: 3, deck: "deckA" },
  st(4, "c2", 100, 50),
  tr(5),
  st(6, "c2", 100, 50),
  { kind: "tax", idx: 7, amount: 150 },
  st(8, "c2", 120, 50),
  { kind: "card", idx: 9, deck: "deckB" },
  { kind: "holdingCell", idx: 10 },
  st(11, "c3", 140, 100),
  st(12, "c3", 150, 100),
  ut(13),
  st(14, "c3", 160, 100),
  tr(15),
  st(16, "c4", 180, 100),
  { kind: "card", idx: 17, deck: "deckA" },
  st(18, "c4", 190, 100),
  st(19, "c4", 200, 100),
  { kind: "free", idx: 20 },
  st(21, "c5", 220, 150),
  st(22, "c5", 230, 150),
  { kind: "card", idx: 23, deck: "deckB" },
  st(24, "c5", 240, 150),
  tr(25),
  st(26, "c6", 260, 150),
  ut(27),
  st(28, "c6", 270, 150),
  st(29, "c6", 280, 150),
  { kind: "goToCell", idx: 30 },
  st(31, "c7", 300, 200),
  { kind: "card", idx: 32, deck: "deckA" },
  st(33, "c7", 310, 200),
  st(34, "c7", 320, 200),
  tr(35),
  { kind: "tax", idx: 36, amount: 200, pctOfNetWorth: 10 },
  st(37, "c8", 350, 200),
  { kind: "card", idx: 38, deck: "deckB" },
  st(39, "c8", 400, 200),
];

export const CLASSIC40: BoardDef = {
  id: "classic40",
  version: 1,
  spaces,
  groups: {
    c1: [1, 2],
    c2: [4, 6, 8],
    c3: [11, 12, 14],
    c4: [16, 18, 19],
    c5: [21, 22, 24],
    c6: [26, 28, 29],
    c7: [31, 33, 34],
    c8: [37, 39],
  },
  decks: classic40Decks,
  stock: { small: 32, large: 12 },
  economy: { startingCash: 1500, salary: 200, transitMultipliers: [1, 2, 4, 8] },
};
