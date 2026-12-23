import { rollDie, type Rng } from "./rng";
import type {
  Command,
  DecideInput,
  DecideResult,
  GameEvent,
  GameState,
  RuleError,
  RuleErrorCode,
  Seat,
  ServerSecret,
  SystemCommand,
  ToyConfig,
  Trade,
  TurnTimer,
  Viewer,
} from "./types";

/** Bumped when evolve or event shapes change. Stage 0 was 0. */
export const ENGINE_VERSION = 1;

export const MAX_SEATS = 12;
export const HAND_LIMIT = 5;
export const DECK_REFILL = 20;
export const MAX_OPEN_TRADES_PER_SEAT = 10;
export const MAX_TRADE_AMOUNT = 1000;
/** ev carries a hash every this many seqs, and on every TurnStarted. */
export const HASH_EVERY = 25;

export const DEFAULT_CONFIG: Omit<ToyConfig, "gameId"> = { turnMs: 30_000, maxSeats: MAX_SEATS, minPlayers: 1 };

export interface DecideCtx {
  /** Room wall-clock ms, never decreasing within a room. */
  now: number;
  rng: Rng;
}

const isInt = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n);

export function initialState(config: ToyConfig): GameState {
  const { gameId, turnMs, maxSeats, minPlayers } = config;
  if (!gameId) throw new Error("gameId required");
  if (!isInt(turnMs) || turnMs < 1000) throw new Error("turnMs must be an integer >= 1000");
  if (!isInt(maxSeats) || maxSeats < 1 || maxSeats > MAX_SEATS) throw new Error(`maxSeats must be 1..${MAX_SEATS}`);
  if (!isInt(minPlayers) || minPlayers < 1 || minPlayers > maxSeats) throw new Error("minPlayers must be 1..maxSeats");
  return {
    gameId,
    engineVersion: ENGINE_VERSION,
    config: { turnMs, maxSeats, minPlayers },
    phase: "lobby",
    hostSeat: 0,
    seats: [],
    hands: {},
    round: 0,
    activeSeat: 0,
    stepId: 0,
    rolled: false,
    lastRoll: null,
    timer: null,
    pause: null,
    trades: {},
    nextTradeNo: 1,
    nextTimerNo: 1,
  };
}

export const initialSecret = (): ServerSecret => ({ deck: [] });

// ---------- decide ----------

const fail = (code: RuleErrorCode, msg: string): DecideResult => ({ ok: false, error: { code, msg } satisfies RuleError });
const okEvents = (events: GameEvent[], secret: ServerSecret): DecideResult => ({ ok: true, events, secret });

function armTimer(state: GameState, now: number): GameEvent {
  return { e: "TimerArmed", timerToken: `t${state.nextTimerNo}`, dueAt: now + state.config.turnMs };
}

function endTurnEvents(state: GameState, reason: "manual" | "timeout", now: number): GameEvent[] {
  const n = state.seats.length;
  const next = (state.activeSeat + 1) % n;
  const round = next === 0 ? state.round + 1 : state.round;
  return [
    { e: "TurnEnded", seat: state.activeSeat, reason },
    { e: "TurnStarted", seat: next, round, stepId: state.stepId + 1 },
    armTimer(state, now),
  ];
}

const sortedTradeIds = (trades: Record<string, Trade>): string[] =>
  Object.keys(trades).sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)) || (a < b ? -1 : a > b ? 1 : 0));

/**
 * Pure apart from the injected rng. Returns the events to journal and the next secret
 * (the same object when unchanged), or a RuleError. Never mutates its inputs.
 * An ok result for a player command always has at least one event; an ok result
 * for a system command may have none (nothing to journal).
 */
export function decide(state: GameState, secret: ServerSecret, input: DecideInput, ctx: DecideCtx): DecideResult {
  return input.actor === "system"
    ? decideSystem(state, secret, input.cmd, ctx)
    : decidePlayer(state, secret, input.actor, input.cmd, ctx);
}

