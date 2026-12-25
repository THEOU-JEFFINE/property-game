// Group B: buying and declining. See docs/stage2-design.md §5.8.
import { propertySpace } from "../board";
import { setPhase, transfer, type LegalFn, type PlayerHandler } from "../flow";
import { reject, type Tx } from "../tx";
import type { Command, GameState, Player } from "../types";
import { startAuction } from "./auction";

/** Turn command checks (§4.5): turn player, stepId, buyDecision with an empty stack. */
function checkBuyTurn(state: GameState, actor: Player, stepId: number): Extract<GameState["phase"], { t: "buyDecision" }> {
  if (state.turn.player !== actor.id) reject("NOT_YOUR_TURN", "not your turn");
  if (stepId !== state.stepId) reject("STALE", "the turn has moved on");
  const ph = state.phase;
  if (ph.t !== "buyDecision" || state.pending.length > 0) reject("ILLEGAL_PHASE", "no buy decision now");
  return ph;
}

/** buyDecision: pay price to the bank (INSUFFICIENT_FUNDS if short), PropertyBought, setPhase(resolvingLanding). */
export const decideBuy: PlayerHandler<"Buy"> = (tx, actor, cmd) => {
  const ph = checkBuyTurn(tx.state, actor, cmd.stepId);
  const space = propertySpace(tx.board, ph.idx);
  if (!space || tx.state.properties[ph.idx]?.owner !== null) reject("INVALID", "this space cannot be bought");
  if (actor.cash < space.price) reject("INSUFFICIENT_FUNDS", "not enough cash; mortgage something first");
  transfer(tx, actor.id, "bank", space.price, "buy");
  tx.emit({ e: "PropertyBought", player: actor.id, idx: ph.idx, price: space.price });
  setPhase(tx, { t: "resolvingLanding", player: ph.player, idx: ph.idx });
};

/** buyDecision: setPhase(resolvingLanding) then startAuction when auctionOnDecline (else the property stays unowned). */
export const decideDecline: PlayerHandler<"Decline"> = (tx, actor, cmd) => {
  checkBuyTurn(tx.state, actor, cmd.stepId);
  declineNow(tx);
};

/** The Decline effect without checks (phase is buyDecision). decideDecline and A's buy auto-action both call it. Never rejects. */
export function declineNow(tx: Tx): void {
  const ph = tx.state.phase;
  if (ph.t !== "buyDecision") return;
  setPhase(tx, { t: "resolvingLanding", player: ph.player, idx: ph.idx });
  if (tx.state.rules.auctionOnDecline) startAuction(tx, ph.idx);
}

/** Buy (if cash >= price) and Decline in buyDecision. */
export const legalBuy: LegalFn = (state, player) => {
  const ph = state.phase;
  if (ph.t !== "buyDecision" || state.pending.length > 0 || state.turn.player !== player.id || !state.board) return [];
  const out: Command[] = [];
  const space = propertySpace(state.board, ph.idx);
  if (space && state.properties[ph.idx]?.owner === null && player.cash >= space.price) out.push({ type: "Buy", stepId: state.stepId });
  out.push({ type: "Decline", stepId: state.stepId });
  return out;
};
