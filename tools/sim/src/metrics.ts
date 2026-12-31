// Cell metrics from game records (stage3-design §5). Pure and order-independent: records are
// sorted by seed first, so a sharded run merges to the same numbers as a single run.
import { createTestRng } from "@game/engine";
import { GINI_ROUNDS, type GameRecord } from "./runner";

/** Percentiles by linear interpolation; every value to 1 decimal. */
export interface Dist {
  n: number;
  p10: number;
  p25: number;
  p50: number;
  p75: number;
  p90: number;
  max: number;
  mean: number;
}

export interface CellReport {
  preset: string;
  players: number;
  mix: string;
  games: number;
  finished: number;
  stalemates: { total: number; minutes: number; rounds: number; steps: number };
  stalemateRate: number;
  minutes: Dist;
  rounds: Dist;
  roundsWithin90: Dist;
  /** Over games: each game's mean turn length in seconds. */
  turnSec: Dist;
  /** Share of turns that ended by the turn-budget timeout. */
  turnBudgetTimeoutShare: number;
  /** Planned commands the turn clock cut off, by type, and their share of all turns. */
  turnCut: { share: number; by: Record<string, number> };
  firstSetRound: Dist & { never: number };
  bankruptcy: { k: number; share: number; minuteP50: number; roundP50: number }[];
  /** running: share of games still running at that minute; share: active seats in running games over all seats. */
  activeShareAt: { minute: number; share: number; running: number }[];
  /** Over every seat (out players hold 0); n = games that reached the round. */
  giniCash: { round: number; p50: number; n: number }[];
  giniNetWorth: { round: number; p50: number; n: number }[];
  seat: SeatStats;
  strategy: Record<string, { seats: number; wins: number; winRate: number }>;
  ops: {
    sent: number;
    rejected: number;
    rejectRate: number;
    rejectedBy: Record<string, number>;
    promptCaps: number;
    autoActions: Record<string, number>;
    afkStrikes: number;
    afkRemovals: number;
    offContract: number;
    deadEnds: number;
    failures: number;
  };
}

const r1 = (x: number): number => Math.round(x * 10) / 10;
const r4 = (x: number): number => Math.round(x * 10_000) / 10_000;

function quantile(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) return 0;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo);
}

export function dist(xs: readonly number[]): Dist {
  const s = [...xs].sort((a, b) => a - b);
  const mean = s.length ? s.reduce((a, b) => a + b, 0) / s.length : 0;
  return {
    n: s.length,
    p10: r1(quantile(s, 0.1)),
    p25: r1(quantile(s, 0.25)),
    p50: r1(quantile(s, 0.5)),
    p75: r1(quantile(s, 0.75)),
    p90: r1(quantile(s, 0.9)),
    max: r1(s.length ? s[s.length - 1]! : 0),
    mean: r1(mean),
  };
}

const p50 = (xs: readonly number[]): number => dist(xs).p50;