function decidePlayer(state: GameState, secret: ServerSecret, actor: Seat, cmd: Command, ctx: DecideCtx): DecideResult {
  const me = state.seats[actor];
  if (!isInt(actor) || !me) return fail("NOT_SEATED", "no such seat");
  if (state.pause && cmd.type !== "Resume") return fail("PAUSED", "game is paused");
  const isHost = actor === state.hostSeat;
  const playing = state.phase === "playing";

  switch (cmd.type) {
    case "Start": {
      if (!isHost) return fail("NOT_HOST", "only the host can start");
      if (state.phase !== "lobby") return fail("ILLEGAL_PHASE", "already started");
      if (state.seats.length < state.config.minPlayers) return fail("ILLEGAL_PHASE", "not enough players");
      const deck = refill(ctx.rng);
      return okEvents(
        [
          { e: "GameStarted", seats: state.seats.length },
          { e: "TurnStarted", seat: 0, round: 1, stepId: state.stepId + 1 },
          armTimer(state, ctx.now),
        ],
        { deck },
      );
    }
    case "Roll": {
      if (!playing) return fail("ILLEGAL_PHASE", "not playing");
      if (actor !== state.activeSeat) return fail("NOT_YOUR_TURN", "not your turn");
      if (cmd.stepId !== state.stepId) return fail("STALE", "step changed");
      if (state.rolled) return fail("ILLEGAL_PHASE", "already rolled this turn");
      const dice: [number, number] = [rollDie(ctx.rng), rollDie(ctx.rng)];
      const throwSeed = ctx.rng.int(2 ** 31);
      return okEvents(
        [{ e: "Rolled", seat: actor, dice, total: dice[0] + dice[1], throwSeed, stepId: state.stepId + 1 }],
        secret,
      );
    }
    case "EndTurn": {
      if (!playing) return fail("ILLEGAL_PHASE", "not playing");
      if (actor !== state.activeSeat) return fail("NOT_YOUR_TURN", "not your turn");
      if (cmd.stepId !== state.stepId) return fail("STALE", "step changed");
      return okEvents(endTurnEvents(state, "manual", ctx.now), secret);
    }
    case "Draw": {
      if (!playing) return fail("ILLEGAL_PHASE", "not playing");
      if (me.handSize >= HAND_LIMIT) return fail("LIMIT_REACHED", "hand is full");
      const deck = secret.deck.length > 0 ? [...secret.deck] : refill(ctx.rng);
      const card = deck.pop()!;
      return okEvents([{ e: "CardDrawn", seat: actor, card }], { deck });
    }
    case "ProposeTrade": {
      if (!playing) return fail("ILLEGAL_PHASE", "not playing");
      const to = state.seats[cmd.to];
      if (!isInt(cmd.to) || !to || cmd.to === actor) return fail("INVALID_TRADE", "bad partner");
      if (!to.connected) return fail("INVALID_TRADE", "partner is offline");
      const amountOk = (n: number) => isInt(n) && n >= 0 && n <= MAX_TRADE_AMOUNT;
      if (!amountOk(cmd.offer) || !amountOk(cmd.ask) || cmd.offer + cmd.ask === 0) return fail("INVALID_TRADE", "bad amounts");
      if (me.score < cmd.offer) return fail("INSUFFICIENT_FUNDS", "offer exceeds score");
      const open = Object.values(state.trades).filter((t) => t.from === actor).length;
      if (open >= MAX_OPEN_TRADES_PER_SEAT) return fail("LIMIT_REACHED", "too many open trades");
      const trade: Trade = { id: `T${state.nextTradeNo}`, revision: 1, from: actor, to: cmd.to, offer: cmd.offer, ask: cmd.ask };
      return okEvents([{ e: "TradeProposed", trade }], secret);
    }
    case "AcceptTrade": {
      const t = state.trades[cmd.tradeId];
      if (!t || t.revision !== cmd.revision) return fail("STALE", "trade changed or closed");
      if (t.to !== actor) return fail("INVALID_TRADE", "not your trade to accept");
      if (state.seats[t.from]!.score < t.offer || me.score < t.ask) return fail("INSUFFICIENT_FUNDS", "score too low");
      return okEvents(
        [
          { e: "TradeResolved", tradeId: t.id, status: "accepted" },
          { e: "ScoreChanged", seat: t.from, delta: t.ask - t.offer, reason: "trade" },
          { e: "ScoreChanged", seat: t.to, delta: t.offer - t.ask, reason: "trade" },
        ],
        secret,
      );
    }
    case "RejectTrade":
    case "WithdrawTrade": {
      const t = state.trades[cmd.tradeId];
      if (!t) return fail("STALE", "trade closed");
      const reject = cmd.type === "RejectTrade";
      if ((reject ? t.to : t.from) !== actor) return fail("INVALID_TRADE", "not your trade");
      return okEvents([{ e: "TradeResolved", tradeId: t.id, status: reject ? "rejected" : "withdrawn" }], secret);
    }
    case "Pause": {
      if (!isHost) return fail("NOT_HOST", "only the host can pause");
      if (!playing) return fail("ILLEGAL_PHASE", "not playing");
      return okEvents([{ e: "GamePaused", reason: "host", at: ctx.now }], secret);
    }
    case "Resume": {
      if (!isHost) return fail("NOT_HOST", "only the host can resume");
      if (!state.pause) return fail("ILLEGAL_PHASE", "not paused");
      if (state.pause.reason !== "host") return fail("PAUSED", "suspended until a player returns");
      return okEvents([{ e: "GameResumed", deltaMs: Math.max(0, ctx.now - state.pause.since) }], secret);
    }
    default:
      return assertNever(cmd);
  }
}

