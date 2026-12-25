// The CI slice of the 10k run: checked 12-player games on party60 with the party12 preset.
// 150 churn games here and 50 mixed games in invariants-mixed.test.ts (200 in all, run in parallel).
import { describe, expect, it } from "vitest";
import { runInvariantGames } from "../src";

describe("invariant run (churn)", () => {
  it("150 games, 12 players: zero failures, zero dead ends, every game reaches gameOver", { timeout: 300_000 }, () => {
    const rep = runInvariantGames({ games: 150, players: 12, seed: 1, profile: "churn" });
    expect(rep.failures).toEqual([]);
    expect(rep.deadEnds).toBe(0);
    expect(rep.games).toBe(150);
    expect(rep.capped).toEqual([]);
    expect(rep.features.kick).toBeGreaterThan(0);
    expect(rep.features.reconnectRemoval).toBeGreaterThan(0);
  });
});
