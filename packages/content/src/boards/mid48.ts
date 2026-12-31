// 48 spaces for 7-9 players (stage3-design §7): 4 corners + 44 side spaces = 28 streets in 10
// groups (2, 3 x 8, 2), 4 transit, 3 utilities (x4/x10/x20), 6 card spaces, 2 taxes, 1 side
// rest space. 35 properties, about 4.4 per player at 8. Names live in the theme.
// Economics are provisional (Stage 3 tuning).
import type { BoardDef, Space } from "@game/engine";
import { mid48Decks } from "../decks";
import { rentRow, scaledCost, type BoardEconomyParams } from "./rent";

/** mid48 with its default numbers; the tuning tool passes levers (stage3-design §8.2). */
export function mid48Board(p: BoardEconomyParams = {}): BoardDef {
  const st = (idx: number, group: string, price: number, buildCost: number): Space => ({ kind: "street", idx, group, price, buildCost: scaledCost(buildCost, p.buildCostScale), rent: rentRow(price, p.rentScale, p.buildRentScale) });
  const tr = (idx: number): Space => ({ kind: "transit", idx, price: 200, baseRent: p.transitBaseRent ?? 25 });
  const ut = (idx: number): Space => ({ kind: "utility", idx, price: 150, multipliers: [4, 10, 20] });

  /** Group n (1-10) starts at 60 + 38 (n - 1), rounded to 10; the k-th street adds 10 k. */
  const base = (n: number): number => Math.round((60 + 38 * (n - 1)) / 10) * 10;
  const cost = (n: number): number => (n <= 3 ? 50 : n <= 5 ? 100 : n <= 7 ? 150 : 200);
  const g = (idx: number, n: number, k: 0 | 1 | 2): Space => st(idx, `p${n}`, base(n) + 10 * k, cost(n));

  const spaces: Space[] = [
    { kind: "start", idx: 0 },
    // side 1
    g(1, 1, 0), { kind: "card", idx: 2, deck: "deckA" }, g(3, 1, 1), { kind: "tax", idx: 4, amount: 100 }, tr(5),
    g(6, 2, 0), g(7, 2, 1), g(8, 2, 2), g(9, 3, 0), g(10, 3, 1), g(11, 3, 2),
    { kind: "holdingCell", idx: 12 },
    // side 2
    g(13, 4, 0), ut(14), g(15, 4, 1), g(16, 4, 2), tr(17), { kind: "card", idx: 18, deck: "deckB" },
    g(19, 5, 0), g(20, 5, 1), { kind: "free", idx: 21 }, g(22, 5, 2), { kind: "card", idx: 23, deck: "deckA" },
    { kind: "free", idx: 24 },
    // side 3
    g(25, 6, 0), { kind: "card", idx: 26, deck: "deckB" }, g(27, 6, 1), g(28, 6, 2), tr(29),
    g(30, 7, 0), ut(31), g(32, 7, 1), { kind: "card", idx: 33, deck: "deckA" }, g(34, 7, 2), ut(35),
    { kind: "goToCell", idx: 36 },
    // side 4
    g(37, 8, 0), g(38, 8, 1), { kind: "card", idx: 39, deck: "deckB" }, g(40, 8, 2), tr(41),
    g(42, 9, 0), g(43, 9, 1), { kind: "tax", idx: 44, amount: 150, pctOfNetWorth: 10 }, g(45, 9, 2), g(46, 10, 0), g(47, 10, 1),
  ];

  const groups: BoardDef["groups"] = {};
  for (const s of spaces) if (s.kind === "street") groups[s.group] = [...(groups[s.group] ?? []), s.idx];

  return {
    id: "mid48",
    version: 1,
    spaces,
    groups,
    decks: mid48Decks,
    stock: p.stock ? { ...p.stock } : { small: 40, large: 15 },
    // 1.2x the classic cash; salary scaled to the 48-space lap (plan §5.4).
    economy: { startingCash: p.startingCash ?? 1800, salary: p.salary ?? 240, transitMultipliers: [1, 2, 4, 8] },
  };
}

export const MID48: BoardDef = mid48Board();