function decideSystem(state: GameState, secret: ServerSecret, cmd: SystemCommand, ctx: DecideCtx): DecideResult {
  const none = okEvents([], secret);
  switch (cmd.type) {
    case "AddPlayer": {
      if (state.phase !== "lobby") return fail("ILLEGAL_PHASE", "seats close at start");
      if (state.seats.length >= state.config.maxSeats) return fail("LIMIT_REACHED", "room is full");
      return okEvents([{ e: "PlayerJoined", seat: state.seats.length, name: cmd.name }], secret);
    }
    case "Timeout": {
      const t = state.timer;
      // Stale token, paused, or fired early (a rebase moved the deadline): ignore.
      if (state.pause || !t || t.timerToken !== cmd.timerToken || ctx.now < t.dueAt) return none;
      return okEvents(endTurnEvents(state, "timeout", ctx.now), secret);
    }
    case "PlayerConnection": {
      const s = state.seats[cmd.seat];
      if (!s || s.connected === cmd.connected) return none;
      const events: GameEvent[] = [{ e: "ConnectionChanged", seat: cmd.seat, connected: cmd.connected }];
      if (!cmd.connected) {
        for (const id of sortedTradeIds(state.trades)) {
          const t = state.trades[id]!;
          if (t.from === cmd.seat || t.to === cmd.seat) events.push({ e: "TradeResolved", tradeId: id, status: "void" });
        }
      }
      return okEvents(events, secret);
    }
    case "RebaseTimers": {
      // While paused the deadline is frozen; GameResumed covers the downtime.
      if (!isInt(cmd.deltaMs) || cmd.deltaMs <= 0 || !state.timer || state.pause) return none;
      return okEvents([{ e: "TimersRebased", deltaMs: cmd.deltaMs }], secret);
    }
    case "Suspend": {
      if (state.phase !== "playing" || state.pause) return none;
      return okEvents([{ e: "GamePaused", reason: "noHumans", at: ctx.now }], secret);
    }
    case "Unsuspend": {
      if (state.pause?.reason !== "noHumans") return none;
      return okEvents([{ e: "GameResumed", deltaMs: Math.max(0, ctx.now - state.pause.since) }], secret);
    }
    default:
      return assertNever(cmd);
  }
}

function refill(rng: Rng): number[] {
  return Array.from({ length: DECK_REFILL }, () => rng.int(9) + 1);
}

function assertNever(x: never): never {
  throw new Error(`unhandled ${JSON.stringify(x)}`);
}

// ---------- evolve ----------

function withSeat(state: GameState, seat: Seat, f: (s: GameState["seats"][number]) => GameState["seats"][number]): GameState {
  const s = state.seats[seat];
  if (!s) return state; // tolerate unknown seats
  const seats = state.seats.slice();
  seats[seat] = f(s);
  return { ...state, seats };
}

const shift = (t: TurnTimer | null, deltaMs: number): TurnTimer | null => (t ? { ...t, dueAt: t.dueAt + deltaMs } : null);

