// Group D: convergence oracle (stage2-design §11.3). Every viewer folds its redacted events
// onto its projected start state and must match the projection of the server state.
import * as fc from "fast-check";
import { describe, it } from "vitest";
import { fold, projectFor, redactFor, stateHash, type GameState, type Viewer } from "../../src";
import * as testing from "../../src/testing/driver";
import { testContent } from "../fixtures";
import { arbOverrides, fcParams } from "./arbitraries";

function converge(seed: number, players: number, overrides: object): void {
  const content = testContent();
  const viewers: Viewer[] = [...Array.from({ length: players }, (_, i) => `p${i}`), "spectator"];
  let views: Map<Viewer, GameState> | null = null;
  testing.runRandomGame({ content, rulesChoice: { preset: "test", overrides }, players, seed, maxSteps: 600 }, (state, step) => {
    views ??= new Map(viewers.map((v) => [v, projectFor(step.before, v)]));
    if (!step.result.ok || step.result.events.length === 0) return;
    for (const v of viewers) {
      const next = fold(views.get(v)!, redactFor(state, step.result.events, v));
      views.set(v, next);
      if (stateHash(next) !== stateHash(projectFor(state, v))) {
        throw new Error(`seed ${seed}: viewer ${v} diverged after ${step.input.actor} ${JSON.stringify(step.input.cmd)}`);
      }
    }
  });
}

describe("convergence oracle", () => {
  it("private trades: every viewer converges at every step", { timeout: 120_000 }, () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 2 ** 31 - 1 }), fc.integer({ min: 2, max: 12 }), arbOverrides, (seed, players, o) => {
        converge(seed, players, { ...o, privateTrades: true });
      }),
      fcParams(15),
    );
  });

  it("public trades", { timeout: 60_000 }, () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 2 ** 31 - 1 }), fc.integer({ min: 2, max: 12 }), (seed, players) => {
        converge(seed, players, { privateTrades: false });
      }),
      fcParams(5),
    );
  });
});
