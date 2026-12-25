import type { ContentPort, HouseRules, RulesChoice } from "../../src";
import { TEST_BOARD } from "./board";

/** Full rules for the test board. Pass overrides as a deep-ish patch. */
export function testRules(patch: Partial<HouseRules> = {}): HouseRules {
  const base: HouseRules = {
    board: TEST_BOARD.id,
    startingCash: 1500,
    salary: 200,
    stock: { small: 8, large: 2 },
    doubleSalaryOnExactLanding: false,
    auctionOnDecline: true,
    auctionMinIncrement: 10,
    evenBuilding: true,
    unimprovedSetMultiplier: 2,
    mortgageInterestPct: 10,
    rentWhileDetained: true,
    cellFine: 50,
    maxCellTurns: 3,
    jackpot: "off",
    boostDie: false,
    tripleDoublesToCell: true,
    multiCreditorSplit: "seatOrder",
    bankBankruptcy: "returnUnowned",
    privateTrades: false,
    end: { mode: "lastStanding" },
    endVote: { threshold: "majorityConnectedHumans" },
    timers: {
      rollMs: 15_000,
      decideMs: 15_000,
      auctionMs: 10_000,
      auctionExtendMs: 3_000,
      auctionMaxMs: 30_000,
      raiseFundsMs: 60_000,
      tradeTtlMs: 120_000,
      turnBudgetMs: 45_000,
    },
    afk: { maxStrikes: 3, reconnectMs: 180_000, noHumansSuspendMs: 600_000 },
  };
  return { ...base, ...patch };
}

/**
 * Content port for engine tests: one board, presets "test" and "auto". Overrides are
 * merged shallowly plus one level for timers/afk/stock/endVote (like content).
 */
export function testContent(base: HouseRules = testRules()): ContentPort {
  return {
    resolveRules(choice: RulesChoice) {
      if (choice.preset !== "test" && choice.preset !== "auto") return { ok: false, msg: `unknown preset ${choice.preset}` };
      const o = choice.overrides ?? {};
      const rules: HouseRules = {
        ...base,
        ...(Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<HouseRules>),
        stock: { ...base.stock, ...(o.stock as object) },
        timers: { ...base.timers, ...(o.timers as object) },
        afk: { ...base.afk, ...(o.afk as object) },
        endVote: { ...base.endVote, ...(o.endVote as object) },
      };
      return { ok: true, rules };
    },
    board: (id) => (id === TEST_BOARD.id ? TEST_BOARD : null),
  };
}