/** Pure. Handles every event, including redacted copies, and never throws on unknown references. */
export function evolve(state: GameState, ev: GameEvent): GameState {
  switch (ev.e) {
    case "PlayerJoined":
      if (state.seats.length !== ev.seat) return state;
      return { ...state, seats: [...state.seats, { seat: ev.seat, name: ev.name, connected: false, score: 0, handSize: 0 }] };
    case "GameStarted":
      return { ...state, phase: "playing" };
    case "TurnStarted":
      return { ...state, activeSeat: ev.seat, round: ev.round, stepId: ev.stepId, rolled: false };
    case "TimerArmed":
      return { ...state, timer: { timerToken: ev.timerToken, dueAt: ev.dueAt }, nextTimerNo: state.nextTimerNo + 1 };
    case "Rolled": {
      const next = withSeat(state, ev.seat, (s) => ({ ...s, score: s.score + ev.total }));
      return { ...next, rolled: true, stepId: ev.stepId, lastRoll: { seat: ev.seat, dice: [ev.dice[0], ev.dice[1]] } };
    }
    case "TurnEnded":
      return { ...state, timer: null };
    case "CardDrawn": {
      const next = withSeat(state, ev.seat, (s) => ({ ...s, handSize: s.handSize + 1 }));
      if (ev.card === null) return next;
      const key = String(ev.seat);
      return { ...next, hands: { ...next.hands, [key]: [...(next.hands[key] ?? []), ev.card] } };
    }
    case "TradeProposed":
      return { ...state, trades: { ...state.trades, [ev.trade.id]: { ...ev.trade } }, nextTradeNo: state.nextTradeNo + 1 };
    case "TradeResolved": {
      if (!(ev.tradeId in state.trades)) return state;
      const trades = { ...state.trades };
      delete trades[ev.tradeId];
      return { ...state, trades };
    }
    case "ScoreChanged":
      return withSeat(state, ev.seat, (s) => ({ ...s, score: s.score + ev.delta }));
    case "ConnectionChanged":
      return withSeat(state, ev.seat, (s) => ({ ...s, connected: ev.connected }));
    case "GamePaused":
      return { ...state, pause: { reason: ev.reason, since: ev.at } };
    case "GameResumed":
      return { ...state, pause: null, timer: shift(state.timer, ev.deltaMs) };
    case "TimersRebased":
      return { ...state, timer: shift(state.timer, ev.deltaMs) };
    default:
      return assertNever(ev);
  }
}

export const fold = (state: GameState, events: readonly GameEvent[]): GameState => events.reduce(evolve, state);

// ---------- views ----------

/** Removes hidden information. Idempotent: projectFor(projectFor(s, v), v) deep-equals projectFor(s, v). */
export function projectFor(state: GameState, viewer: Viewer): GameState {
  const key = viewer === "spectator" ? null : String(viewer);
  const own = key !== null ? state.hands[key] : undefined;
  return { ...state, hands: key !== null && own ? { [key]: [...own] } : {} };
}

/** Send-time redaction of full events for one viewer. */
export function redactFor(events: readonly GameEvent[], viewer: Viewer): GameEvent[] {
  return events.map((ev) => (ev.e === "CardDrawn" && ev.seat !== viewer && ev.card !== null ? { ...ev, card: null } : ev));
}

/** The one deadline the room scheduler should arm, or null (none, or paused). */
export const nextTimer = (state: GameState): TurnTimer | null => (state.pause ? null : state.timer);

export const isHashCheckpoint = (seq: number, events: readonly GameEvent[]): boolean =>
  seq % HASH_EVERY === 0 || events.some((e) => e.e === "TurnStarted");

/**
 * Concrete commands that would be accepted for this seat right now (buttons, bots,
 * random tests). ProposeTrade is offered with a fixed small amount to each partner.
 */
export function legalActions(state: GameState, seat: Seat): Command[] {
  const me = state.seats[seat];
  if (!me) return [];
  const isHost = seat === state.hostSeat;
  if (state.pause) return isHost && state.pause.reason === "host" ? [{ type: "Resume" }] : [];
  if (state.phase === "lobby") return isHost && state.seats.length >= state.config.minPlayers ? [{ type: "Start" }] : [];
  const out: Command[] = [];
  if (seat === state.activeSeat) {
    if (!state.rolled) out.push({ type: "Roll", stepId: state.stepId });
    out.push({ type: "EndTurn", stepId: state.stepId });
  }
  if (me.handSize < HAND_LIMIT) out.push({ type: "Draw" });
  if (isHost) out.push({ type: "Pause" });
  for (const id of sortedTradeIds(state.trades)) {
    const t = state.trades[id]!;
    if (t.to === seat) {
      if (state.seats[t.from]!.score >= t.offer && me.score >= t.ask) out.push({ type: "AcceptTrade", tradeId: id, revision: t.revision });
      out.push({ type: "RejectTrade", tradeId: id });
    }
    if (t.from === seat) out.push({ type: "WithdrawTrade", tradeId: id });
  }
  const mine = Object.values(state.trades).filter((t) => t.from === seat).length;
  if (mine < MAX_OPEN_TRADES_PER_SEAT) {
    for (const other of state.seats) {
      if (other.seat === seat || !other.connected) continue;
      out.push(me.score >= 1 ? { type: "ProposeTrade", to: other.seat, offer: 1, ask: 0 } : { type: "ProposeTrade", to: other.seat, offer: 0, ask: 1 });
    }
  }
  return out;
}
