// The CI slice of the 10k run, mixed profile (see invariants.test.ts).
import { describe, expect, it } from "vitest";
import { FEATURES, runInvariantGames } from "../src";

describe("invariant run (mixed)", () => {
  it("50 games, 12 players: zero failures, zero dead ends, every game reaches gameOver", { timeout: 300_000 }, () => {
    const rep = runInvariantGames({ games: 50, players: 12, seed: 100_001, profile: "mixed" });
    expect(rep.failures).toEqual([]);
    expect(rep.deadEnds).toBe(0);
    expect(rep.capped).toEqual([]);
    // Seeds 100 020 and 100 040 run with privateTrades and the convergence oracle.
    expect(rep.privateGames).toBe(2);
    // The random policy reaches every feature except a building shortage (party60 stock is large).
    for (const f of FEATURES) if (f !== "shortageBreak") expect(rep.features[f], f).toBeGreaterThan(0);
  });

  it("a round cap is reported as capped, not as a failure", () => {
    const rep = runInvariantGames({ games: 2, players: 12, seed: 7, profile: "mixed", maxRounds: 3 });
    expect(rep).toMatchObject({ games: 2, ended: 0, failures: [], deadEnds: 0, capped: [7, 8] });
    expect(rep.medianRounds).toBe(4);
  });
});
