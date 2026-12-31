// Bot mixes (stage3-design §3.7). Game g uses permutation number (g mod L!) of the mix (length
// L), and seat s plays perm[s mod L]. Over L! games every strategy sits in every seat equally
// often (D1), and at fewer seats than L every pairing of strategies meets equally often.
import { STRATEGY_IDS, type StrategyId } from "@game/bots";

export const MIXES: Readonly<Record<string, readonly StrategyId[]>> = {
  greedy: ["greedy"],
  setCompleter: ["setCompleter"],
  trader: ["trader"],
  random: ["random"],
  conservative: ["conservative"],
  /** The gate mix: four styles of plausible human play (D2). */
  table: ["greedy", "setCompleter", "trader", "conservative"],
  all5: [...STRATEGY_IDS],
};
export const MIX_IDS = ["greedy", "setCompleter", "trader", "random", "conservative", "table", "all5"] as const;
export const GATE_MIX = "table";

const factorial = (n: number): number => (n <= 1 ? 1 : n * factorial(n - 1));

/** Permutation number k (0 <= k < n!) of xs, in lexicographic order. */
export function permutation<T>(xs: readonly T[], k: number): T[] {
  const pool = [...xs];
  const out: T[] = [];
  let r = k % factorial(pool.length);
  for (let n = pool.length; n > 0; n--) {
    const f = factorial(n - 1);
    const i = Math.floor(r / f);
    r %= f;
    out.push(pool.splice(i, 1)[0]!);
  }
  return out;
}

export function strategyFor(mix: string, seat: number, seed: number): StrategyId {
  const m = MIXES[mix];
  if (!m) throw new Error(`unknown mix ${mix}`);
  const perm = permutation(m, (seed >>> 0) % factorial(m.length));
  return perm[seat % m.length]!;
}
