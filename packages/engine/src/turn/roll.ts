// Group A: dice. See docs/stage2-design.md §5.1-5.3.
import { BOOST_FACES } from "../constants";
import type { PlayerHandler } from "../flow";
import { setPhase } from "../flow";
import { reject, type Tx } from "../tx";
import type { BoostFace, Dice, PlayerId } from "../types";
import { shuttleOptions } from "./boost";
import { cellRoll, sendToCell } from "./cell";
import { resolveLanding } from "./landing";
import { walk } from "./movement";
import { turnGuard } from "./turn";

/**
 * Draw dice from ctx.rng in this exact order: d1 = int(6)+1, d2 = int(6)+1, then (if
 * withBoost) face = BOOST_FACES[int(6)], then throwSeed = int(2^31). Emits DiceRolled.
 */
export function rollDice(tx: Tx, player: PlayerId, purpose: "move" | "cell" | "rent", withBoost: boolean): Dice {
  const rng = tx.ctx.rng;
  const d1 = rng.int(6) + 1;
  const d2 = rng.int(6) + 1;
  const boost: BoostFace | undefined = withBoost ? BOOST_FACES[rng.int(6)] : undefined;
  const throwSeed = rng.int(2 ** 31);
  const dice: Dice = boost === undefined ? { d1, d2 } : { d1, d2, boost };
  tx.emit({ e: "DiceRolled", player, dice, isDouble: d1 === d2, throwSeed, purpose });
  return dice;
}

/** Steps a move roll walks: d1 + d2, plus the boost face when it is a number. */
export const moveSteps = (dice: Dice): number => dice.d1 + dice.d2 + (typeof dice.boost === "number" ? dice.boost : 0);

/**
 * The move roll without checks (awaitRoll; also the roll auto-action). Doubles count, a
 * third double goes to the cell when the rule is on, the shuttle face asks for a choice.
 */
export function moveRoll(tx: Tx, player: PlayerId): void {
  const dice = rollDice(tx, player, "move", tx.state.rules.boostDie);
  const isDouble = dice.d1 === dice.d2;
  const doubles = tx.state.turn.doubles + (isDouble ? 1 : 0);
  tx.emit({ e: "TurnUpdated", doubles, rollAgain: isDouble, bonusPending: dice.boost === "bonus" });
  if (isDouble && doubles >= 3 && tx.state.rules.tripleDoublesToCell) {
    sendToCell(tx, player, "tripleDoubles");
    return;
  }
  if (dice.boost === "shuttle") {
    setPhase(tx, { t: "shuttleChoice", player, options: shuttleOptions(dice) });
    return;
  }
  walk(tx, player, moveSteps(dice));
  resolveLanding(tx, player);
}

/** Walk the chosen shuttle steps and resolve the landing (no checks). */
export function shuttleNow(tx: Tx, player: PlayerId, steps: number): void {
  walk(tx, player, steps);
  resolveLanding(tx, player);
}

/** awaitRoll: move roll (boost die when rules.boostDie). cellDecision: a cell attempt (cell.ts cellRoll). */
export const decideRoll: PlayerHandler<"Roll"> = (tx, actor, cmd) => {
  const phase = turnGuard(tx, actor, cmd.stepId, ["awaitRoll", "cellDecision"]);
  if (phase.t !== "awaitRoll" && phase.t !== "cellDecision") return;
  if (tx.now < phase.opensAt) reject("NOT_YET", "wait for the last move to finish");
  if (phase.t === "awaitRoll") moveRoll(tx, actor.id);
  else cellRoll(tx, actor.id);
};

/** shuttleChoice: steps must be one of phase.options. Walk that many, then resolveLanding. */
export const decideChooseShuttle: PlayerHandler<"ChooseShuttle"> = (tx, actor, cmd) => {
  const phase = turnGuard(tx, actor, cmd.stepId, ["shuttleChoice"]);
  if (phase.t !== "shuttleChoice") return;
  if (!phase.options.includes(cmd.steps)) reject("INVALID", `steps must be one of ${phase.options.join(", ")}`);
  shuttleNow(tx, actor.id, cmd.steps);
};
