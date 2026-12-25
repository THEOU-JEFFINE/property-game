// Small decide-side helpers every group uses. Core: implemented, not owned by a group.
import { topInterrupt } from "./board";
import { RESUME_MIN_MS } from "./constants";
import { topKey, type Tx } from "./tx";
import type { Account, Command, CommandType, GameState, Money, Phase, Player } from "./types";

/** A player command handler. The dispatcher has already checked: actor seated, not left, not paused (unless allowed), not gameOver. */
export type PlayerHandler<K extends CommandType> = (tx: Tx, actor: Player, cmd: Extract<Command, { type: K }>) => void;
/**
 * Concrete commands this player could send at room time `now`, each one accepted if sent as
 * is at that `now` (pacing, auction close and expiry checks use it). Valid only for that now.
 */
export type LegalFn = (state: GameState, player: Player, now: number) => Command[];

/**
 * The time new deadlines count from. Normally now; while paused, pause.since, so that the
 * full shift GameResumed applies is right for a deadline set during the pause (unfreezing a
 * debt, a refresh). Group code that writes a deadline must use this, not tx.now.
 */
export const deadlineBase = (tx: Tx): number => tx.state.pause?.since ?? tx.now;

/** One MoneyTransferred, skipped when amount is 0. No balance check: callers check or use charge(). */
export function transfer(tx: Tx, from: Account, to: Account, amount: Money, reason: string): void {
  if (!Number.isInteger(amount) || amount < 0) throw new Error(`bad amount ${amount}`);
  if (amount === 0 || from === to) return;
  tx.emit({ e: "MoneyTransferred", from, to, amount, reason });
}

/** Full deadline of a turn phase entered now with an empty stack (null: no deadline). */
export function phaseDeadline(state: GameState, phase: Phase, now: number): number | null {
  const t = state.rules.timers;
  switch (phase.t) {
    case "awaitRoll":
    case "cellDecision":
      return Math.max(phase.opensAt, now) + t.rollMs;
    case "shuttleChoice":
    case "buyDecision":
      return now + t.decideMs;
    case "postRoll":
      return Math.max(state.turn.budgetAt, now + RESUME_MIN_MS);
    case "resolvingLanding":
    case "lobby":
    case "gameOver":
      return null;
  }
}

/** PhaseChanged with the next stepId. Deadline is null while the stack is not empty. */
export function setPhase(tx: Tx, phase: Phase): void {
  const s = tx.state;
  const deadlineAt = s.pending.length > 0 ? null : phaseDeadline(s, phase, deadlineBase(tx));
  tx.emit({ e: "PhaseChanged", phase, stepId: s.stepId + 1, deadlineAt });
}

export const TURN_PHASES: ReadonlySet<Phase["t"]> = new Set<Phase["t"]>(["awaitRoll", "cellDecision", "shuttleChoice", "buyDecision", "postRoll"]);

/**
 * Give an exposed deadline time to act. Always: an empty stack in a turn phase with a null
 * turn deadline gets its full phase time (a debt opened and paid inside one Tx leaves the
 * top key unchanged but the deadline null). When the top of the stack changed during this
 * Tx, any other uncovered deadline gets at least RESUME_MIN_MS. Idempotent. Called by finalize.
 */
export function refreshUncovered(tx: Tx): void {
  const s = tx.state;
  if (s.phase.t === "gameOver" || s.phase.t === "lobby") return;
  const base = deadlineBase(tx);
  const min = base + RESUME_MIN_MS;
  const top = topInterrupt(s);
  if (!top && TURN_PHASES.has(s.phase.t) && s.turn.deadlineAt === null) {
    tx.emit({ e: "DeadlineChanged", ref: "turn", deadlineAt: phaseDeadline(s, s.phase, base) });
    return;
  }
  if (topKey(s) === tx.startTopKey) return;
  if (!top) {
    if (!TURN_PHASES.has(s.phase.t)) return;
    const d = s.turn.deadlineAt;
    if (d !== null && d < min) tx.emit({ e: "DeadlineChanged", ref: "turn", deadlineAt: min });
    return;
  }
  if (top.kind === "debt" && top.debt.deadlineAt !== null && top.debt.deadlineAt < min) {
    tx.emit({ e: "DeadlineChanged", ref: top.debt.id, deadlineAt: min });
  } else if (top.kind === "mortgageTransfer" && top.deadlineAt < min) {
    tx.emit({ e: "DeadlineChanged", ref: `mt:${top.player}`, deadlineAt: min });
  }
}

/** Integer percent (pct is an integer), rounded up: ceilPct(55, 10) = 6. */
export const ceilPct = (amount: Money, pct: number): Money => Math.floor((amount * pct + 99) / 100);
