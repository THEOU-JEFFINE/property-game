// Group D: connections, reconnect timer, removal. See docs/stage2-design.md §7.
import { currentAuction, debtsOf, findPlayer, hostCandidate, inGame, playerAtSeat } from "../board";
import { bankrupt, bankruptcyTarget } from "../deals/bankruptcy";
import { freezeDebtsOf, liquidateUpTo, owed, settleDebts, unfreezeDebtsOf } from "../deals/debt";
import { passNow } from "../economy/auction";
import type { Tx } from "../tx";
import type { GameState, Money, PlayerId, SystemCommand } from "../types";
import { addAfkStrike } from "./afk";

/** Total still owed over every open debt of the player. */
const totalOwed = (state: GameState, player: PlayerId): Money => debtsOf(state, player).reduce((n, d) => n + owed(d.creditors), 0);

/** Would passNow pass this player (eligible, not passed, not the high bidder)? */
function canAutoPass(state: GameState, player: PlayerId): boolean {
  const a = currentAuction(state);
  return !!a && a.eligible.includes(player) && !a.passed.includes(player) && a.high?.by !== player;
}

/**
 * No change -> no events. Disconnect: ConnectionChanged{at: now, removeAt: now + reconnectMs
 * for an active player in game, else null} (real now even while paused; evolve's resume
 * shift handles it); freezeDebtsOf; if eligible in the auction, economy/auction passNow plus
 * an AFK strike ('PassAuction'). Connect: ConnectionChanged{removeAt: null}, AfkReset if
 * strikes, unfreezeDebtsOf. Trades are voided and the presence pause synced by finalize.
 */
export function playerConnection(tx: Tx, cmd: Extract<SystemCommand, { type: "PlayerConnection" }>): void {
  const s = tx.state;
  const p = findPlayer(s, cmd.player);
  if (!p || p.conn.connected === cmd.connected) return;
  const game = inGame(s);
  if (!cmd.connected) {
    const removeAt = game && p.status === "active" ? tx.now + s.rules.afk.reconnectMs : null;
    tx.emit({ e: "ConnectionChanged", player: p.id, connected: false, at: tx.now, removeAt });
    if (!game) return;
    if (debtsOf(tx.state, p.id).length > 0) freezeDebtsOf(tx, p.id);
    if (canAutoPass(tx.state, p.id)) {
      addAfkStrike(tx, p.id, "PassAuction");
      passNow(tx, p.id);
    }
    return;
  }
  tx.emit({ e: "ConnectionChanged", player: p.id, connected: true, at: tx.now, removeAt: null });
  if (p.conn.afkStrikes > 0) tx.emit({ e: "AfkReset", player: p.id });
  // A host removed or bankrupted while nobody could take over still holds the role but can
  // do almost nothing, and may stay connected to watch, so migration never lists: hand it over now.
  const host = playerAtSeat(tx.state, tx.state.hostSeat);
  if (game && p.status === "active" && host && host.status !== "active") {
    const next = hostCandidate(tx.state, host.id);
    if (next) tx.emit({ e: "HostChanged", from: host.seat, to: next.seat, reason: host.status === "left" ? "removed" : "bankrupt" });
  }
  if (game && debtsOf(tx.state, p.id).length > 0) unfreezeDebtsOf(tx, p.id);
}

/**
 * Debts first: liquidateUpTo(player, total owed), settleDebts. Then PlayerRemoved{reason};
 * if host, HostChanged{removed} to boardSel hostCandidate (if any); then bankrupt(player,
 * still in debt ? bankruptcyTarget(state, player) : 'bank'). Never rejects.
 */
export function removePlayer(tx: Tx, player: PlayerId, reason: "reconnectTimeout" | "kicked"): void {
  const p = findPlayer(tx.state, player);
  if (!p || p.status !== "active") return;
  const due = totalOwed(tx.state, player);
  if (due > 0) {
    liquidateUpTo(tx, player, due);
    settleDebts(tx);
  }
  tx.emit({ e: "PlayerRemoved", player, reason });
  const s = tx.state;
  if (p.seat === s.hostSeat) {
    const next = hostCandidate(s, player);
    if (next) tx.emit({ e: "HostChanged", from: s.hostSeat, to: next.seat, reason: "removed" });
  }
  bankrupt(tx, player, totalOwed(tx.state, player) > 0 ? bankruptcyTarget(tx.state, player) : "bank");
}

/** Removal deadline due (reconnect timer, or the AFK timer of a connected player). */
export function removalTimeout(tx: Tx, player: PlayerId): void {
  const p = findPlayer(tx.state, player);
  // Only listed for active players with removeAt, so this always removes.
  if (!p || p.status !== "active" || p.conn.removeAt === null) return;
  removePlayer(tx, player, "reconnectTimeout");
}
