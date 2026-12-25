// Group D: host controls and migration. See docs/stage2-design.md §7.
import { findPlayer, hostCandidate, playerAtSeat } from "../board";
import type { LegalFn, PlayerHandler } from "../flow";
import { reject, type Tx } from "../tx";
import type { Command, GameState, Player } from "../types";
import { removePlayer } from "./connection";
import { reresolveRules } from "./lobby";

/** Lobby: PlayerLeftLobby (also fixes lowest-free seats for later joins). In game: active players only -> removePlayer(kicked). Never self. */
export const decideHostKick: PlayerHandler<"HostKick"> = (tx, actor, cmd) => {
  const target = findPlayer(tx.state, cmd.player);
  if (!target || target.id === actor.id) reject("INVALID", "no such other player");
  if (tx.state.phase.t === "lobby") {
    tx.emit({ e: "PlayerLeftLobby", player: target.id, reason: "kicked" });
    reresolveRules(tx);
    return;
  }
  if (target.status !== "active") reject("ILLEGAL_PHASE", "that player is already out");
  removePlayer(tx, target.id, "kicked");
};

/** Who may receive the host role: another connected player, active in game, not left in the lobby. */
const canHost = (state: GameState, p: Player): boolean =>
  p.seat !== state.hostSeat && p.conn.connected && (state.phase.t === "lobby" ? p.status !== "left" : p.status === "active");

/** To a connected player who is active (lobby: not left). HostChanged{transfer}. Allowed while paused and for a bankrupt host. */
export const decideHostTransfer: PlayerHandler<"HostTransfer"> = (tx, actor, cmd) => {
  const s = tx.state;
  const to = findPlayer(s, cmd.to);
  if (!to || to.id === actor.id || !canHost(s, to)) reject("INVALID", "the host role can only go to another connected player still in the game");
  tx.emit({ e: "HostChanged", from: s.hostSeat, to: to.seat, reason: "transfer" });
};

/** In game (lobby ILLEGAL_PHASE), not paused (ILLEGAL_PHASE). GamePaused{host, at: now}. */
export const decideHostPause: PlayerHandler<"HostPause"> = (tx) => {
  const s = tx.state;
  if (s.phase.t === "lobby") reject("ILLEGAL_PHASE", "the game has not started");
  if (s.pause) reject("ILLEGAL_PHASE", "already paused");
  tx.emit({ e: "GamePaused", reason: "host", at: tx.now });
};

/** Only lifts a host pause: not paused or a noHumans pause -> ILLEGAL_PHASE. GameResumed{deltaMs: now - since}. */
export const decideHostResume: PlayerHandler<"HostResume"> = (tx) => {
  const pause = tx.state.pause;
  if (!pause || pause.reason !== "host") reject("ILLEGAL_PHASE", "not paused by the host");
  tx.emit({ e: "GameResumed", deltaMs: Math.max(0, tx.now - pause.since) });
};

/** hostMigrate deadline due (also while paused): HostChanged{migrate} to boardSel hostCandidate. Never rejects. */
export function hostMigrateTimeout(tx: Tx): void {
  const s = tx.state;
  const host = playerAtSeat(s, s.hostSeat);
  // Listed only when the host is disconnected and a candidate exists (deadlines.ts).
  const next = hostCandidate(s, host?.id);
  if (!next) return;
  tx.emit({ e: "HostChanged", from: s.hostSeat, to: next.seat, reason: "migrate" });
}

/**
 * Host only: HostKick / HostTransfer per eligible player (seat order), HostPause or
 * HostResume (in game), HostReissueSeat per seat. legalActions filters this list further
 * for a paused game or a bankrupt host.
 */
export const legalHost: LegalFn = (state, player) => {
  if (player.seat !== state.hostSeat || state.phase.t === "gameOver") return [];
  const lobby = state.phase.t === "lobby";
  const out: Command[] = [];
  for (const p of state.players) {
    if (p.id === player.id) continue;
    if (lobby ? p.status !== "left" : p.status === "active") out.push({ type: "HostKick", player: p.id });
  }
  for (const p of state.players) if (p.id !== player.id && canHost(state, p)) out.push({ type: "HostTransfer", to: p.id });
  if (!lobby) {
    if (!state.pause) out.push({ type: "HostPause" });
    else if (state.pause.reason === "host") out.push({ type: "HostResume" });
  }
  for (const p of state.players) out.push({ type: "HostReissueSeat", seat: p.seat });
  return out;
};
