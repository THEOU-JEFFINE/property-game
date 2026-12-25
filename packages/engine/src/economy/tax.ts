// Group B: taxes and the jackpot. See docs/stage2-design.md §5.12.
import { transfer } from "../flow";
import type { Tx } from "../tx";
import type { GameState, HouseRules, Money, PlayerId, Space } from "../types";
import { netWorth } from "./networth";

/** Tax for landing on a tax space: amount, or min(amount, floor(netWorth * pct / 100)) when pctOfNetWorth is set. */
export function taxFor(state: GameState, player: PlayerId, space: Extract<Space, { kind: "tax" }>): Money {
  if (space.pctOfNetWorth === undefined) return space.amount;
  return Math.min(space.amount, Math.floor((netWorth(state, player) * space.pctOfNetWorth) / 100));
}

/** Where a payment of this kind goes under rules.jackpot. */
export function sinkFor(rules: HouseRules, kind: "tax" | "fine" | "card"): "bank" | "jackpot" {
  if (rules.jackpot === "taxesAndFines") return kind === "tax" || kind === "fine" ? "jackpot" : "bank";
  if (rules.jackpot === "taxesFinesAndFixed") return "jackpot";
  return "bank";
}

/** Landing on a free space with the jackpot on: the whole jackpot to the player. */
export function collectJackpot(tx: Tx, player: PlayerId): void {
  transfer(tx, "jackpot", player, tx.state.bank.jackpot, "jackpot");
}
