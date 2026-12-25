// What the room scheduler arms. Core: implemented, not owned by a group.
// Rule: when a listed deadline is due, its Timeout handler must emit events that remove or
// move it (else the runtime would re-fire it at once). A deadline whose handler could do
// nothing must not be listed (see hostMigrate). Timeout handlers never reject (decide.ts).
import { hostCandidate, playerAtSeat, topInterrupt, tradeIdsInOrder } from "./board";
import { END_VOTE_MS, HOST_MIGRATE_MS } from "./constants";
import type { Deadline, DeadlineKind, GameState } from "./types";

const mk = (kind: DeadlineKind, ref: string, at: number): Deadline => ({ kind, ref, at, timerToken: `${kind}:${ref}:${at}` });

/** hostMigrate: the host is disconnected and someone could take over. Listed in the lobby and while paused too. */
function hostMigrate(state: GameState): Deadline | null {
  const host = playerAtSeat(state, state.hostSeat);
  if (!host || host.conn.connected || !hostCandidate(state, host.id)) return null;
  return mk("hostMigrate", String(state.hostSeat), host.conn.since + HOST_MIGRATE_MS);
}

/**
 * Every live deadline, earliest first (ties by token). After the game: none. While paused:
 * only hostMigrate, so a host who pauses and then leaves can always be replaced (and the new
 * host can resume). Every debt on the stack runs its clock, not just the top one.
 */
export function nextDeadlines(state: GameState): Deadline[] {
  if (state.phase.t === "gameOver") return [];
  const out: Deadline[] = [];
  const hm = hostMigrate(state);
  if (hm) out.push(hm);
  if (state.pause || state.phase.t === "lobby") return sort(out);

  for (const it of state.pending) {
    if (it.kind !== "debt") continue;
    const d = it.debt;
    // Frozen (debtor away, D2): only the hard deadline, which a single drop never reaches
    // before the reconnect timer removes the debtor.
    out.push(mk("debt", d.id, d.deadlineAt === null ? d.hardDeadlineAt : Math.min(d.deadlineAt, d.hardDeadlineAt)));
  }
  const top = topInterrupt(state);
  if (top) {
    if (top.kind === "auction") out.push(mk("auction", top.auction.id, top.auction.endsAt));
    else if (top.kind === "mortgageTransfer") out.push(mk("mortgageTransfer", top.player, top.deadlineAt));
  } else if (state.turn.deadlineAt !== null) {
    out.push(mk("turn", String(state.stepId), state.turn.deadlineAt));
  }
  for (const id of tradeIdsInOrder(state)) out.push(mk("trade", id, state.trades[id]!.expiresAt));
  for (const p of state.players) if (p.status === "active" && p.conn.removeAt !== null) out.push(mk("removal", p.id, p.conn.removeAt));
  if (state.endVote) out.push(mk("endVote", "vote", state.endVote.openedAt + END_VOTE_MS));
  return sort(out);
}

function sort(ds: Deadline[]): Deadline[] {
  return ds.sort((a, b) => a.at - b.at || (a.timerToken < b.timerToken ? -1 : a.timerToken > b.timerToken ? 1 : 0));
}

/** The one deadline the runtime arms (Stage 1 shape), or null. */
export function nextTimer(state: GameState): { timerToken: string; dueAt: number } | null {
  const d = nextDeadlines(state)[0];
  return d ? { timerToken: d.timerToken, dueAt: d.at } : null;
}
