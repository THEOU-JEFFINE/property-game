// Group B: valuation selectors. See docs/stage2-design.md §5.13.
import { level, ownedBy, propertySpace } from "../board";
import type { GameState, Money, PlayerId } from "../types";
import { mortgageValue } from "./mortgage";

/** cash + price of unmortgaged + floor(price/2) of mortgaged + buildCost x (small + 5 x large). */
export function netWorth(state: GameState, player: PlayerId): Money {
  const p = state.players.find((x) => x.id === player);
  if (!p) return 0;
  let n = p.cash;
  const board = state.board;
  if (!board) return n;
  for (const idx of ownedBy(state, player)) {
    const space = propertySpace(board, idx);
    const ps = state.properties[idx]!;
    if (!space) continue;
    n += ps.mortgaged ? mortgageValue(space) : space.price;
    if (space.kind === "street") n += space.buildCost * level(ps);
  }
  return n;
}

/** Cash this player could raise right now: cash + half building costs + mortgageValue of each unmortgaged property. */
export function liquidationValue(state: GameState, player: PlayerId): Money {
  const p = state.players.find((x) => x.id === player);
  if (!p) return 0;
  let n = p.cash;
  const board = state.board;
  if (!board) return n;
  for (const idx of ownedBy(state, player)) {
    const space = propertySpace(board, idx);
    const ps = state.properties[idx]!;
    if (!space) continue;
    if (space.kind === "street") n += Math.floor(space.buildCost / 2) * level(ps);
    if (!ps.mortgaged) n += mortgageValue(space);
  }
  return n;
}

/** netWorth of every player (all statuses), keyed by id. */
export function netWorths(state: GameState): Record<PlayerId, Money> {
  const out: Record<PlayerId, Money> = {};
  for (const p of state.players) out[p.id] = netWorth(state, p.id);
  return out;
}
