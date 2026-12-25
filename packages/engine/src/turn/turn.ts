// Group A: turn order, phase flow after landing, turn auto-actions. See docs/stage2-design.md §4.1, §5.1.
import { inGame, nextTurnOf } from "../board";
import type { LegalFn, PlayerHandler } from "../flow";
import { setPhase } from "../flow";
import { opensAtFor } from "../pacing";
import { reject, type Tx } from "../tx";
import type { Command, Phase, PhaseT, Player, PlayerId } from "../types";
import { checkEndAtTurnBoundary } from "../deals/endgame";
import { declineNow } from "../economy/property";
import { addAfkStrike } from "../table/afk";
import { bonusMove } from "./boost";
import { cellRoll } from "./cell";
import { moveRoll, shuttleNow } from "./roll";
// Group files never import ../decide, ../legal or ../index (module cycle; lint enforces it).

/**
 * The §4.5 "turn" checks, in order: in game (ILLEGAL_PHASE), actor is the turn player
 * (NOT_YOUR_TURN), stepId matches (STALE), phase is one of `phases` and the stack is empty
 * (ILLEGAL_PHASE). Returns the current phase.
 */
export function turnGuard(tx: Tx, actor: Player, stepId: number, phases: readonly PhaseT[]): Phase {
  const s = tx.state;
  if (!inGame(s)) reject("ILLEGAL_PHASE", "the game is not running");
  if (s.turn.player !== actor.id) reject("NOT_YOUR_TURN", "not your turn");
  if (stepId !== s.stepId) reject("STALE", "the turn has moved on");
  if (!phases.includes(s.phase.t) || s.pending.length > 0) reject("ILLEGAL_PHASE", `not allowed in ${s.pending.length > 0 ? "an interrupt" : s.phase.t}`);
  return s.phase;
}

/**
 * Start `player`'s turn in `round` (1 for the first turn, else nextTurnOf(state).round):
 * TurnStarted{round, opensAt = opensAtFor(ctx, tx.events), budgetAt = opensAt +
 * turnBudgetMs} (resets doubles, rollAgain, bonusPending), then setPhase(cellDecision | awaitRoll).
 */
export function startTurn(tx: Tx, player: PlayerId, round: number): void {
  const opensAt = opensAtFor(tx.ctx, tx.events);
  const budgetAt = opensAt + tx.state.rules.timers.turnBudgetMs;
  tx.emit({ e: "TurnStarted", player, round, opensAt, budgetAt });
  const detained = tx.player(player).cell.detained;
  setPhase(tx, detained ? { t: "cellDecision", player, opensAt } : { t: "awaitRoll", player, opensAt });
}

/**
 * End the current turn and start the next one. next = boardSel nextTurnOf(state) (null:
 * nobody active, do nothing). First calls deals/endgame checkEndAtTurnBoundary(tx, next)
 * (it may end the game: then stop), then startTurn(next.player, next.round). Used by EndTurn, the
 * postRoll auto-action and the bankruptcy of the active player (any phase, stack may be non-empty).
 */
export function endTurn(tx: Tx): void {
  const next = nextTurnOf(tx.state);
  if (!next) return;
  if (checkEndAtTurnBoundary(tx, next)) return;
  startTurn(tx, next.player, next.round);
}

/**
 * Called by finalize when the stack is empty and phase is resolvingLanding, and directly
 * by A after a landing that opened nothing. Order: bonusPending -> bonus move (boost.ts);
 * detained -> postRoll; rollAgain -> awaitRoll{opensAt: opensAtFor}; else postRoll.
 */
export function afterLanding(tx: Tx): void {
  const s = tx.state;
  if (s.phase.t !== "resolvingLanding") return;
  const player = s.phase.player;
  if (s.turn.bonusPending) {
    bonusMove(tx, player);
    return;
  }
  if (tx.player(player).cell.detained || !s.turn.rollAgain) {
    setPhase(tx, { t: "postRoll", player });
    return;
  }
  setPhase(tx, { t: "awaitRoll", player, opensAt: opensAtFor(tx.ctx, tx.events) });
}

/**
 * The turn deadline is due (stack empty). Per phase: awaitRoll -> Roll, cellDecision -> Roll
 * (a cell attempt), shuttleChoice -> the largest option, buyDecision -> economy/property
 * declineNow, postRoll -> endTurn. table/afk addAfkStrike(tx, player, <command type>) first.
 * Never calls a PlayerHandler and never rejects: it uses the same no-check helpers the
 * handlers call after their checks (a reject in a Timeout is a bug, decide.ts throws).
 */
export function autoTurnAction(tx: Tx): void {
  const phase = tx.state.phase;
  switch (phase.t) {
    case "awaitRoll":
      addAfkStrike(tx, phase.player, "Roll");
      moveRoll(tx, phase.player);
      return;
    case "cellDecision":
      addAfkStrike(tx, phase.player, "Roll");
      cellRoll(tx, phase.player);
      return;
    case "shuttleChoice":
      addAfkStrike(tx, phase.player, "ChooseShuttle");
      shuttleNow(tx, phase.player, Math.max(...phase.options));
      return;
    case "buyDecision":
      addAfkStrike(tx, phase.player, "Decline");
      declineNow(tx);
      return;
    case "postRoll":
      addAfkStrike(tx, phase.player, "EndTurn");
      endTurn(tx);
      return;
    case "lobby":
    case "resolvingLanding":
    case "gameOver":
      // No turn deadline is listed in these phases.
      throw new Error(`turn deadline in phase ${phase.t}`);
  }
}

export const decideEndTurn: PlayerHandler<"EndTurn"> = (tx, actor, cmd) => {
  turnGuard(tx, actor, cmd.stepId, ["postRoll"]);
  endTurn(tx);
};

/** Roll / ChooseShuttle / PayCellFine / UseReleasePass / EndTurn for the turn player. Buy/Decline are group B. */
export const legalTurn: LegalFn = (state, player, now) => {
  if (!inGame(state) || state.pending.length > 0 || state.turn.player !== player.id) return [];
  const stepId = state.stepId;
  const phase = state.phase;
  const out: Command[] = [];
  switch (phase.t) {
    case "awaitRoll":
      if (now >= phase.opensAt) out.push({ type: "Roll", stepId });
      break;
    case "cellDecision":
      if (now >= phase.opensAt) out.push({ type: "Roll", stepId });
      if (player.cash >= state.rules.cellFine) out.push({ type: "PayCellFine", stepId });
      if (player.releasePasses.length > 0) out.push({ type: "UseReleasePass", stepId });
      break;
    case "shuttleChoice":
      for (const steps of phase.options) out.push({ type: "ChooseShuttle", stepId, steps });
      break;
    case "postRoll":
      out.push({ type: "EndTurn", stepId });
      break;
    default:
      break;
  }
  return out;
};
