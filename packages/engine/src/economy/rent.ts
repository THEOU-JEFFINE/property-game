// Group B: rent. See docs/stage2-design.md §5.7.
import { findPlayer, level, ownedBy, ownsGroup, propertySpace } from "../board";
import type { GameState, Money, PlayerId, SpaceIdx } from "../types";

export interface RentOpts {
  /** Utility: dice total to multiply (default: lastDice d1 + d2). */
  diceTotal?: number | undefined;
  /** Card moveToNearest multiplier (transit: x rent; utility with reroll: replaces the count multiplier). */
  multiplier?: number | undefined;
  /** Card utility reroll: rent = diceTotal x multiplier, ignoring the owned-count multipliers. */
  flatUtility?: boolean | undefined;
}

/** How many spaces of this kind the owner holds (mortgaged ones count). */
function countOwned(state: GameState, owner: PlayerId, kind: "transit" | "utility"): number {
  const board = state.board!;
  return ownedBy(state, owner).filter((i) => board.spaces[i]?.kind === kind).length;
}

/**
 * Rent `lander` owes for landing on idx. 0 when unowned, owned by the lander, mortgaged, or
 * the owner is detained and !rentWhileDetained. Pure selector, used by landing and the UI.
 */
export function rentFor(state: GameState, idx: SpaceIdx, lander: PlayerId, opts: RentOpts = {}): Money {
  const board = state.board;
  if (!board) return 0;
  const space = propertySpace(board, idx);
  const p = state.properties[idx];
  if (!space || !p || p.owner === null || p.owner === lander || p.mortgaged) return 0;
  const owner = findPlayer(state, p.owner);
  if (!owner || owner.status !== "active") return 0;
  if (owner.cell.detained && !state.rules.rentWhileDetained) return 0;
  const mult = opts.multiplier ?? 1;

  switch (space.kind) {
    case "street": {
      const k = level(p);
      if (k > 0) return space.rent[k]!;
      const set = ownsGroup(state, board, space.group, owner.id) ? state.rules.unimprovedSetMultiplier : 1;
      return Math.floor(space.rent[0] * set);
    }
    case "transit": {
      const n = countOwned(state, owner.id, "transit");
      const curve = board.economy.transitMultipliers[n - 1] ?? 1;
      return Math.floor(space.baseRent * curve * mult);
    }
    case "utility": {
      const diceTotal = opts.diceTotal ?? (state.lastDice ? state.lastDice.d1 + state.lastDice.d2 : 0);
      if (opts.flatUtility) return Math.floor(diceTotal * mult);
      const n = countOwned(state, owner.id, "utility");
      const curve = space.multipliers[n - 1] ?? space.multipliers[space.multipliers.length - 1] ?? 1;
      return Math.floor(diceTotal * curve * mult);
    }
  }
}
