// Bot API (docs/stage3-design.md §2). Frozen contract for the Stage 3 builders: change it only
// through the design author. Bots are for tools/sim and tests only (product decision D2): they
// never play a seat in a real game, and the server and web app may not import this package.
import type { Command, GameState, PlayerId } from "@game/engine";

export const STRATEGY_IDS = ["greedy", "setCompleter", "trader", "random", "conservative"] as const;
export type StrategyId = (typeof STRATEGY_IDS)[number];

/**
 * Why the runner asks a bot to act. One prompt per bot at a time, picked by promptFor in this
 * priority: debt, mortgageTransfer, auction, trade, turn, offTurn.
 */
export type PromptKind = "debt" | "mortgageTransfer" | "auction" | "trade" | "turn" | "offTurn";

export interface Prompt {
  kind: PromptKind;
  /**
   * Stable id of this occasion, e.g. "turn:<stepId>", "auction:<id>:<high>", "trade:<id>:<rev>".
   * The runner asks again only while the key is the same and the bot keeps acting; once the bot
   * returns null (or hits the per-prompt cap) the key is done and is not asked again.
   */
  key: string;
}

/** Plain JSON. Bots keep their memory here, never in module state. */
export type JsonValue = null | boolean | number | string | readonly JsonValue[] | { readonly [k: string]: JsonValue };
export type BotMemo = { readonly [k: string]: JsonValue };

export interface BotInput {
  me: PlayerId;
  /** projectFor(serverState, me). The bot never sees more than a human in that seat would. */
  view: GameState;
  /**
   * legalActions(serverState, me, now) without Host* commands and VoteEndGame (bots never send
   * those). Each entry is accepted if sent as is at `now`.
   */
  legal: readonly Command[];
  /** Room time in ms (the sim's clock). */
  now: number;
  prompt: Prompt;
  /** Commands this bot already had accepted under this prompt key (0 on the first ask). */
  step: number;
  /** uint32. The bot's only source of randomness: createTestRng(seed) if it needs draws. */
  seed: number;
  /** What this bot returned as memo last time, in this game (null at first). */
  memo: BotMemo | null;
}

/**
 * cmd null = nothing to do for this prompt. A non-null cmd must be one of `legal` (deep-equal),
 * or a ProposeTrade / CounterTrade the bot built itself, or a PlaceBid on the open auction with
 * an amount at or above the legal PlaceBid amount. The runner counts anything decide rejects.
 */
export interface BotDecision {
  cmd: Command | null;
  /** Replaces the stored memo when present. */
  memo?: BotMemo | undefined;
}

/**
 * A strategy. decide must be pure and deterministic: the same input gives the same output,
 * with no clock, no Math.random, no I/O and no state kept between calls (use memo).
 */
export interface Bot {
  readonly id: StrategyId;
  decide(input: BotInput): BotDecision;
}
