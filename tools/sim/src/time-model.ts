// Human-time model (stage3-design §4.4): seconds per action, a per-turn overhead and jitter.
// Plain data so Stage 4 telemetry can replace it.
import { canonicalJson, fnv1a64, type CommandType } from "@game/engine";

export interface TimeModel {
  id: string;
  /** Seconds for the first command under a prompt key, and for each further one (default: same). */
  seconds: Partial<Record<CommandType, { first: number; more?: number }>>;
  /**
   * On the player's own turn, when it differs from `seconds`. A trade proposed on your own
   * turn was planned while the others played, so sending it is quicker than drafting one.
   */
  ownTurnSeconds: Partial<Record<CommandType, number>>;
  /** Roll from the holding cell (cellDecision) when it differs from a plain Roll. */
  cellRollSeconds: number;
  /** Added once per turn, to the first command of the turn in awaitRoll (table talk). */
  turnOverheadSeconds: number;
  /** Per think time: x uniform in [lo, hi]. */
  jitter: readonly [number, number];
  /** Per seat, once per game: x uniform in [lo, hi]. */
  seatPace: readonly [number, number];
  /** Used for a command type not in the table. */
  defaultSeconds: number;
}

export const TIME_MODEL: TimeModel = {
  id: "human-v2",
  seconds: {
    Roll: { first: 4 },
    PayCellFine: { first: 4 },
    UseReleasePass: { first: 4 },
    ChooseShuttle: { first: 5 },
    Buy: { first: 6 },
    Decline: { first: 6 },
    PlaceBid: { first: 2.5 },
    PassAuction: { first: 2 },
    Build: { first: 8, more: 2.5 },
    SellBuilding: { first: 5, more: 2 },
    Mortgage: { first: 5, more: 2 },
    Unmortgage: { first: 5, more: 2 },
    ProposeTrade: { first: 30, more: 30 },
    CounterTrade: { first: 20 },
    AcceptTrade: { first: 8 },
    RejectTrade: { first: 8 },
    WithdrawTrade: { first: 3 },
    EndTurn: { first: 2, more: 2 },
    ResolveMortgageTransfer: { first: 8 },
    DeclareBankruptcy: { first: 10 },
  },
  ownTurnSeconds: { ProposeTrade: 12 },
  cellRollSeconds: 4,
  turnOverheadSeconds: 6,
  jitter: [0.7, 1.3],
  seatPace: [0.85, 1.15],
  defaultSeconds: 5,
};

export const timeModelHash = (m: TimeModel = TIME_MODEL): string => fnv1a64(canonicalJson(m));

/** Base seconds before jitter. step = commands already accepted under this prompt key. */
export function baseSeconds(m: TimeModel, cmd: CommandType, step: number, opts: { inCell?: boolean; turnOverhead?: boolean; ownTurn?: boolean } = {}): number {
  const row = m.seconds[cmd];
  const own = opts.ownTurn ? m.ownTurnSeconds[cmd] : undefined;
  let s = opts.inCell && cmd === "Roll" ? m.cellRollSeconds : own !== undefined ? own : row ? (step > 0 ? (row.more ?? row.first) : row.first) : m.defaultSeconds;
  if (opts.turnOverhead) s += m.turnOverheadSeconds;
  return s;
}

/** Uniform draw in [lo, hi] from an integer rng (1e6 steps). */
export const uniform = (int: (n: number) => number, [lo, hi]: readonly [number, number]): number => lo + ((hi - lo) * int(1_000_001)) / 1_000_000;
