// Group D test helpers.
import { nextDeadlines, type Command, type GameEvent, type RuleErrorCode, type SystemCommand } from "../../src";
import { Tx } from "../../src/tx";
import { pid, type Table } from "./game";

/** Run a helper inside a Tx at t.now, fold its events into t, return them. */
export function within(t: Table, f: (tx: Tx) => void): GameEvent[] {
  const tx = new Tx(t.state, t.secret, { now: t.now, rng: t.rng, content: t.content });
  f(tx);
  t.state = tx.state;
  t.secret = tx.secret;
  return tx.events;
}

/** Error code of a run, or "ok". */
export function code(t: Table, actor: string, cmd: Command | SystemCommand): RuleErrorCode | "ok" {
  const r = t.run(actor, cmd);
  return r.ok ? "ok" : r.error.code;
}

export const evNames = (evs: readonly GameEvent[]): string[] => evs.map((e) => e.e);

export function ofType<K extends GameEvent["e"]>(evs: readonly GameEvent[], e: K): Extract<GameEvent, { e: K }>[] {
  return evs.filter((x): x is Extract<GameEvent, { e: K }> => x.e === e);
}

export const connect = (t: Table, seat: number, connected: boolean): GameEvent[] =>
  t.ok("system", { type: "PlayerConnection", player: pid(seat), connected });

/** The listed deadline of a kind (and ref), or undefined. */
export const deadline = (t: Table, kind: string, ref?: string) => nextDeadlines(t.state).find((d) => d.kind === kind && (ref === undefined || d.ref === ref));

/** Move time to a deadline and fire it. */
export function fire(t: Table, kind: string, ref?: string): GameEvent[] {
  const d = deadline(t, kind, ref);
  if (!d) throw new Error(`no ${kind} deadline`);
  t.now = Math.max(t.now, d.at);
  return t.ok("system", { type: "Timeout", timerToken: d.timerToken });
}