/** Sorted map with keys in ascending order (fixed JSON key order). */
function sortedRecord<T>(entries: Iterable<[string, T]>): Record<string, T> {
  return Object.fromEntries([...entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

function addTo(acc: Map<string, number>, rec: Record<string, number>): void {
  for (const [k, v] of Object.entries(rec)) acc.set(k, (acc.get(k) ?? 0) + v);
}

export interface SeatStats {
  winRate: number[];
  /** Max - min win rate over turn positions, pp. Biased up by noise at 12 positions. */
  spreadPp: number;
  /** Per-position noise (2 sigma at a fair share), pp. */
  noisePp: number;
  /** 95% bootstrap interval of spreadPp, and the bootstrap share of resamples under 5 pp. */
  spreadCi: [number, number];
  pSpreadUnder5: number;
  /** Mean win rate of the first third of positions minus the last third, pp, with 95% bootstrap interval. */
  thirdsPp: number;
  thirdsCi: [number, number];
}

const spreadOf = (counts: readonly number[], total: number): number => (total > 0 ? ((Math.max(...counts) - Math.min(...counts)) * 100) / total : 0);
function thirdsOf(counts: readonly number[], total: number): number {
  const k = Math.max(1, Math.floor(counts.length / 3));
  if (total === 0 || counts.length < 2) return 0;
  const a = counts.slice(0, k).reduce((x, y) => x + y, 0);
  const b = counts.slice(-k).reduce((x, y) => x + y, 0);
  return ((a - b) * 100) / (k * total);
}
const BOOT = 1000;

/** Win-rate spread over turn positions, in percentage points, its noise and bootstrap intervals (§5.7). */
export function seatSpread(wins: readonly number[], finished: number): SeatStats {
  const n = wins.length;
  const winRate = wins.map((w) => (finished > 0 ? r4(w / finished) : 0));
  const p = 1 / n;
  const noisePp = finished > 0 ? r1(100 * 2 * Math.sqrt((p * (1 - p)) / finished)) : 0;
  // Fixed-seed bootstrap over the finished games, so the report stays deterministic.
  const games: number[] = [];
  wins.forEach((w, pos) => {
    for (let i = 0; i < w; i++) games.push(pos);
  });
  const rng = createTestRng(0x5ea7);
  const sp: number[] = [];
  const th: number[] = [];
  if (games.length > 0) {
    for (let b = 0; b < BOOT; b++) {
      const c = Array.from({ length: n }, () => 0);
      for (let i = 0; i < games.length; i++) c[games[rng.int(games.length)]!]!++;
      sp.push(spreadOf(c, games.length));
      th.push(thirdsOf(c, games.length));
    }
  }
  sp.sort((a, b) => a - b);
  th.sort((a, b) => a - b);
  const ci = (xs: number[]): [number, number] => [r1(quantile(xs, 0.025)), r1(quantile(xs, 0.975))];
  return {
    winRate,
    spreadPp: r1(spreadOf(wins, finished)),
    noisePp,
    spreadCi: ci(sp),
    pSpreadUnder5: sp.length ? r4(sp.filter((x) => x < 5).length / sp.length) : 0,
    thirdsPp: r1(thirdsOf(wins, finished)),
    thirdsCi: ci(th),
  };
}

/** Minutes at which the active share is reported: 15, 30, ... 360. */
export const ACTIVE_MINUTES = Array.from({ length: 24 }, (_, i) => 15 * (i + 1));

/** One cell's report. All records must be of that cell. */
export function cellReport(records: readonly GameRecord[]): CellReport {
  const recs = [...records].sort((a, b) => a.seed - b.seed);
  const first = recs[0];
  if (!first) throw new Error("cellReport needs at least one record");
  const n = first.players;
  for (const r of recs) if (r.preset !== first.preset || r.players !== n || r.mix !== first.mix) throw new Error("cellReport got records of different cells");

  const finishedRecs = recs.filter((r) => r.ended);
  const finished = finishedRecs.length;
  const stal = { total: 0, minutes: 0, rounds: 0, steps: 0 };
  for (const r of recs) {
    if (!r.stalemate) continue;
    stal.total++;
    stal[r.stalemate]++;
  }

  const sets = recs.filter((r) => r.firstSetRound !== null).map((r) => r.firstSetRound!);
  const bankruptcy = Array.from({ length: n - 1 }, (_, i) => {
    const k = i + 1;
    const got = recs.filter((r) => r.bankruptAt.length >= k);
    return { k, share: r4(got.length / recs.length), minuteP50: p50(got.map((r) => r.bankruptAt[i]!.minute)), roundP50: p50(got.map((r) => r.bankruptAt[i]!.round)) };
  });
  // A finished game has no active seats after its last minute (its winner is not still playing).
  const activeShareAt = ACTIVE_MINUTES.map((minute) => {
    let active = 0;
    let running = 0;
    for (const r of recs) {
      if (r.ended && minute > r.minutes) continue;
      running++;
      active += n - r.bankruptAt.filter((b) => b.minute <= minute).length;
    }
    return { minute, share: r4(active / (recs.length * n)), running: r4(running / recs.length) };
  });
  // dist rounds to 1 decimal, too coarse for Gini: use a 3-decimal median here.
  const giniMedian = (pick: (r: GameRecord) => (number | null)[]) =>
    GINI_ROUNDS.map((round, i) => {
      const xs = recs.flatMap((r) => (pick(r)[i] === null ? [] : [pick(r)[i]!])).sort((a, b) => a - b);
      return { round, p50: Math.round(quantile(xs, 0.5) * 1000) / 1000, n: xs.length };
    });

  const wins = Array.from({ length: n }, () => 0);
  const strat = new Map<string, { seats: number; wins: number }>();
  for (const r of finishedRecs) {
    if (r.winnerPosition !== null) wins[r.winnerPosition]!++;
    for (const s of r.strategies) {
      const e = strat.get(s) ?? { seats: 0, wins: 0 };
      e.seats++;
      strat.set(s, e);
    }
    if (r.winnerStrategy) strat.get(r.winnerStrategy)!.wins++;
  }

  const rejectedBy = new Map<string, number>();
  const autoActions = new Map<string, number>();
  let sent = 0;
  let promptCaps = 0;
  let afkRemovals = 0;
  let afkStrikes = 0;
  let offContract = 0;
  let turns = 0;
  let budgetTimeouts = 0;
  const cutBy = new Map<string, number>();
  for (const r of recs) {
    sent += r.ops.sent;
    promptCaps += r.ops.promptCaps;
    afkRemovals += r.ops.afkRemovals;
    afkStrikes += r.ops.afkStrikes;
    addTo(cutBy, r.turnSec.cutBy);
    offContract += r.ops.offContract;
    addTo(rejectedBy, r.ops.rejected);
    addTo(autoActions, r.ops.autoActions);
    turns += r.turnSec.n;
    budgetTimeouts += r.turnSec.budgetTimeouts;
  }
  const rejected = [...rejectedBy.values()].reduce((a, b) => a + b, 0);

  return {
    preset: first.preset,
    players: n,
    mix: first.mix,
    games: recs.length,
    finished,
    stalemates: stal,
    stalemateRate: r4(stal.total / recs.length),
    minutes: dist(recs.map((r) => r.minutes)),
    rounds: dist(recs.map((r) => r.rounds)),
    roundsWithin90: dist(recs.map((r) => r.roundsAt90)),
    turnSec: dist(recs.filter((r) => r.turnSec.n > 0).map((r) => r.turnSec.sum / r.turnSec.n)),
    turnBudgetTimeoutShare: turns > 0 ? r4(budgetTimeouts / turns) : 0,
    turnCut: { share: turns > 0 ? r4([...cutBy.values()].reduce((a, b) => a + b, 0) / turns) : 0, by: sortedRecord(cutBy) },
    firstSetRound: { ...dist(sets), never: recs.length - sets.length },
    bankruptcy,
    activeShareAt,
    giniCash: giniMedian((r) => r.giniCash),
    giniNetWorth: giniMedian((r) => r.giniNetWorth),
    seat: seatSpread(wins, finished),
    strategy: sortedRecord([...strat].map(([k, v]) => [k, { seats: v.seats, wins: v.wins, winRate: v.seats > 0 ? r4(v.wins / v.seats) : 0 }])),
    ops: {
      sent,
      rejected,
      rejectRate: sent > 0 ? r4(rejected / sent) : 0,
      rejectedBy: sortedRecord(rejectedBy),
      promptCaps,
      autoActions: sortedRecord(autoActions),
      afkStrikes,
      afkRemovals,
      offContract,
      deadEnds: recs.filter((r) => r.failure?.startsWith("dead end")).length,
      failures: recs.filter((r) => r.failure !== null).length,
    },
  };
}
