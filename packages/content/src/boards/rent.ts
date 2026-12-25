// Provisional economics (Stage 3 tunes them). Rents come from a formula, not a table.
import type { Money } from "@game/engine";

/** Rent row for a street of this price: base, 1-4 small buildings, large building. */
export function rentRow(price: Money): [Money, Money, Money, Money, Money, Money] {
  const b = Math.max(2, Math.round(price * 0.07));
  return [b, 5 * b, 14 * b, 38 * b, 50 * b, 62 * b];
}
