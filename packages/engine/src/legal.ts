// legalActions: concrete commands a player could send now. Core: implemented dispatch.
// Every command returned must be accepted by decide if sent as is (property-tested).
import { ALLOWED_WHILE_BANKRUPT, ALLOWED_WHILE_PAUSED } from "./constants";
import { findPlayer } from "./board";
import type { LegalFn } from "./flow";
import type { Command, GameState, PlayerId } from "./types";

import { legalTurn } from "./turn/turn";
import { legalBuy } from "./economy/property";
import { legalAuction } from "./economy/auction";
import { legalBuilding } from "./economy/building";
import { legalMortgage } from "./economy/mortgage";
import { legalDebt } from "./deals/debt";
import { legalTrade } from "./deals/trade";
import { legalMortgageTransfer } from "./deals/mortgageTransfer";
import { legalEndVote } from "./deals/endgame";
import { legalLobby } from "./table/lobby";
import { legalHost } from "./table/host";

/** Fixed order, so the output is deterministic. */
const LOBBY: readonly LegalFn[] = [legalLobby, legalHost];
const GAME: readonly LegalFn[] = [
  legalTurn,
  legalBuy,
  legalAuction,
  legalMortgageTransfer,
  legalDebt,
  legalBuilding,
  legalMortgage,
  legalTrade,
  legalEndVote,
  legalHost,
];

/**
 * Commands the player could send at room time `now`, each accepted if sent as is at that
 * now. The result is only valid for that now (pacing, auction end and trade expiry move).
 */
export function legalActions(state: GameState, playerId: PlayerId, now: number): Command[] {
  const p = findPlayer(state, playerId);
  if (!p || p.status === "left" || state.phase.t === "gameOver") return [];
  if (state.phase.t === "lobby") return LOBBY.flatMap((f) => f(state, p, now));
  // Both sets are subsets of host commands; ALLOWED_WHILE_BANKRUPT is inside ALLOWED_WHILE_PAUSED.
  if (p.status === "bankrupt") return legalHost(state, p, now).filter((c) => ALLOWED_WHILE_BANKRUPT.has(c.type));
  if (state.pause) return legalHost(state, p, now).filter((c) => ALLOWED_WHILE_PAUSED.has(c.type));
  return GAME.flatMap((f) => f(state, p, now));
}
