// Group A test helpers (dice scripting, detained setups).
import type { BoostFace, GameEvent } from "../../src";
import { BOOST_FACES, nextTimer } from "../../src";
import { T0, Table, pid } from "./game";

/** Rng values for one rollDice: d1, d2, optional boost face, then throwSeed 0. */
export function rollVals(d1: number, d2: number, face?: BoostFace): number[] {
  const out = [d1 - 1, d2 - 1];
  if (face !== undefined) out.push(BOOST_FACES.indexOf(face as never));
  out.push(0);
  return out;
}

/** Queue one roll and send Roll for the turn player. */
export function roll(t: Table, d1: number, d2: number, face?: BoostFace): GameEvent[] {
  t.rng.push(...rollVals(d1, d2, face));
  return t.ok(t.state.turn.player!, { type: "Roll", stepId: t.stepId });
}

/** p0's turn, detained with `attempts` failed attempts so far, in cellDecision. */
export function detainedGame(attempts = 0, o: Parameters<typeof Table.game>[0] = {}): Table {
  const t = Table.game(o);
  const evs: GameEvent[] = [{ e: "SentToCell", player: pid(0), reason: "space" }];
  if (attempts > 0) evs.push({ e: "CellAttempt", player: pid(0), attempts });
  evs.push({ e: "PhaseChanged", phase: { t: "cellDecision", player: pid(0), opensAt: T0 }, stepId: t.stepId + 1, deadlineAt: T0 + t.state.rules.timers.rollMs });
  return t.apply(evs);
}

/** Event names, for compact asserts. */
export const names = (evs: readonly GameEvent[]): string[] => evs.map((e) => e.e);

export function only<K extends GameEvent["e"]>(evs: readonly GameEvent[], e: K): Extract<GameEvent, { e: K }>[] {
  return evs.filter((x): x is Extract<GameEvent, { e: K }> => x.e === e);
}

/** Fire the earliest deadline (moves t.now to it). */
export function fireNext(t: Table): GameEvent[] {
  const d = nextTimer(t.state);
  if (!d) throw new Error("no deadline");
  t.now = Math.max(t.now, d.dueAt);
  return t.ok("system", { type: "Timeout", timerToken: d.timerToken });
}

