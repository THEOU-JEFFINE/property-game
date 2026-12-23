// Stage 1 toy engine types. The API shape matches plan §5.1; the game itself is a
// stand-in (dice counter, turn timer, private hand, two-seat trades).

export type Seat = number;
export type Viewer = Seat | "spectator";

export interface ToyConfig {
  gameId: string;
  /** Turn timer length. */
  turnMs: number;
  /** Most seats the lobby accepts (1..12). */
  maxSeats: number;
  /** Players needed before the host may start. */
  minPlayers: number;
}

export interface SeatState {
  seat: Seat;
  name: string;
  connected: boolean;
  /** Public counter: dice totals plus trade transfers. Never negative. */
  score: number;
  /** Public number of private cards held. */
  handSize: number;
}

export type TradeStatus = "open" | "accepted" | "rejected" | "withdrawn" | "void";

/** Trade stand-in: `from` gives `offer` score points and receives `ask` points. */
export interface Trade {
  id: string;
  revision: number;
  from: Seat;
  to: Seat;
  offer: number;
  ask: number;
}

export interface TurnTimer {
  timerToken: string;
  /** Wall-clock ms (room clock). Shifted by GameResumed and TimersRebased. */
  dueAt: number;
}

export type PauseReason = "host" | "noHumans";

export interface GameState {
  gameId: string;
  engineVersion: number;
  config: { turnMs: number; maxSeats: number; minPlayers: number };
  phase: "lobby" | "playing";
  hostSeat: Seat;
  /** Index = seat number. */
  seats: SeatState[];
  /**
   * PRIVATE card values, keyed by seat as a string. The server state has an entry for
   * every seat that has drawn; projectFor keeps only the viewer's own entry.
   */
  hands: Record<string, number[]>;
  round: number;
  activeSeat: Seat;
  /** Scoped precondition for Roll and EndTurn. Changes on every turn step. */
  stepId: number;
  rolled: boolean;
  lastRoll: { seat: Seat; dice: [number, number] } | null;
  timer: TurnTimer | null;
  pause: { reason: PauseReason; since: number } | null;
  /** Open trades only; resolved trades are removed. */
  trades: Record<string, Trade>;
  nextTradeNo: number;
  nextTimerNo: number;
}

/** Server-only state. Never sent, never in GameState. */
export interface ServerSecret {
  /** Pre-drawn card values; Draw pops the last one. */
  deck: number[];
}

// ---------- commands ----------

export type Command =
  | { type: "Start" }
  | { type: "Roll"; stepId: number }
  | { type: "EndTurn"; stepId: number }
  | { type: "Draw" }
  | { type: "ProposeTrade"; to: Seat; offer: number; ask: number }
  | { type: "AcceptTrade"; tradeId: string; revision: number }
  | { type: "RejectTrade"; tradeId: string }
  | { type: "WithdrawTrade"; tradeId: string }
  | { type: "Pause" }
  | { type: "Resume" };

export type SystemCommand =
  | { type: "AddPlayer"; name: string }
  | { type: "Timeout"; timerToken: string }
  | { type: "PlayerConnection"; seat: Seat; connected: boolean }
  | { type: "RebaseTimers"; deltaMs: number }
  | { type: "Suspend" }
  | { type: "Unsuspend" };

export type DecideInput = { actor: Seat; cmd: Command } | { actor: "system"; cmd: SystemCommand };

// ---------- events ----------

export type GameEvent =
  | { e: "PlayerJoined"; seat: Seat; name: string }
  | { e: "GameStarted"; seats: number }
  | { e: "TurnStarted"; seat: Seat; round: number; stepId: number }
  | { e: "TimerArmed"; timerToken: string; dueAt: number }
  | { e: "Rolled"; seat: Seat; dice: [number, number]; total: number; throwSeed: number; stepId: number }
  | { e: "TurnEnded"; seat: Seat; reason: "manual" | "timeout" }
  /** card is null in the copy sent to anyone but the owner. */
  | { e: "CardDrawn"; seat: Seat; card: number | null }
  | { e: "TradeProposed"; trade: Trade }
  | { e: "TradeResolved"; tradeId: string; status: Exclude<TradeStatus, "open"> }
  | { e: "ScoreChanged"; seat: Seat; delta: number; reason: "trade" }
  | { e: "ConnectionChanged"; seat: Seat; connected: boolean }
  | { e: "GamePaused"; reason: PauseReason; at: number }
  | { e: "GameResumed"; deltaMs: number }
  | { e: "TimersRebased"; deltaMs: number };

export type RuleErrorCode =
  | "NOT_SEATED"
  | "NOT_HOST"
  | "NOT_YOUR_TURN"
  | "ILLEGAL_PHASE"
  | "STALE"
  | "PAUSED"
  | "LIMIT_REACHED"
  | "INVALID_TRADE"
  | "INSUFFICIENT_FUNDS";

export interface RuleError {
  code: RuleErrorCode;
  msg: string;
}

export type DecideResult = { ok: true; events: GameEvent[]; secret: ServerSecret } | { ok: false; error: RuleError };
