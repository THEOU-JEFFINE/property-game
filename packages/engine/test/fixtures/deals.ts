// Group C test helpers: run deals helpers on a Tx built from a Table.
import { activePlayers } from "../../src/board";
import { Tx } from "../../src/tx";
import type { GameState, PlayerId } from "../../src/types";
import type { Table } from "./game";

/** A Tx on the table's current state and time. */
export const txOf = (t: Table, now = t.now): Tx => new Tx(t.state, t.secret, { now, rng: t.rng, content: t.content });

/** Keep what a Tx did (state only; tests that need the log read tx.events). */
export function commit(t: Table, tx: Tx): Tx {
  t.state = tx.state;
  t.secret = tx.secret;
  return tx;
}

/** Run a helper in a fresh Tx, keep its state, return its events. */
export function within(t: Table, f: (tx: Tx) => void, now = t.now) {
  const tx = txOf(t, now);
  f(tx);
  commit(t, tx);
  return tx.events;
}

export const activeIds = (s: GameState): PlayerId[] => activePlayers(s).map((p) => p.id);
