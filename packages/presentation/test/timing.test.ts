// The timing table equals the engine's default pacing until Stage 4 (stage3-design D4).
import { createTestRng, defaultAnimBudgetMs, type GameEvent } from "@game/engine";
import { describe, expect, it } from "vitest";
import { TIMING_TABLE, animBudgetMs, checkTimingTable, timingTableHash } from "../src";

const PURPOSES = ["move", "cell", "rent"] as const;

/** A random event: every timed kind plus two untimed ones. */
function randomEvent(int: (n: number) => number): GameEvent {
  switch (int(10)) {
    case 0:
      return { e: "DiceRolled", player: "p0", dice: { d1: 1, d2: 2 }, isDouble: false, throwSeed: 0, purpose: PURPOSES[int(3)]! };
    case 1: {
      const n = int(25);
      return { e: "TokenMoved", player: "p0", from: 0, to: n, path: Array.from({ length: n }, (_, i) => i + 1), mode: int(2) === 0 ? "jump" : "walk" };
    }
    case 2:
      return { e: "CardDrawn", player: "p0", deck: "deckA", cardId: "a01", kept: false };
    case 3:
      return { e: "MoneyTransferred", from: "p0", to: "bank", amount: 10, reason: "tax" };
    case 4:
      return { e: "SalaryPaid", player: "p0", amount: 200 };
    case 5:
      return { e: "BuildingChanged", idx: 1, small: 1, large: false, bankSmall: 31, bankLarge: 12, reason: "build" };
    case 6:
      return { e: "PropertyBought", player: "p0", idx: 1, price: 60 };
    case 7:
      return { e: "SentToCell", player: "p0", reason: "space" };
    case 8:
      return { e: "TurnUpdated", doubles: 0, rollAgain: false, bonusPending: false };
    default:
      return { e: "AfkReset", player: "p0" };
  }
}

describe("timing table", () => {
  it("equals the engine's defaultAnimBudgetMs on random event lists", () => {
    const rng = createTestRng(7);
    const int = (n: number) => rng.int(n);
    for (let run = 0; run < 1000; run++) {
      const evs = Array.from({ length: int(31) }, () => randomEvent(int));
      expect(animBudgetMs(evs)).toBe(defaultAnimBudgetMs(evs));
    }
  });

  it("caps at 4,000 ms and counts unknown events as 0", () => {
    const card: GameEvent = { e: "CardDrawn", player: "p0", deck: "deckA", cardId: "a01", kept: false };
    expect(animBudgetMs([card, card, card])).toBe(4_000);
    expect(animBudgetMs([{ e: "AfkReset", player: "p0" }])).toBe(0);
    expect(TIMING_TABLE.capMs).toBe(4_000);
  });

  it("rejects a bad table and hashes stably", () => {
    expect(() => checkTimingTable({ version: 1, capMs: 4000, events: { CardDrawn: { ms: 1.5 } } })).toThrow(/whole ms/);
    expect(() => checkTimingTable({ version: 1, capMs: 4000, events: { CardDrawn: { secs: 1 } } })).toThrow(/known field/);
    expect(timingTableHash()).toBe(timingTableHash(JSON.parse(JSON.stringify(TIMING_TABLE)) as typeof TIMING_TABLE));
    expect(timingTableHash()).toMatch(/^[0-9a-f]{16}$/);
  });
});
