/**
 * RNG port. The engine only ever asks for uniform integers. The server's real
 * implementation (HMAC-SHA256(seed, counter), plan §5.2) lives in apps/server,
 * so the engine never imports crypto.
 */
export interface Rng {
  /** Uniform integer in [0, n). n is an integer in 1..2^32. */
  int(n: number): number;
}

export const rollDie = (rng: Rng, sides = 6): number => rng.int(sides) + 1;

/**
 * Seeded, predictable RNG (mulberry32 + rejection sampling). For tests, bots and
 * the sim only, never for a real game.
 */
export function createTestRng(seed: number): Rng {
  let a = seed >>> 0;
  const next = (): number => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (t ^ (t >>> 14)) >>> 0;
  };
  return {
    int(n: number): number {
      if (!Number.isInteger(n) || n < 1 || n > 2 ** 32) throw new RangeError(`bad rng bound ${n}`);
      const limit = Math.floor(2 ** 32 / n) * n;
      for (;;) {
        const u = next();
        if (u < limit) return u % n;
      }
    },
  };
}
