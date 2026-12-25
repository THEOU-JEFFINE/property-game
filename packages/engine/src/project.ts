// Views and send-time redaction. Core: implemented, not owned by a group.
// Hidden information in Stage 2: deck order (never in GameState at all) and, when
// rules.privateTrades is on, trades the viewer is not a party to.
import { HASH_EVERY } from "./constants";
import type { GameEvent, GameState, Trade, Viewer } from "./types";

const isParty = (t: Pick<Trade, "from" | "to">, viewer: Viewer): boolean => viewer !== "spectator" && (t.from === viewer || t.to === viewer);

/** Removes hidden information. Idempotent: projectFor(projectFor(s, v), v) deep-equals projectFor(s, v). */
export function projectFor(state: GameState, viewer: Viewer): GameState {
  if (!state.rules.privateTrades) return state;
  const trades: GameState["trades"] = {};
  for (const id of Object.keys(state.trades)) {
    const t = state.trades[id]!;
    if (isParty(t, viewer)) trades[id] = t;
  }
  return { ...state, trades };
}

/**
 * Send-time redaction of full events for one viewer. Same number of events for every
 * viewer, so seqs never skip. `state` is the server state (only its rules are read).
 */
export function redactFor(state: GameState, events: readonly GameEvent[], viewer: Viewer): GameEvent[] {
  if (!state.rules.privateTrades) return events.slice();
  return events.map((ev) =>
    ev.e === "TradeUpdated" && !isParty(ev.trade, viewer)
      ? { e: "TradeActivity", tradeId: ev.trade.id, status: ev.trade.status }
      : ev,
  );
}

export const isHashCheckpoint = (seq: number, events: readonly GameEvent[]): boolean =>
  seq % HASH_EVERY === 0 || events.some((e) => e.e === "TurnStarted");
