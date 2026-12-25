// Group D: AFK strikes. See docs/stage2-design.md §7.
import { findPlayer, inGame } from "../board";
import { deadlineBase } from "../flow";
import type { Tx } from "../tx";
import type { CommandType, PlayerId } from "../types";

/**
 * AutoAction{afkStrikes: +1}. When a connected player reaches maxStrikes and has no
 * reconnect timer, removeAt = now + reconnectMs (the "are you still there?" timer).
 * Never rejects. Unknown players are ignored.
 */
export function addAfkStrike(tx: Tx, player: PlayerId, action: CommandType | "Liquidate"): void {
  const s = tx.state;
  const p = findPlayer(s, player);
  if (!p) return;
  const afkStrikes = p.conn.afkStrikes + 1;
  let removeAt = p.conn.removeAt;
  // A disconnected player already has the reconnect timer; only connected ones get the AFK timer.
  if (removeAt === null && p.conn.connected && p.status === "active" && inGame(s) && afkStrikes >= s.rules.afk.maxStrikes) {
    removeAt = deadlineBase(tx) + s.rules.afk.reconnectMs;
  }
  tx.emit({ e: "AutoAction", player, action, afkStrikes, removeAt });
}

/** Every accepted player command: AfkReset if they have strikes or a timer while connected. */
export function onPlayerActed(tx: Tx, player: PlayerId): void {
  const p = findPlayer(tx.state, player);
  if (!p) return;
  if (p.conn.afkStrikes > 0 || (p.conn.connected && p.conn.removeAt !== null)) tx.emit({ e: "AfkReset", player });
}
