// The 10k-game invariant run (docs/stage2-design.md §11.4): the engine's shared random-play
// driver and invariant checker, on the real party60 board with the party12 preset.
import { contentPort } from "@game/content";
import type { CommandType, ContentPort, GameEvent, RulesChoice } from "@game/engine";
import * as testing from "@game/engine/testing";

/** Random-policy settings for the driver. */
export interface Profile {
  weights?: Partial<testing.DriverWeights> | undefined;
  typeWeights?: Partial<Record<CommandType, number>> | undefined;
  maxStepMs?: number | undefined;
}

/**
 * mixed (default): every feature, with turns mostly played in time so debts and trades matter.
 * churn: the engine's DEFAULT_WEIGHTS (design note §11.3); AFK removals and kicks end most games.
 * economy: no kicks or connection changes; games end by bankruptcy.
 */
export const PROFILES: Record<"mixed" | "churn" | "economy", Profile> = {
  mixed: {
    maxStepMs: 300,
    weights: { timeout: 30, kick: 0.3, host: 3, connection: 2 },
    typeWeights: { Build: 5, AcceptTrade: 3, DeclareBankruptcy: 0.01 },
  },
  churn: {},
  economy: {
    maxStepMs: 300,
    weights: { timeout: 30, kick: 0, host: 2, connection: 0 },
    typeWeights: { Build: 5, AcceptTrade: 3, DeclareBankruptcy: 0.005 },
  },
};
export type ProfileName = keyof typeof PROFILES;

export interface InvariantRunOpts {
  games: number;
  /** Random-policy profile (default mixed). */
  profile?: ProfileName | undefined;
  players: number;
  /** Game i uses seed + i. */
  seed: number;
  /** Step cap per game (default 50 000; random games end long before that). */
  maxSteps?: number | undefined;
  /** Round cap per game (0 or unset = none). */
  maxRounds?: number | undefined;
  rulesChoice?: RulesChoice | undefined;
  content?: ContentPort | undefined;
  /** Re-check a sampled legal command every this many steps (default 3). */
  legalEvery?: number | undefined;
  /** Check every viewer's projection and the JSON round trip every this many steps (default 5). */
  viewsEvery?: number | undefined;
  /**
   * Every this many seeds (seed % n === 0) the game runs with privateTrades on and the
   * convergence oracle, so redaction is checked too (default 20; 0 = never).
   */
  privateEvery?: number | undefined;
  /** Called after each game. */
  onGame?: ((g: GameReport) => void) | undefined;
}

/** Features a game went through, so the report shows the random policy reaches them. */
export const FEATURES = [
  "trade",
  "auction",
  "debt",
  "bankruptcy",
  "kick",
  "reconnectRemoval",
  "hostPause",
  "noHumansPause",
  "endVote",
  "mortgageTransfer",
  "shortageBreak",
  "timeout",
] as const;
export type Feature = (typeof FEATURES)[number];

export interface GameReport {
  seed: number;
  /** Ran with privateTrades and the convergence oracle. */
  private: boolean;
  steps: number;
  rounds: number;
  ended: boolean;
  reason: string | null;
  capped: "steps" | "rounds" | null;
  /** True when the driver found no possible move (also counted as a failure). */
  deadEnd: boolean;
  features: Feature[];
  /** First invariant violation or thrown error, if any. */
  failure: string | null;
}

export interface InvariantRunReport {
  games: number;
  /** Games run with privateTrades and the convergence oracle. */
  privateGames: number;
  ended: number;
  failures: { seed: number; failure: string }[];
  deadEnds: number;
  /** Seeds of games that hit the step or round cap (stalemates), reported apart from failures. */
  capped: number[];
  steps: number;
  endReasons: Record<string, number>;
  medianRounds: number;
  medianRoundsEnded: number;
  medianSteps: number;
  /** Number of games that went through each feature at least once. */
  features: Record<Feature, number>;
}

export const PARTY12: RulesChoice = { preset: "party12" };
export const DEFAULT_MAX_STEPS = 50_000;
export const DEFAULT_PRIVATE_EVERY = 20;
export const PRIVATE_VIEWS_EVERY = 25;

function featuresOf(events: readonly GameEvent[], seen: Set<Feature>, timeout: boolean): void {
  if (timeout) seen.add("timeout");
  for (const ev of events) {
    if (ev.e === "TradeExecuted") seen.add("trade");
    else if (ev.e === "AuctionEnded") seen.add("auction");
    else if (ev.e === "DebtOpened") seen.add("debt");
    else if (ev.e === "PlayerBankrupt") seen.add("bankruptcy");
    else if (ev.e === "PlayerRemoved") seen.add(ev.reason === "kicked" ? "kick" : "reconnectRemoval");
    else if (ev.e === "GamePaused") seen.add(ev.reason === "host" ? "hostPause" : "noHumansPause");
    else if (ev.e === "EndVoteChanged") seen.add("endVote");
    else if (ev.e === "MortgageTransferOpened") seen.add("mortgageTransfer");
    else if (ev.e === "BuildingChanged" && ev.reason === "shortageBreak") seen.add("shortageBreak");
  }
}

