// Group D: fast-check inputs for the random-play property tests (stage2-design §11.3).
import * as fc from "fast-check";
import type { RulesOverrides } from "../../src";

/** Random rule flags for the test board. Low starting cash makes debts and bankruptcies common. */
export const arbOverrides: fc.Arbitrary<RulesOverrides> = fc.record({
  startingCash: fc.constantFrom(300, 700, 1500),
  boostDie: fc.boolean(),
  tripleDoublesToCell: fc.boolean(),
  auctionOnDecline: fc.boolean(),
  evenBuilding: fc.boolean(),
  rentWhileDetained: fc.boolean(),
  doubleSalaryOnExactLanding: fc.boolean(),
  privateTrades: fc.boolean(),
  jackpot: fc.constantFrom("off" as const, "taxesAndFines" as const, "taxesFinesAndFixed" as const),
  multiCreditorSplit: fc.constantFrom("seatOrder" as const, "proRata" as const),
  bankBankruptcy: fc.constantFrom("auctionAll" as const, "returnUnowned" as const),
  end: fc.constantFrom(
    { mode: "lastStanding" as const },
    { mode: "rounds" as const, maxRounds: 6 },
    { mode: "timed" as const, minutes: 15 },
    { mode: "netWorthTarget" as const, target: 2_500 },
    { mode: "roundsOrTimed" as const, maxRounds: 8, minutes: 20 },
  ),
  endVote: fc.record({ threshold: fc.constantFrom("majorityConnectedHumans" as const, "allConnectedHumans" as const) }),
});

/** One random game: seed, 2-12 players, 300-1000 steps, random rules. */
export const arbGame = fc.record({
  seed: fc.integer({ min: 1, max: 2 ** 31 - 1 }),
  players: fc.integer({ min: 2, max: 12 }),
  maxSteps: fc.integer({ min: 300, max: 1_000 }),
  overrides: arbOverrides,
});

/** Fixed fast-check seed so CI is repeatable; FC_SEED and FC_RUNS override it locally. */
const env = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env ?? {};
export const fcParams = (runs: number): fc.Parameters<unknown> => ({
  seed: env.FC_SEED ? Number(env.FC_SEED) : 20261224,
  numRuns: env.FC_RUNS ? Number(env.FC_RUNS) : runs,
  endOnFailure: true,
});
