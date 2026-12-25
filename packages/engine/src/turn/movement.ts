// Group A: token movement and salary. See docs/stage2-design.md §5.2.
import { distanceForward, pathBackward, pathForward, startIdx } from "../board";
import type { Tx } from "../tx";
import type { PlayerId, SpaceIdx } from "../types";

/** One TokenMoved along path (non-empty); salary once if the path crosses start and pay is set. */
function moveAlong(tx: Tx, player: PlayerId, path: SpaceIdx[], pay: boolean): void {
  const from = tx.player(player).position;
  const to = path[path.length - 1]!;
  tx.emit({ e: "TokenMoved", player, from, to, path, mode: "walk" });
  if (!pay) return;
  const start = startIdx(tx.board);
  if (!path.includes(start)) return;
  const r = tx.state.rules;
  const amount = to === start && r.doubleSalaryOnExactLanding ? 2 * r.salary : r.salary;
  if (amount > 0) tx.emit({ e: "SalaryPaid", player, amount });
}

/**
 * Walk n spaces (n > 0 forward, n < 0 back). TokenMoved{mode: 'walk', path}. Forward
 * walks pay salary when they pass or land on start (SalaryPaid; 2x on an exact landing
 * when doubleSalaryOnExactLanding). Backward walks never pay. Does not resolve the landing.
 */
export function walk(tx: Tx, player: PlayerId, n: number): void {
  if (n === 0) return;
  const from = tx.player(player).position;
  const path = n > 0 ? pathForward(tx.board, from, n) : pathBackward(tx.board, from, -n);
  moveAlong(tx, player, path, n > 0);
}

/** Walk forward to idx (0 < distance <= board length). Salary only when collectStart. */
export function walkTo(tx: Tx, player: PlayerId, idx: SpaceIdx, collectStart: boolean): void {
  const from = tx.player(player).position;
  const n = distanceForward(tx.board, from, idx);
  if (n === 0) return;
  moveAlong(tx, player, pathForward(tx.board, from, n), collectStart);
}

/** Jump without passing anything (no salary). TokenMoved{mode: 'jump', path: [idx]}. */
export function jumpTo(tx: Tx, player: PlayerId, idx: SpaceIdx): void {
  const from = tx.player(player).position;
  tx.emit({ e: "TokenMoved", player, from, to: idx, path: [idx], mode: "jump" });
}
