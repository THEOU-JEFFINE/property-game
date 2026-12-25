// The seeded test RNG (tests, bots and the sim only).
import { describe, expect, it } from "vitest";
import { createTestRng, rollDie } from "../src";

describe("createTestRng", () => {
  it("is deterministic per seed and stays in range", () => {
    const a = createTestRng(42);
    const b = createTestRng(42);
    const xs = Array.from({ length: 200 }, () => a.int(7));
    expect(Array.from({ length: 200 }, () => b.int(7))).toEqual(xs);
    expect(xs.every((x) => Number.isInteger(x) && x >= 0 && x < 7)).toBe(true);
    expect(new Set(xs).size).toBe(7);
  });

  it.each([0, -1, 1.5, 2 ** 32 + 1, NaN])("rejects bound %s", (n) => {
    expect(() => createTestRng(1).int(n)).toThrow(RangeError);
  });

  it("accepts the 2^32 bound", () => {
    const x = createTestRng(3).int(2 ** 32);
    expect(x).toBeGreaterThanOrEqual(0);
    expect(x).toBeLessThan(2 ** 32);
  });

  it("rollDie gives 1..sides", () => {
    const rng = createTestRng(9);
    const rolls = Array.from({ length: 300 }, () => rollDie(rng));
    expect(Math.min(...rolls)).toBe(1);
    expect(Math.max(...rolls)).toBe(6);
    expect(rollDie(rng, 1)).toBe(1);
  });
});
