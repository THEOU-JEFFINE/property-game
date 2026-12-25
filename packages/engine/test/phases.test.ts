// The static phase table (src/phases.ts, plan §5.2) matches what the engine really does.
import { describe, expect, it } from "vitest";
import { PHASES, PHASE_TRANSITIONS, isPhaseTransition, phaseDiagram, type GameEvent, type PhaseT } from "../src";
import * as testing from "../src/testing/driver";
import { testContent } from "./fixtures";

/** Every phase change inside each step of some random games, as "from>to". */
function observed(seeds: number): Set<string> {
  const seen = new Set<string>();
  const content = testContent();
  for (let seed = 1; seed <= seeds; seed++) {
    testing.runRandomGame(
      {
        content,
        rulesChoice: { preset: "test", overrides: { boostDie: seed % 2 === 0 } },
        players: 2 + (seed % 11),
        seed,
        maxSteps: 3000,
        maxStepMs: 300,
        weights: { timeout: 30, kick: 0.3, host: 3, connection: 2 },
      },
      (_state, step) => {
        if (!step.result.ok) return;
        let prev: PhaseT = step.before.phase.t;
        for (const e of step.result.events as GameEvent[]) {
          if (e.e !== "PhaseChanged" || e.phase.t === prev) continue;
          seen.add(`${prev}>${e.phase.t}`);
          if (!isPhaseTransition(prev, e.phase.t)) throw new Error(`seed ${seed}: ${prev} -> ${e.phase.t} on ${step.input.cmd.type} is not in PHASE_TRANSITIONS`);
          prev = e.phase.t;
        }
      },
    );
  }
  return seen;
}

describe("phase transition table", () => {
  it("names every phase, has no duplicate edges, and nothing leaves gameOver", () => {
    const keys = PHASE_TRANSITIONS.map((e) => `${e.from}>${e.to}`);
    expect(new Set(keys).size).toBe(keys.length);
    const used = new Set(PHASE_TRANSITIONS.flatMap((e) => [e.from, e.to]));
    expect([...used].sort()).toEqual([...PHASES].sort());
    expect(PHASE_TRANSITIONS.some((e) => e.from === "gameOver" || e.to === "lobby")).toBe(false);
  });

  it("random play only makes listed transitions, and reaches every flow edge", { timeout: 120_000 }, () => {
    const seen = observed(300);
    const flow = PHASE_TRANSITIONS.filter((e) => e.kind === "flow").map((e) => `${e.from}>${e.to}`);
    expect(flow.filter((k) => !seen.has(k))).toEqual([]);
  });

  it("the diagram has one line per flow and turn-passes edge", () => {
    const d = phaseDiagram();
    expect(d.startsWith("stateDiagram-v2")).toBe(true);
    const n = PHASE_TRANSITIONS.filter((e) => e.kind !== "gameEnds").length;
    expect(d.split("\n").filter((l) => / --> /.test(l) && !l.includes("[*]") && !l.includes("gameOver"))).toHaveLength(n);
  });
});
