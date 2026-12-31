// The five strategies (docs/stage3-design.md §3). The sim calls only createBot(id).
import { PARAMS } from "./params";
import { policyBot } from "./policy";
import { randomBot } from "./random";
import type { Bot, StrategyId } from "./types";

const BOTS: Record<StrategyId, Bot> = {
  greedy: policyBot("greedy", PARAMS.greedy),
  setCompleter: policyBot("setCompleter", PARAMS.setCompleter),
  trader: policyBot("trader", PARAMS.trader),
  conservative: policyBot("conservative", PARAMS.conservative),
  random: randomBot,
};

/** The bot for a strategy id. Bots are stateless values; one instance can play every seat. */
export function createBot(id: StrategyId): Bot {
  const b = BOTS[id];
  if (!b) throw new Error(`unknown strategy ${String(id)}`);
  return b;
}
