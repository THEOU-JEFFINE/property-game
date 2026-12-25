// Group A: the holding cell. See docs/stage2-design.md §5.5.
import type { PlayerHandler } from "../flow";
import { setPhase, transfer } from "../flow";
import { reject, type Tx } from "../tx";
import type { PlayerId } from "../types";
import { charge, settleDebts } from "../deals/debt";
import { sinkFor } from "../economy/tax";
import { resolveLanding } from "./landing";
import { walk } from "./movement";
import { rollDice } from "./roll";
import { turnGuard } from "./turn";

/** SentToCell, TurnUpdated{rollAgain: false, bonusPending: false}; if it is the turn player, setPhase(postRoll). */
export function sendToCell(tx: Tx, player: PlayerId, reason: "space" | "card" | "tripleDoubles"): void {
  tx.emit({ e: "SentToCell", player, reason });
  if (tx.state.turn.player !== player) return;
  tx.emit({ e: "TurnUpdated", doubles: tx.state.turn.doubles, rollAgain: false, bonusPending: false });
  setPhase(tx, { t: "postRoll", player });
}

/** Roll in cellDecision: doubles -> LeftCell{doubles} and move the total (no roll again); else CellAttempt; at maxCellTurns -> forced exit (charge the fine, LeftCell{forced}, move). */
export function cellRoll(tx: Tx, player: PlayerId): void {
  const dice = rollDice(tx, player, "cell", false);
  const steps = dice.d1 + dice.d2;
  if (dice.d1 === dice.d2) {
    tx.emit({ e: "LeftCell", player, via: "doubles" });
    walk(tx, player, steps);
    resolveLanding(tx, player);
    return;
  }
  const p = tx.player(player);
  const attempts = (p.cell.detained ? p.cell.attempts : 0) + 1;
  tx.emit({ e: "CellAttempt", player, attempts });
  const rules = tx.state.rules;
  if (attempts < rules.maxCellTurns) {
    setPhase(tx, { t: "postRoll", player });
    return;
  }
  // Forced exit: the fine takes the cash before the move (it may open a debt).
  charge(tx, player, [{ to: sinkFor(rules, "fine"), amount: rules.cellFine }], "fine");
  settleDebts(tx);
  tx.emit({ e: "LeftCell", player, via: "forced" });
  walk(tx, player, steps);
  resolveLanding(tx, player);
}

export const decidePayCellFine: PlayerHandler<"PayCellFine"> = (tx, actor, cmd) => {
  turnGuard(tx, actor, cmd.stepId, ["cellDecision"]);
  const rules = tx.state.rules;
  if (actor.cash < rules.cellFine) reject("INSUFFICIENT_FUNDS", `the fine is ${rules.cellFine}`);
  transfer(tx, actor.id, sinkFor(rules, "fine"), rules.cellFine, "fine");
  tx.emit({ e: "LeftCell", player: actor.id, via: "fine" });
  setPhase(tx, { t: "awaitRoll", player: actor.id, opensAt: tx.now });
};

export const decideUseReleasePass: PlayerHandler<"UseReleasePass"> = (tx, actor, cmd) => {
  turnGuard(tx, actor, cmd.stepId, ["cellDecision"]);
  const cardId = actor.releasePasses[0];
  if (cardId === undefined) reject("INVALID", "you hold no release pass");
  tx.emit({ e: "ReleasePassReturned", player: actor.id, cardId, reason: "used" });
  tx.emit({ e: "LeftCell", player: actor.id, via: "pass" });
  setPhase(tx, { t: "awaitRoll", player: actor.id, opensAt: tx.now });
};
