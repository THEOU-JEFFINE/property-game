// Provisional economics (Stage 3 tunes them). Rents come from a formula, not a table.
import type { Money } from "@game/engine";

type RentRow = [Money, Money, Money, Money, Money, Money];

/**
 * Rent row for a street of this price: base, 1-4 small buildings, large building.
 * scale multiplies the whole row, topScale only levels 3-5. Each value is rounded, at least 2.
 */
export function rentRow(price: Money, scale = 1, topScale = 1): RentRow {
  const b = Math.max(2, Math.round(price * 0.07));
  const row: RentRow = [b, 5 * b, 14 * b, 38 * b, 50 * b, 62 * b];
  if (scale === 1 && topScale === 1) return row;
  return row.map((v, k) => Math.max(2, Math.round(v * scale * (k >= 3 ? topScale : 1)))) as RentRow;
}

/** Board economy levers for tuning (stage3-design §8.2). Every field defaults to the board's own number. */
export interface BoardEconomyParams {
  rentScale?: number | undefined;
  /** Multiplies rent levels 3-5 only. */
  buildRentScale?: number | undefined;
  buildCostScale?: number | undefined;
  transitBaseRent?: Money | undefined;
  startingCash?: Money | undefined;
  salary?: Money | undefined;
  stock?: { small: number; large: number } | undefined;
}

/** Build cost after buildCostScale, rounded to 10 (at least 10). */
export const scaledCost = (cost: Money, scale = 1): Money => (scale === 1 ? cost : Math.max(10, Math.round((cost * scale) / 10) * 10));
