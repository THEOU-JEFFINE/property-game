// Rules presets (plan §5.4). Every number is provisional; Stage 3 tunes them.
import type { BoardDef, HouseRules, RulesChoice, RulesOverrides, TimerRules } from "@game/engine";
import { HouseRules as HouseRulesSchema } from "@game/protocol";

export interface PresetDef {
  id: string;
  label: string;
  /** Player counts "auto" picks this preset for. */
  players: readonly [min: number, max: number];
  board: string;
  /** startingCash = board startingCash x this, rounded to 10. */
  cashMultiplier: number;
  /** Building stock; board default when absent. */
  stock?: { small: number; large: number };
  timers: TimerRules;
  boostDie: boolean;
  bankBankruptcy: HouseRules["bankBankruptcy"];
}

const RELAXED: TimerRules = {
  rollMs: 30_000,
  decideMs: 30_000,
  auctionMs: 15_000,
  auctionExtendMs: 3_000,
  auctionMaxMs: 45_000,
  raiseFundsMs: 120_000,
  tradeTtlMs: 180_000,
  turnBudgetMs: 90_000,
};
const DEFAULT: TimerRules = {
  rollMs: 20_000,
  decideMs: 20_000,
  auctionMs: 12_000,
  auctionExtendMs: 3_000,
  auctionMaxMs: 36_000,
  raiseFundsMs: 90_000,
  tradeTtlMs: 150_000,
  turnBudgetMs: 60_000,
};
/** Plan §5.4, 10-12 players. */
const STRICT: TimerRules = {
  rollMs: 15_000,
  decideMs: 15_000,
  auctionMs: 10_000,
  auctionExtendMs: 3_000,
  auctionMaxMs: 30_000,
  raiseFundsMs: 60_000,
  tradeTtlMs: 120_000,
  turnBudgetMs: 45_000,
};

export const PRESETS: readonly PresetDef[] = [
  { id: "classic", label: "Classic (2-6)", players: [2, 6], board: "classic40", cashMultiplier: 1, timers: RELAXED, boostDie: false, bankBankruptcy: "auctionAll" },
  // The 48-space board arrives in Stage 3; until then 7-9 players use classic40 with more cash and stock.
  { id: "mid", label: "Mid table (7-9)", players: [7, 9], board: "classic40", cashMultiplier: 1.2, stock: { small: 40, large: 15 }, timers: DEFAULT, boostDie: false, bankBankruptcy: "auctionAll" },
  { id: "party12", label: "Party 12 (10-12)", players: [10, 12], board: "party60", cashMultiplier: 1, timers: STRICT, boostDie: true, bankBankruptcy: "returnUnowned" },
];

export const AUTO_PRESET = "auto";

/** classic for 2-6 (and fewer), mid for 7-9, party12 for 10-12. */
export function presetForPlayerCount(n: number): PresetDef {
  return PRESETS.find((p) => n >= p.players[0] && n <= p.players[1]) ?? (n > 12 ? PRESETS[2]! : PRESETS[0]!);
}

export function presetRules(p: PresetDef, board: BoardDef): HouseRules {
  return {
    board: board.id,
    startingCash: Math.round((board.economy.startingCash * p.cashMultiplier) / 10) * 10,
    salary: board.economy.salary,
    stock: p.stock ? { ...p.stock } : { ...board.stock },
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
    boostDie: p.boostDie,
    tripleDoublesToCell: true,
    multiCreditorSplit: "seatOrder",
    bankBankruptcy: p.bankBankruptcy,
    privateTrades: false,
    end: { mode: "lastStanding" },
    endVote: { threshold: "majorityConnectedHumans" },
    timers: { ...p.timers },
    afk: { maxStrikes: 3, reconnectMs: 180_000, noHumansSuspendMs: 600_000 },
  };
}

/** Drop undefined values; the result only has keys that were set. */
const defined = <T extends object>(o: T | undefined): { [K in keyof T]?: Exclude<T[K], undefined> } =>
  Object.fromEntries(Object.entries(o ?? {}).filter(([, v]) => v !== undefined)) as { [K in keyof T]?: Exclude<T[K], undefined> };

/**
 * Overrides: plain fields replace; stock, timers, afk and endVote merge one level; end
 * replaces whole. A board override without startingCash/salary/stock takes those from the
 * new board (scaled like the preset).
 */
export function applyOverrides(rules: HouseRules, o: RulesOverrides | undefined, preset: PresetDef, boards: (id: string) => BoardDef | null): HouseRules | string {
  if (!o) return rules;
  let base = rules;
  if (o.board !== undefined && o.board !== rules.board) {
    const b = boards(o.board);
    if (!b) return `unknown board ${o.board}`;
    const { stock: _drop, ...noStock } = preset;
    base = { ...presetRules(noStock, b), ...pickRuleFlags(rules) };
  }
  const { stock, timers, afk, endVote, ...flat } = o;
  return {
    ...base,
    ...(defined(flat) as Partial<HouseRules>),
    stock: { ...base.stock, ...defined(stock) },
    timers: { ...base.timers, ...defined(timers) },
    afk: { ...base.afk, ...defined(afk) },
    endVote: { ...base.endVote, ...defined(endVote) },
  };
}

/** Everything except board economics, carried over when the board changes. */
function pickRuleFlags(r: HouseRules): Partial<HouseRules> {
  const { board: _b, startingCash: _c, salary: _s, stock: _st, ...rest } = r;
  return rest;
}

export type ResolveResult = { ok: true; rules: HouseRules } | { ok: false; msg: string };

/** The engine's ContentPort.resolveRules. Output is validated with the protocol schema. */
export function resolveRules(choice: RulesChoice, playerCount: number, boards: (id: string) => BoardDef | null): ResolveResult {
  const preset = choice.preset === AUTO_PRESET ? presetForPlayerCount(playerCount) : PRESETS.find((p) => p.id === choice.preset);
  if (!preset) return { ok: false, msg: `unknown preset ${choice.preset}` };
  const board = boards(preset.board);
  if (!board) return { ok: false, msg: `unknown board ${preset.board}` };
  const merged = applyOverrides(presetRules(preset, board), choice.overrides, preset, boards);
  if (typeof merged === "string") return { ok: false, msg: merged };
  const parsed = HouseRulesSchema.safeParse(merged);
  if (!parsed.success) return { ok: false, msg: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ").slice(0, 200) };
  return { ok: true, rules: merged };
}