class InvariantError extends Error {}

/** Plays one checked game. A violation stops the game and is returned as the failure. */
export function runOne(seed: number, o: Omit<InvariantRunOpts, "games" | "seed" | "onGame">): GameReport {
  const content = o.content ?? contentPort;
  const every = o.privateEvery ?? DEFAULT_PRIVATE_EVERY;
  const priv = every > 0 && seed % every === 0;
  // Private games fold every viewer's events every step, but hash the views only every
  // PRIVATE_VIEWS_EVERY steps (and at gameOver): 13 viewers make each hash pass costly.
  const viewsEvery = o.viewsEvery ?? 5;
  const chk = new testing.InvariantChecker({
    content,
    seed,
    legalEvery: o.legalEvery ?? 3,
    viewsEvery: priv ? Math.max(viewsEvery, PRIVATE_VIEWS_EVERY) : viewsEvery,
    converge: priv,
    convergeEvery: PRIVATE_VIEWS_EVERY,
  });
  const choice = o.rulesChoice ?? PARTY12;
  const rulesChoice: RulesChoice = priv ? { ...choice, overrides: { ...choice.overrides, privateTrades: true } } : choice;
  const seen = new Set<Feature>();
  let steps = 0;
  let rounds = 0;
  const base = { seed, private: priv, ended: false, reason: null, capped: null };
  try {
    const r = testing.runRandomGame(
      {
        content,
        rulesChoice,
        players: o.players,
        seed,
        maxSteps: o.maxSteps ?? DEFAULT_MAX_STEPS,
        maxRounds: o.maxRounds,
        ...PROFILES[o.profile ?? "mixed"],
      },
      (state, step) => {
        steps++;
        rounds = state.turn.round;
        if (step.result.ok) featuresOf(step.result.events, seen, step.input.cmd.type === "Timeout");
        const bad = chk.check(state, step);
        if (bad.length > 0) throw new InvariantError(`step ${steps} ${step.input.actor} ${JSON.stringify(step.input.cmd)}: ${bad.join("; ")}`);
      },
    );
    const phase = r.state.phase;
    const features = FEATURES.filter((f) => seen.has(f));
    return { seed, private: priv, steps: r.steps, rounds: r.rounds, ended: r.ended, reason: phase.t === "gameOver" ? phase.reason : null, capped: r.capped, deadEnd: false, features, failure: null };
  } catch (err) {
    const deadEnd = err instanceof testing.DeadEndError;
    const failure = err instanceof InvariantError || deadEnd ? err.message : `threw at step ${steps}: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`;
    return { ...base, steps, rounds, deadEnd, features: FEATURES.filter((f) => seen.has(f)), failure };
  }
}

const median = (xs: readonly number[]): number => {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 === 1 ? s[m]! : Math.round((s[m - 1]! + s[m]!) / 2);
};

export function runInvariantGames(o: InvariantRunOpts): InvariantRunReport {
  const features = Object.fromEntries(FEATURES.map((f) => [f, 0])) as Record<Feature, number>;
  const rep: InvariantRunReport = { games: 0, privateGames: 0, ended: 0, failures: [], deadEnds: 0, capped: [], steps: 0, endReasons: {}, medianRounds: 0, medianRoundsEnded: 0, medianSteps: 0, features };
  const rounds: number[] = [];
  const roundsEnded: number[] = [];
  const steps: number[] = [];
  for (let i = 0; i < o.games; i++) {
    const g = runOne(o.seed + i, o);
    rep.games++;
    if (g.private) rep.privateGames++;
    rep.steps += g.steps;
    rounds.push(g.rounds);
    steps.push(g.steps);
    for (const f of g.features) features[f]++;
    if (g.deadEnd) rep.deadEnds++;
    if (g.failure) rep.failures.push({ seed: g.seed, failure: g.failure });
    else if (g.ended) {
      rep.ended++;
      roundsEnded.push(g.rounds);
      if (g.reason) rep.endReasons[g.reason] = (rep.endReasons[g.reason] ?? 0) + 1;
    } else rep.capped.push(g.seed);
    o.onGame?.(g);
  }
  rep.medianRounds = median(rounds);
  rep.medianRoundsEnded = median(roundsEnded);
  rep.medianSteps = median(steps);
  return rep;
}
