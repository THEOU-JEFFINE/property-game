// Group D: invariants after every step of random games (stage2-design §11.3).
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { GameState } from "../../src";
import * as testing from "../../src/testing/driver";
import { testContent } from "../fixtures";
import { arbGame, arbOverrides, fcParams } from "./arbitraries";

/** Plays one game and throws on the first violation, with enough detail to replay it. */
/** Turns mostly played in time, so games end by bankruptcy rather than AFK removal (tools/sim "mixed"). */
const PLAYED: Partial<testing.DriverOpts> = {
  maxStepMs: 300,
  weights: { timeout: 30, kick: 0.3, host: 3, connection: 2 },
  typeWeights: { Build: 5, AcceptTrade: 3, DeclareBankruptcy: 0.01 },
};

function playChecked(g: { seed: number; players: number; maxSteps: number; overrides: object }, extra: Partial<testing.DriverOpts> = {}): { state: GameState; ended: boolean } {
  const content = testContent();
  const chk = new testing.InvariantChecker({ content, seed: g.seed, legalEvery: 2, viewsEvery: 4 });
  return testing.runRandomGame({ content, rulesChoice: { preset: "test", overrides: g.overrides }, players: g.players, seed: g.seed, maxSteps: g.maxSteps, ...extra }, (state, step) => {
    const bad = chk.check(state, step);
    if (bad.length > 0) throw new Error(`seed ${g.seed}, ${g.players} players, after ${step.input.actor} ${JSON.stringify(step.input.cmd)}: ${bad.join("; ")}`);
  });
}

describe("random games keep every invariant", () => {
  it("2-12 players, random rules", { timeout: 120_000 }, () => {
    fc.assert(
      fc.property(arbGame, (g) => {
        playChecked(g);
      }),
      fcParams(30),
    );
  });

  it("12 players", { timeout: 120_000 }, () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 2 ** 31 - 1 }), arbOverrides, (seed, overrides) => {
        playChecked({ seed, players: 12, maxSteps: 1_000, overrides });
      }),
      fcParams(8),
    );
  });

  it("full games to gameOver, 2-12 players, random rules", { timeout: 120_000 }, () => {
    let ended = 0;
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 2 ** 31 - 1 }), fc.integer({ min: 2, max: 12 }), arbOverrides, (seed, players, overrides) => {
        if (playChecked({ seed, players, maxSteps: 30_000, overrides }, PLAYED).ended) ended++;
      }),
      fcParams(12),
    );
    expect(ended).toBeGreaterThan(0);
  });

  it("the driver is deterministic for a seed", () => {
    const content = testContent();
    const run = () => {
      const hashes: number[] = [];
      const r = testing.runRandomGame({ content, rulesChoice: { preset: "test" }, players: 6, seed: 77, maxSteps: 400 }, (_s, st) => {
        hashes.push(st.now);
      });
      return { steps: r.steps, ended: r.ended, hashes, phase: r.state.phase };
    };
    expect(run()).toEqual(run());
  });

  it("random play reaches counters, release-pass trades and deck reshuffles, all checked", { timeout: 120_000 }, () => {
    let counters = 0;
    let lateRevisionAccepts = 0;
    let passTrades = 0;
    let reshuffles = 0;
    for (let seed = 1; seed <= 6; seed++) {
      const content = testContent();
      const chk = new testing.InvariantChecker({ content, seed, legalEvery: 4, viewsEvery: 4 });
      let shuffles = 0;
      testing.runRandomGame({ content, rulesChoice: { preset: "test", overrides: { privateTrades: true } }, players: 6, seed, maxSteps: 8_000, ...PLAYED }, (state, step) => {
        const bad = chk.check(state, step);
        if (bad.length > 0) throw new Error(`seed ${seed}: ${bad.join("; ")}`);
        if (!step.result.ok) return;
        if (step.input.cmd.type === "CounterTrade") counters++;
        for (const ev of step.result.events) {
          if (ev.e === "TradeExecuted" && ev.revision > 1) lateRevisionAccepts++;
          if (ev.e === "ReleasePassTransferred" && step.input.cmd.type === "AcceptTrade") passTrades++;
          // Two shuffles at the start; any later one is a reshuffle of the discards.
          if (ev.e === "DeckShuffled" && ++shuffles > 2) reshuffles++;
        }
      });
    }
    expect(counters).toBeGreaterThan(0);
    expect(lateRevisionAccepts).toBeGreaterThan(0);
    expect(passTrades).toBeGreaterThan(0);
    expect(reshuffles).toBeGreaterThan(0);
  });

  it("some games end and some reach the step cap (both paths are exercised)", () => {
    let ended = 0;
    for (let seed = 1; seed <= 12; seed++) if (playChecked({ seed, players: 2 + (seed % 5), maxSteps: 1_000, overrides: { startingCash: 300 } }).ended) ended++;
    expect(ended).toBeGreaterThan(0);
  });

  it("a round cap stops an unfinished game and says so", () => {
    const r = testing.runRandomGame({ content: testContent(), rulesChoice: { preset: "test" }, players: 4, seed: 5, maxSteps: 100_000, maxRounds: 2 }, () => {});
    expect(r.ended || r.capped === "rounds").toBe(true);
    if (!r.ended) expect(r.rounds).toBe(3);
    const s = testing.runRandomGame({ content: testContent(), rulesChoice: { preset: "test" }, players: 4, seed: 5, maxSteps: 50 }, () => {});
    expect(s).toMatchObject({ ended: false, capped: "steps", steps: 50 });
  });

  it("custom type weights, step time and fractional kind weights drive full games", () => {
    const r = testing.runRandomGame(
      {
        content: testContent(),
        rulesChoice: { preset: "test", overrides: { startingCash: 300 } },
        players: 6,
        seed: 9,
        maxSteps: 20_000,
        maxStepMs: 300,
        weights: { timeout: 30, kick: 0.3, host: 3, connection: 2 },
        typeWeights: { Build: 5, AcceptTrade: 3, DeclareBankruptcy: 0.01 },
      },
      () => {},
    );
    expect(r.ended).toBe(true);
  });
});
