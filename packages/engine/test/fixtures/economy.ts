// Group B test helpers: run an economy handler or helper on a Tx built from a Table, without
// the dispatcher (so these tests do not need the other groups' finalize steps).
import { RuleFailure, Tx } from "../../src/tx";
import type { Command, GameEvent, PlayerId, RuleErrorCode } from "../../src";
import type { PlayerHandler } from "../../src/flow";
import type { Table } from "./game";

export function txOf(t: Table): Tx {
  return new Tx(t.state, t.secret, { now: t.now, rng: t.rng, content: t.content });
}

/** Run f on a fresh Tx and keep its state. Returns the events. */
export function step(t: Table, f: (tx: Tx) => void): GameEvent[] {
  const tx = txOf(t);
  f(tx);
  t.state = tx.state;
  t.secret = tx.secret;
  return tx.events;
}

export type Outcome = { ok: true; events: GameEvent[] } | { ok: false; code: RuleErrorCode };

/** Run a player handler like decide would (no finalize). On reject the table is unchanged. */
export function handle<K extends Command["type"]>(t: Table, h: PlayerHandler<K>, actor: PlayerId, cmd: Extract<Command, { type: K }>): Outcome {
  const tx = txOf(t);
  try {
    h(tx, tx.player(actor), cmd);
  } catch (err) {
    if (err instanceof RuleFailure) return { ok: false, code: err.code };
    throw err;
  }
  t.state = tx.state;
  t.secret = tx.secret;
  return { ok: true, events: tx.events };
}

export const codeOf = (o: Outcome): RuleErrorCode | "ok" => (o.ok ? "ok" : o.code);

