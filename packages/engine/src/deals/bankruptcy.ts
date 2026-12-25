// Group C: bankruptcy and its asset transfers. See docs/stage2-design.md §5.15.
import { activePlayers, currentAuction, debtsOf, findPlayer, hostCandidate, inGame, ownedBy } from "../board";
import { transfer } from "../flow";
import type { Tx } from "../tx";
import type { GameState, PlayerId } from "../types";
import { removeFromAuction, startAuction } from "../economy/auction";
import { clearBuildingsOf } from "../economy/building";
import { endTurn } from "../turn/turn";
import { checkGameEnd } from "./endgame";
import { openMortgageTransfer } from "./mortgageTransfer";

/**
 * Over every open debt of the player: if all creditors still owed (amount > 0) are one active
 * player, that player; else (several creditors, or none) 'bank'.
 */
export function bankruptcyTarget(state: GameState, player: PlayerId): PlayerId | "bank" {
  const to = new Set<string>();
  for (const d of debtsOf(state, player)) for (const c of d.creditors) if (c.amount > 0) to.add(c.to);
  if (to.size !== 1) return "bank";
  const only = [...to][0]!;
  return findPlayer(state, only)?.status === "active" && only !== player ? only : "bank";
}

/**
 * Atomic, in this order: every debt of the player DebtSettled{bankrupt}; buildings
 * (clearBuildingsOf, refund only when to is a player); cash, properties, release passes to
 * `to` (to a player: OwnershipTransferred keeping mortgages, then openMortgageTransfer for
 * the mortgaged ones; to the bank: cash to bank, OwnershipTransferred to null, passes back
 * to their decks, then auctionAll -> startAuction for each lot in idx order);
 * removeFromAuction; credits owed to them -> bank (settleDebts); PlayerBankrupt; if they
 * were host, HostChanged{bankrupt} to boardSel hostCandidate (none: unchanged). If they
 * were the turn player: endTurn. Votes are recounted by finalize (recheckEndVote).
 */
export function bankrupt(tx: Tx, player: PlayerId, to: PlayerId | "bank"): void {
  const p = findPlayer(tx.state, player);
  if (!p || p.status === "bankrupt" || !inGame(tx.state)) return;
  const heir = to !== "bank" && to !== player && findPlayer(tx.state, to)?.status === "active" ? to : "bank";

  // 1-2. Their debts end, they leave the auction, their mortgage transfer is dropped.
  for (const d of debtsOf(tx.state, player)) tx.emit({ e: "DebtSettled", debtId: d.id, outcome: "bankrupt" });
  if (currentAuction(tx.state)) removeFromAuction(tx, player);
  if (tx.state.pending.some((it) => it.kind === "mortgageTransfer" && it.player === player)) tx.emit({ e: "MortgageTransferResolved", player });

  // 3. Assets.
  clearBuildingsOf(tx, player, heir !== "bank");
  transfer(tx, player, heir, tx.player(player).cash, "bankruptcy");
  const props = ownedBy(tx.state, player);
  const passes = [...tx.player(player).releasePasses];
  if (heir !== "bank") {
    const mortgaged = props.filter((i) => tx.state.properties[i]!.mortgaged);
    for (const idx of props) tx.emit({ e: "OwnershipTransferred", idx, from: player, to: heir });
    for (const cardId of passes) tx.emit({ e: "ReleasePassTransferred", cardId, from: player, to: heir });
    openMortgageTransfer(tx, heir, mortgaged);
  } else {
    for (const idx of props) tx.emit({ e: "OwnershipTransferred", idx, from: player, to: null });
    for (const cardId of passes) tx.emit({ e: "ReleasePassReturned", player, cardId, reason: "bankrupt" });
  }

  // 4-5. Credits owed to them become the bank's in finalize (settleDebts), once they are out.
  tx.emit({ e: "PlayerBankrupt", player, to: heir });
  // Step 2 may have closed the auction and started a queued lot while they were still active.
  if (currentAuction(tx.state)) removeFromAuction(tx, player);
  if (heir === "bank" && tx.state.rules.bankBankruptcy === "auctionAll") for (const idx of props) startAuction(tx, idx);

  // 6. The host role leaves a bankrupt host at once.
  const host = tx.state.players.find((x) => x.seat === tx.state.hostSeat);
  if (host?.id === player) {
    const next = hostCandidate(tx.state, player);
    if (next) tx.emit({ e: "HostChanged", from: host.seat, to: next.seat, reason: "bankrupt" });
  }

  // 7. Last one standing ends the game now; otherwise the turn moves on.
  if (activePlayers(tx.state).length <= 1) {
    checkGameEnd(tx);
    return;
  }
  if (tx.state.turn.player === player) endTurn(tx);
}
