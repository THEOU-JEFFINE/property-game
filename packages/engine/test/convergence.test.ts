import { describe, expect, it } from "vitest";
import {
  createTestRng,
  evolve,
  fold,
  legalActions,
  nextTimer,
  projectFor,
  redactFor,
  stateHash,
  type Command,
  type DecideInput,
  type GameState,
  type Rng,
  type Viewer,
} from "../src";
import { Table } from "./helpers";

const SEEDS = 40;
const STEPS = 300;

function pick<T>(r: Rng, xs: readonly T[]): T {
  return xs[r.int(xs.length)]!;
}

/** One random input: mostly legal actions, plus junk, stale timers and system noise. */
function randomInput(t: Table, r: Rng, staleTokens: string[]): DecideInput {
  const n = t.state.seats.length;
  const roll = r.int(100);
  if (t.state.phase === "lobby") {
    if (n < 2 || (roll < 60 && n < 12)) return { actor: "system", cmd: { type: "AddPlayer", name: `p${n}` } };
    return { actor: 0, cmd: { type: "Start" } };
  }
  const timer = nextTimer(t.state);
  if (roll < 8 && timer) {
    t.now = Math.max(t.now, timer.dueAt);
    staleTokens.push(timer.timerToken);
    return { actor: "system", cmd: { type: "Timeout", timerToken: timer.timerToken } };
  }
  if (roll < 11 && staleTokens.length) return { actor: "system", cmd: { type: "Timeout", timerToken: pick(r, staleTokens) } };
  if (roll < 16) return { actor: "system", cmd: { type: "PlayerConnection", seat: r.int(n), connected: r.int(2) === 0 } };
  if (roll < 18) return { actor: "system", cmd: { type: "RebaseTimers", deltaMs: 1 + r.int(20_000) } };
  if (roll < 20) return { actor: "system", cmd: { type: pick(r, ["Suspend", "Unsuspend"] as const) } };
  if (roll < 23) return { actor: 0, cmd: { type: pick(r, ["Pause", "Resume"] as const) } };
  const seat = r.int(n);
  if (roll < 30) {
    // Probably illegal: wrong seat, stale step, unknown trade.
    const junk: Command[] = [
      { type: "Roll", stepId: t.state.stepId + r.int(3) - 1 },
      { type: "EndTurn", stepId: t.state.stepId },
      { type: "AcceptTrade", tradeId: `T${r.int(20)}`, revision: 1 + r.int(2) },
      { type: "ProposeTrade", to: r.int(n + 1), offer: r.int(50), ask: r.int(5) },
    ];
    return { actor: seat, cmd: pick(r, junk) };
  }
  const legal = legalActions(t.state, seat);
  if (!legal.length) return { actor: seat, cmd: { type: "Draw" } };
  return { actor: seat, cmd: pick(r, legal) };
}

describe("convergence oracle", () => {
  it("client fold of redacted events equals projectFor(server state) for every viewer", () => {
    for (let seed = 1; seed <= SEEDS; seed++) {
      const t = new Table(seed, 5_000);
      const r = createTestRng(seed * 7919);
      const staleTokens: string[] = [];
      const viewers = (): Viewer[] => ["spectator", ...t.state.seats.map((s) => s.seat)];
      // Each client starts from a snapshot of the empty room, like a fresh join.
      const clients = new Map<Viewer, GameState>(Array.from({ length: 12 }, (_, i) => [i, projectFor(t.state, i)] as const));
      clients.set("spectator", projectFor(t.state, "spectator"));
      let accepted = 0;

      for (let step = 0; step < STEPS; step++) {
        t.now += r.int(3_000);
        const res = t.run(randomInput(t, r, staleTokens));
        if (!res.ok || res.events.length === 0) continue;
        accepted++;
        for (const v of clients.keys()) clients.set(v, fold(clients.get(v)!, redactFor(res.events, v)));

        for (const v of viewers()) {
          const expected = projectFor(t.state, v);
          const local = clients.get(v)!;
          expect(local, `seed ${seed} step ${step} viewer ${v}`).toEqual(expected);
          expect(stateHash(projectFor(local, v))).toBe(stateHash(expected));
        }
      }
      expect(accepted).toBeGreaterThan(30);
    }
  });

  it("projectFor is idempotent and never leaks other hands", () => {
    for (let seed = 1; seed <= 10; seed++) {
      const t = new Table(seed);
      const r = createTestRng(seed);
      const stale: string[] = [];
      for (let step = 0; step < 200; step++) {
        t.now += r.int(2_000);
        t.run(randomInput(t, r, stale));
      }
      for (const v of ["spectator", ...t.state.seats.map((s) => s.seat)] as Viewer[]) {
        const once = projectFor(t.state, v);
        expect(projectFor(once, v)).toEqual(once);
        const keys = Object.keys(once.hands);
        expect(keys.every((k) => k === String(v))).toBe(true);
      }
    }
  });

  it("evolve tolerates events about unknown seats and trades", () => {
    const t = new Table().start(2);
    const s = t.state;
    expect(evolve(s, { e: "ScoreChanged", seat: 9, delta: 5, reason: "trade" })).toBe(s);
    expect(evolve(s, { e: "TradeResolved", tradeId: "T99", status: "void" })).toBe(s);
    expect(evolve(s, { e: "CardDrawn", seat: 7, card: null })).toBe(s);
  });
});
