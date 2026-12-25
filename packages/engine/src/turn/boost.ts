// Group A: boost die (rules.boostDie, on in the 10-12 player preset). See docs/stage2-design.md §5.3.
import { findPlayer, isPropertySpace } from "../board";
import type { Tx } from "../tx";
import type { BoardDef, Dice, GameState, PlayerId, Space, SpaceIdx } from "../types";
import { resolveLanding } from "./landing";
import { walkTo } from "./movement";
import { afterLanding } from "./turn";

/** Distinct step counts for a shuttle face: [d1, d2, d1 + d2], deduplicated, ascending. */
export function shuttleOptions(dice: Dice): number[] {
  return [...new Set([dice.d1, dice.d2, dice.d1 + dice.d2])].sort((a, b) => a - b);
}

/** Nearest space strictly ahead of `from` (not `from` itself) matching pred. */
function aheadOf(board: BoardDef, from: SpaceIdx, pred: (s: Space) => boolean): SpaceIdx | null {
  const len = board.spaces.length;
  for (let i = 1; i < len; i++) {
    const s = board.spaces[(from + i) % len]!;
    if (pred(s)) return s.idx;
  }
  return null;
}

/**
 * Bonus move target ahead of `from`: the nearest unowned property; if none, the nearest
 * property owned by another active player and not mortgaged; else null.
 */
export function bonusTarget(state: GameState, board: BoardDef, from: SpaceIdx, player: PlayerId): SpaceIdx | null {
  const unowned = aheadOf(board, from, (s) => isPropertySpace(s) && state.properties[s.idx]?.owner === null);
  if (unowned !== null) return unowned;
  return aheadOf(board, from, (s) => {
    if (!isPropertySpace(s)) return false;
    const p = state.properties[s.idx];
    if (!p || p.owner === null || p.owner === player || p.mortgaged) return false;
    return findPlayer(state, p.owner)?.status === "active";
  });
}

/** TurnUpdated{bonusPending: false}, walkTo(bonusTarget, collectStart true), resolveLanding. No target: just clear the flag and continue afterLanding. */
export function bonusMove(tx: Tx, player: PlayerId): void {
  const t = tx.state.turn;
  tx.emit({ e: "TurnUpdated", doubles: t.doubles, rollAgain: t.rollAgain, bonusPending: false });
  const target = bonusTarget(tx.state, tx.board, tx.player(player).position, player);
  if (target === null) {
    afterLanding(tx);
    return;
  }
  walkTo(tx, player, target, true);
  resolveLanding(tx, player);
}
