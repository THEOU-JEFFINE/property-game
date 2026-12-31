// 60 spaces for 10-12 players (plan §5.4): 4 corners + 56 side spaces = 36 streets in 12
// groups, 6 transit, 3 utilities (x4/x10/x20), 6 card spaces, 3 taxes, 2 rest spaces.
// 45 properties, about 3.75 per player. Names live in the theme.
import type { BoardDef, Space } from "@game/engine";
import { party60Decks } from "../decks";
import { rentRow, scaledCost, type BoardEconomyParams } from "./rent";

/**
 * Stage 3 tuned numbers (PROVISIONAL, docs/balance/stage3-report.md): rents x1.5 and 1900
 * starting cash. Re-run the gate after Stage 4 telemetry.
 */
export const PARTY60_TUNED = { rentScale: 1.5, startingCash: 1900 } as const;

/** party60 with the tuned numbers by default; the tuning tool passes levers (stage3-design §8.2). */
export function party60Board(p: BoardEconomyParams = {}): BoardDef {
  const rentScale = p.rentScale ?? PARTY60_TUNED.rentScale;
  const st = (idx: number, group: string, price: number, buildCost: number): Space => ({ kind: "street", idx, group, price, buildCost: scaledCost(buildCost, p.buildCostScale), rent: rentRow(price, rentScale, p.buildRentScale) });
  const tr = (idx: number): Space => ({ kind: "transit", idx, price: 200, baseRent: p.transitBaseRent ?? 25 });
  const ut = (idx: number): Space => ({ kind: "utility", idx, price: 150, multipliers: [4, 10, 20] });

  /** Group n (1-12) has prices base, base + 10, base + 20. */
  const base = (n: number): number => (n === 12 ? 400 : 60 + 30 * (n - 1));
  const cost = (n: number): number => (n <= 3 ? 50 : n <= 6 ? 100 : n <= 9 ? 150 : 200);
  const g = (idx: number, n: number, k: 0 | 1 | 2): Space => st(idx, `p${n}`, base(n) + 10 * k, cost(n));

  const spaces: Space[] = [
    { kind: "start", idx: 0 },
    // side 1
    g(1, 1, 0), g(2, 1, 1), { kind: "card", idx: 3, deck: "deckA" }, g(4, 1, 2), tr(5),
    g(6, 2, 0), { kind: "tax", idx: 7, amount: 100 }, g(8, 2, 1), g(9, 2, 2), { kind: "card", idx: 10, deck: "deckB" },
    g(11, 3, 0), ut(12), g(13, 3, 1), g(14, 3, 2),
    { kind: "holdingCell", idx: 15 },
    // side 2
    g(16, 4, 0), g(17, 4, 1), tr(18), g(19, 4, 2), { kind: "free", idx: 20 },
    g(21, 5, 0), { kind: "card", idx: 22, deck: "deckA" }, g(23, 5, 1), g(24, 5, 2), ut(25),
    g(26, 6, 0), g(27, 6, 1), tr(28), g(29, 6, 2),
    { kind: "free", idx: 30 },
    // side 3
    g(31, 7, 0), { kind: "card", idx: 32, deck: "deckB" }, g(33, 7, 1), g(34, 7, 2), tr(35),
    g(36, 8, 0), g(37, 8, 1), { kind: "tax", idx: 38, amount: 200, pctOfNetWorth: 10 }, g(39, 8, 2), { kind: "card", idx: 40, deck: "deckA" },
    g(41, 9, 0), g(42, 9, 1), ut(43), g(44, 9, 2),
    { kind: "goToCell", idx: 45 },
    // side 4
    g(46, 10, 0), g(47, 10, 1), tr(48), g(49, 10, 2), { kind: "card", idx: 50, deck: "deckB" },
    g(51, 11, 0), g(52, 11, 1), { kind: "free", idx: 53 }, g(54, 11, 2), tr(55),
    g(56, 12, 0), { kind: "tax", idx: 57, amount: 150 }, g(58, 12, 1), g(59, 12, 2),
  ];

  const groups: BoardDef["groups"] = {};
  for (const s of spaces) if (s.kind === "street") groups[s.group] = [...(groups[s.group] ?? []), s.idx];

  return {
    id: "party60",
    // 2: Stage 3 tuning (rents, starting cash).
    version: 2,
    spaces,
    groups,
    decks: party60Decks,
    stock: p.stock ? { ...p.stock } : { small: 48, large: 18 },
    // Salary scaled to the 60-space lap.
    economy: { startingCash: p.startingCash ?? PARTY60_TUNED.startingCash, salary: p.salary ?? 300, transitMultipliers: [1, 2, 3, 4, 6, 8] },
  };
}

export const PARTY60: BoardDef = party60Board();
