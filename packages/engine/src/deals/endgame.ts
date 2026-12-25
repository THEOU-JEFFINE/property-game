// Group C: end modes, end vote, GameEnded. See docs/stage2-design.md §5.18.
import { activeConnected, activePlayers, inGame, type NextTurn } from "../board";
import { END_VOTE_MIN_VOTERS } from "../constants";
import { deadlineBase, setPhase, type LegalFn, type PlayerHandler } from "../flow";
import { reject, type Tx } from "../tx";
import type { Command, EndVote, GameOverReason, GameState, PlayerId } from "../types";
import { netWorth, netWorths } from "../economy/networth";

/** Run by finalize: lastStanding (every mode): at most one active player left -> endGame. */
export function checkGameEnd(tx: Tx): void {
  if (!inGame(tx.state)) return;
  const active = activePlayers(tx.state);
  if (active.length <= 1) endGame(tx, "lastStanding", active.map((p) => p.id));
}

/** Which turn-boundary end rule fires now, or null. */
function boundaryReason(state: GameState, next: NextTurn, now: number): GameOverReason | null {
  const end = state.rules.end;
  const timeUp = state.endAt !== null && now >= state.endAt;
  switch (end.mode) {
    case "lastStanding":
      return null;
    case "rounds":
      return next.round > end.maxRounds ? "rounds" : null;
    case "timed":
      return timeUp ? "timed" : null;
    case "roundsOrTimed":
      return next.round > end.maxRounds ? "rounds" : timeUp ? "timed" : null;
    case "netWorthTarget":
      return activePlayers(state).some((p) => netWorth(state, p.id) >= end.target) ? "target" : null;
  }
}

/**
 * Called by endTurn with next = nextTurnOf(state) before the next turn starts: rounds
 * (next.round > maxRounds), timed (now >= endAt), netWorthTarget. Returns true if the game ended.
 */
export function checkEndAtTurnBoundary(tx: Tx, next: NextTurn): boolean {
  if (!inGame(tx.state)) return false;
  const reason = boundaryReason(tx.state, next, tx.now);
  if (!reason) return false;
  endGame(tx, reason);
  return true;
}

/** Active players with the highest net worth, seat order (ties all win). */
function richest(state: GameState): PlayerId[] {
  const active = activePlayers(state);
  const worth = active.map((p) => netWorth(state, p.id));
  const top = Math.max(...worth);
  return active.filter((_, i) => worth[i] === top).map((p) => p.id);
}

/**
 * GameEnded{winners, reason, netWorths, seedReveal: tx.secret.seedReveal}, then
 * setPhase(gameOver). winners default: lastStanding -> the active players; other reasons ->
 * active players with the highest net worth (ties all win).
 */
export function endGame(tx: Tx, reason: GameOverReason, winners?: PlayerId[]): void {
  if (!inGame(tx.state)) return;
  const w = winners ?? (reason === "lastStanding" ? activePlayers(tx.state).map((p) => p.id) : richest(tx.state));
  tx.emit({ e: "GameEnded", winners: [...w], reason, netWorths: netWorths(tx.state), seedReveal: tx.secret.seedReveal });
  setPhase(tx, { t: "gameOver", winners: [...w], reason });
}

/** Open (yes only), join, or change a vote. Passes at the threshold -> endGame('vote'); fails when it can no longer pass. */
export const decideVoteEndGame: PlayerHandler<"VoteEndGame"> = (tx, actor, cmd) => {
  if (!inGame(tx.state)) reject("ILLEGAL_PHASE", "not in a game");
  if (actor.status !== "active" || !actor.conn.connected) reject("INVALID", "only active, connected players vote");
  const v = tx.state.endVote;
  if (!v) {
    if (!cmd.yes) reject("ILLEGAL_PHASE", "no end vote is open");
    tx.emit({ e: "EndVoteChanged", vote: { yes: [actor.id], no: [], openedAt: deadlineBase(tx) } });
    return;
  }
  const side = cmd.yes ? v.yes : v.no;
  if (side.includes(actor.id)) reject("INVALID", "you already voted that way");
  const yes = v.yes.filter((x) => x !== actor.id);
  const no = v.no.filter((x) => x !== actor.id);
  (cmd.yes ? yes : no).push(actor.id);
  tx.emit({ e: "EndVoteChanged", vote: { yes, no, openedAt: v.openedAt } });
};

/** End vote deadline due: EndVoteChanged{vote: null}. */
export function endVoteTimeout(tx: Tx): void {
  if (tx.state.endVote) tx.emit({ e: "EndVoteChanged", vote: null });
}

/** "pass", "fail" or null (still open) for a vote with these voters. */
export function endVoteOutcome(state: GameState, vote: EndVote, voters: number): "pass" | "fail" | null {
  const yes = vote.yes.length;
  const no = vote.no.length;
  // A lone connected player can neither end the game nor sink the vote.
  if (voters < END_VOTE_MIN_VOTERS) return null;
  if (state.rules.endVote.threshold === "allConnectedHumans") return no > 0 ? "fail" : yes === voters ? "pass" : null;
  if (yes * 2 > voters) return "pass";
  return no * 2 >= voters ? "fail" : null;
}

/**
 * Run by finalize (idempotent). Voters = active connected players, counted now. Votes from
 * anyone who is no longer a voter are dropped (EndVoteChanged); then pass (needs at least
 * END_VOTE_MIN_VOTERS voters) -> endGame('vote'), or fail -> EndVoteChanged{vote: null}.
 */
export function recheckEndVote(tx: Tx): void {
  const v = tx.state.endVote;
  if (!v || !inGame(tx.state)) return;
  const voters = new Set(activeConnected(tx.state).map((p) => p.id));
  const yes = v.yes.filter((x) => voters.has(x));
  const no = v.no.filter((x) => voters.has(x));
  if (yes.length !== v.yes.length || no.length !== v.no.length) tx.emit({ e: "EndVoteChanged", vote: { yes, no, openedAt: v.openedAt } });
  const outcome = endVoteOutcome(tx.state, { yes, no, openedAt: v.openedAt }, voters.size);
  if (outcome === "pass") endGame(tx, "vote");
  else if (outcome === "fail") tx.emit({ e: "EndVoteChanged", vote: null });
}

/** VoteEndGame{yes: true} / {yes: false} for active connected players (open vote: only the side they are not on). */
export const legalEndVote: LegalFn = (state, player) => {
  if (!inGame(state) || player.status !== "active" || !player.conn.connected) return [];
  const v = state.endVote;
  const out: Command[] = [];
  if (!v || !v.yes.includes(player.id)) out.push({ type: "VoteEndGame", yes: true });
  if (v && !v.no.includes(player.id)) out.push({ type: "VoteEndGame", yes: false });
  return out;
};
