// zod for HouseRules, RulesOverrides and RulesChoice. @game/content validates presets and
// resolved rules with HouseRules; HostSetRules carries RulesOverrides.
import type { HouseRules as EngineHouseRules, RulesChoice as EngineRulesChoice, RulesOverrides as EngineRulesOverrides } from "@game/engine";
import { z } from "zod";
import { Money } from "./board";
import { type Mutual } from "./tie";

const Ms = (min: number, max: number) => z.number().int().min(min).max(max);
const Count = (max: number) => z.number().int().min(0).max(max);

export const EndRule = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("lastStanding") }),
  z.object({ mode: z.literal("rounds"), maxRounds: z.number().int().min(1).max(500) }),
  z.object({ mode: z.literal("timed"), minutes: z.number().int().min(5).max(1440) }),
  z.object({ mode: z.literal("netWorthTarget"), target: Money }),
  z.object({ mode: z.literal("roundsOrTimed"), maxRounds: z.number().int().min(1).max(500), minutes: z.number().int().min(5).max(1440) }),
]);

const timerShape = {
  rollMs: Ms(1_000, 600_000),
  decideMs: Ms(1_000, 600_000),
  auctionMs: Ms(1_000, 600_000),
  auctionExtendMs: Ms(0, 60_000),
  auctionMaxMs: Ms(1_000, 3_600_000),
  raiseFundsMs: Ms(1_000, 3_600_000),
  tradeTtlMs: Ms(1_000, 3_600_000),
  turnBudgetMs: Ms(1_000, 3_600_000),
};
const afkShape = {
  maxStrikes: z.number().int().min(1).max(20),
  /** Plan: host-settable 1-10 min. */
  reconnectMs: Ms(60_000, 600_000),
  noHumansSuspendMs: Ms(60_000, 86_400_000),
};
const stockShape = { small: Count(500), large: Count(200) };
const endVoteShape = { threshold: z.enum(["majorityConnectedHumans", "allConnectedHumans"]) };

const ruleFields = {
  board: z.string().regex(/^[a-z0-9-]{1,32}$/),
  startingCash: Money,
  salary: Money,
  doubleSalaryOnExactLanding: z.boolean(),
  auctionOnDecline: z.boolean(),
  auctionMinIncrement: z.number().int().min(1).max(10_000),
  evenBuilding: z.boolean(),
  unimprovedSetMultiplier: z.number().int().min(1).max(5),
  mortgageInterestPct: z.number().int().min(0).max(100),
  rentWhileDetained: z.boolean(),
  cellFine: Money,
  maxCellTurns: z.number().int().min(1).max(10),
  jackpot: z.enum(["off", "taxesAndFines", "taxesFinesAndFixed"]),
  boostDie: z.boolean(),
  tripleDoublesToCell: z.boolean(),
  multiCreditorSplit: z.enum(["seatOrder", "proRata"]),
  bankBankruptcy: z.enum(["auctionAll", "returnUnowned"]),
  privateTrades: z.boolean(),
  end: EndRule,
};

export const HouseRules = z
  .object({
    ...ruleFields,
    stock: z.object(stockShape),
    endVote: z.object(endVoteShape),
    timers: z.object(timerShape),
    afk: z.object(afkShape),
  })
  .refine((r) => r.timers.auctionMaxMs >= r.timers.auctionMs, { message: "auctionMaxMs must be >= auctionMs", path: ["timers", "auctionMaxMs"] });
export type HouseRules = z.infer<typeof HouseRules>;

export const RulesOverrides = z
  .object({
    ...ruleFields,
    stock: z.object(stockShape).partial(),
    endVote: z.object(endVoteShape).partial(),
    timers: z.object(timerShape).partial(),
    afk: z.object(afkShape).partial(),
  })
  .partial();
export type RulesOverrides = z.infer<typeof RulesOverrides>;

export const PresetName = z.string().regex(/^[a-z0-9-]{1,32}$/);
export const RulesChoice = z.object({ preset: PresetName, overrides: RulesOverrides.optional() });
export type RulesChoice = z.infer<typeof RulesChoice>;

const rulesTie: Mutual<HouseRules, EngineHouseRules> = true;
const overridesTie: Mutual<RulesOverrides, EngineRulesOverrides> = true;
const choiceTie: Mutual<RulesChoice, EngineRulesChoice> = true;
void rulesTie;
void overridesTie;
void choiceTie;
