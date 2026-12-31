// The balance runner (stage3-design §4): one game of bots under the human-time model.
// Each seat has at most one pending action; engine deadlines fire when due; actions wait for
// the last animation; the bot is asked again when its action fires (D3).
import { botLegal, createBot, makeInput, promptFor, type Bot, type BotMemo, type Prompt, type PromptKind, type StrategyId } from "@game/bots";
import {
  boardSel,
  createTestRng,
  decide,
  fold,
  initialSecret,
  initialState,
  netWorth,
  nextDeadlines,
  type Command,
  type ContentPort,
  type DecideInput,
  type DecideResult,
  type GameEvent,
  type GameState,
  type PlayerId,
  type RulesOverrides,
  type ServerSecret,
} from "@game/engine";
import * as testing from "@game/engine/testing";
import { animBudgetMs } from "@game/presentation";
import { applyLevers, type Levers } from "./levers";
import { strategyFor } from "./mixes";
import { TIME_MODEL, baseSeconds, uniform, type TimeModel } from "./time-model";

/** Stalemate caps (stage3-design §5.6, D6). */
export const CAPS = { minutes: 360, rounds: 300, steps: 400_000 } as const;
export type Caps = { minutes: number; rounds: number; steps: number };
/** Rounds at which cash and net-worth Gini are taken (§5.5). */
export const GINI_ROUNDS = [5, 10, 20, 40] as const;
/** Accepted commands under one prompt key before the key is done (§4.2 step 6). */
export const PROMPT_CAP = 12;
/** Room time the runner starts at. */
export const T0 = 1_000_000;

const PRIORITY: Record<PromptKind, number> = { debt: 0, mortgageTransfer: 1, auction: 2, trade: 3, turn: 4, offTurn: 5 };
const LOBBY_CMDS = new Set(["SetProfile", "SetReady"]);
const OWNERSHIP_EVENTS = new Set<GameEvent["e"]>(["PropertyBought", "OwnershipTransferred", "TradeExecuted", "AuctionEnded", "PlayerBankrupt"]);

/** One game, as kept in shard files (stage3-design §6.1). */
export interface GameRecord {
  seed: number;
  preset: string;
  players: number;
  mix: string;
  /** lastStanding reached. */
  ended: boolean;
  stalemate: null | "minutes" | "rounds" | "steps";
  /** Modelled minutes; a stalemate counts at the minutes cap (D5). */
  minutes: number;
  rounds: number;
  roundsAt90: number;
  firstSetRound: number | null;
  bankruptAt: { minute: number; round: number }[];
  /** At GINI_ROUNDS, over every seat (out players count as 0); null when the game did not reach that round. */
  giniCash: (number | null)[];
  giniNetWorth: (number | null)[];
  winnerPosition: number | null;
  winnerStrategy: string | null;
  /** By turn position (0 = first to roll). */
  strategies: string[];
  /**
   * budgetTimeouts: turns ended by the turn-budget timer. cutBy: the planned command the turn
   * clock cut off, by type (ended early for the clock, or killed by the timer).
   */
  turnSec: { n: number; sum: number; p50: number; budgetTimeouts: number; cutBy: Record<string, number> };
  ops: { sent: number; rejected: Record<string, number>; promptCaps: number; autoActions: Record<string, number>; afkStrikes: number; afkRemovals: number; offContract: number };
  /** A dead end, a wrong end reason or a thrown error. Fails the run. */
  failure: string | null;
}

/** A pending action, also passed to onPending for tests. */
export interface PendingInfo {
  seat: number;
  key: string;
  kind: PromptKind;
  cmd: Command;
  step: number;
  /** Room time the think time starts from: max(now, animEndAt). */
  from: number;
  thinkMs: number;
  readyAt: number;
  /** EndTurn put in by the runner because the planned command would pass the turn clock. */
  forced: boolean;
}

export interface SentInfo {
  now: number;
  seat: number;
  key: string;
  cmd: Command;
  ok: boolean;
  code: string | null;
}

export interface GameOpts {
  preset: string;
  players: number;
  mix: string;
  seed: number;
  levers?: Levers | undefined;
  /** Bot for a strategy id (tests pass the fallback bot). Default createBot. */
  bots?: ((id: StrategyId) => Bot) | undefined;
  timeModel?: TimeModel | undefined;
  /** Multiplies every think time (sensitivity runs). Default 1. */
  timeScale?: number | undefined;
  /** false: no think-time jitter and no seat pace (tests). */
  jitter?: boolean | undefined;
  /** Any command outside the bot contract (§2.2) throws. */
  strict?: boolean | undefined;
  /** Run the engine invariant checker on every step (slow). */
  check?: boolean | undefined;
  caps?: Partial<Caps> | undefined;
  onPending?: ((p: PendingInfo) => void) | undefined;
  onSent?: ((s: SentInfo) => void) | undefined;
  /** Every Timeout the runner sends. */
  onTimeout?: ((now: number, token: string) => void) | undefined;
}

class RunnerFailure extends Error {}

const round1 = (x: number): number => Math.round(x * 10) / 10;
const round3 = (x: number): number => Math.round(x * 1000) / 1000;

/** Gini over values: Σ|xi - xj| / (2 n² mean); 0 when the mean is 0 or there are no values. */
export function gini(xs: readonly number[]): number {
  const n = xs.length;
  if (n === 0) return 0;
  const mean = xs.reduce((a, b) => a + b, 0) / n;
  if (mean === 0) return 0;
  let s = 0;
  for (const a of xs) for (const b of xs) s += Math.abs(a - b);
  return s / (2 * n * n * mean);
}

/** True when some active player owns every street of a group. */
export function anySetOwned(state: GameState): boolean {
  const board = state.board;
  if (!board) return false;
  for (const g of Object.keys(board.groups).sort()) {
    const members = board.groups[g]!;
    const owner = state.properties[members[0]!]?.owner ?? null;
    if (owner === null || boardSel.findPlayer(state, owner)?.status !== "active") continue;
    if (members.every((i) => state.properties[i]?.owner === owner)) return true;
  }
  return false;
}

/** Why a bot command breaks the contract (§2.2), or null when it is allowed. */
export function contractError(cmd: Command, legal: readonly Command[]): string | null {
  if (cmd.type.startsWith("Host") || cmd.type === "VoteEndGame" || LOBBY_CMDS.has(cmd.type)) return `${cmd.type} is never sent by a bot`;
  if (legal.some((c) => testing.deepEqual(c, cmd))) return null;
  if (cmd.type === "ProposeTrade" || cmd.type === "CounterTrade") {
    const amounts = [cmd.give.cash, cmd.get.cash];
    return amounts.every((a) => Number.isInteger(a)) ? null : `${cmd.type} with a non-integer amount`;
  }
  if (cmd.type === "PlaceBid") {
    const lb = legal.find((c): c is Extract<Command, { type: "PlaceBid" }> => c.type === "PlaceBid");
    if (lb && lb.auctionId === cmd.auctionId && Number.isInteger(cmd.amount) && cmd.amount >= lb.amount) return null;
  }
  return `${cmd.type} is not in legal`;
}

const median = (xs: readonly number[]): number => {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 === 1 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};

/** Plays one game to last player standing or a stalemate cap. Never throws: failures are recorded. */
export function runGame(o: GameOpts): GameRecord {
  const seed = o.seed >>> 0;
  const caps: Caps = { ...CAPS, ...o.caps };
  const tm = o.timeModel ?? TIME_MODEL;
  const jitter = o.jitter ?? true;
  const makeBot = o.bots ?? createBot;
  const { content, overrides } = applyLevers(o.preset, o.levers);

  const rec: GameRecord = {
    seed,
    preset: o.preset,
    players: o.players,
    mix: o.mix,
    ended: false,
    stalemate: null,
    minutes: 0,
    rounds: 0,
    roundsAt90: 0,
    firstSetRound: null,
    bankruptAt: [],
    giniCash: GINI_ROUNDS.map(() => null),
    giniNetWorth: GINI_ROUNDS.map(() => null),
    winnerPosition: null,
    winnerStrategy: null,
    strategies: [],
    turnSec: { n: 0, sum: 0, p50: 0, budgetTimeouts: 0, cutBy: {} },
    ops: { sent: 0, rejected: {}, promptCaps: 0, autoActions: {}, afkStrikes: 0, afkRemovals: 0, offContract: 0 },
    failure: null,
  };
  try {
    play(o, rec, { seed, caps, tm, timeScale: o.timeScale ?? 1, jitter, makeBot, content, overrides });
  } catch (err) {
    rec.failure = err instanceof RunnerFailure ? err.message : `threw: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`;
  }
  return rec;
}

interface Env {
  seed: number;
  caps: Caps;
  tm: TimeModel;
  timeScale: number;
  jitter: boolean;
  makeBot: (id: StrategyId) => Bot;
  content: ContentPort;
  overrides: RulesOverrides | undefined;
}

interface Pending extends PendingInfo {
  me: PlayerId;
}

function play(o: GameOpts, rec: GameRecord, env: Env): void {
  const { seed, caps, tm, content } = env;
  const rng = createTestRng(seed);
  const trng = createTestRng((seed ^ 0x5eed5eed) >>> 0);
  const tint = (n: number) => trng.int(n);
  const ctx = (now: number) => ({ now, rng, content, animBudgetMs: (evs: readonly GameEvent[]) => animBudgetMs(evs) });

  const base = content.resolveRules({ preset: "auto" }, 1);
  if (!base.ok) throw new RunnerFailure(`auto rules do not resolve: ${base.msg}`);
  let state: GameState = initialState({ gameId: `sim-${seed}`, seedCommitment: "sim", rulesChoice: { preset: "auto" }, rules: base.rules });
  let secret: ServerSecret = initialSecret({ seedHex: seed.toString(16).padStart(8, "0"), saltHex: "00" });
  let now = T0;
  let steps = 0;
  let animEndAt = now;

  const chk = o.check ? new testing.InvariantChecker({ content, seed, legalEvery: 1, viewsEvery: 5 }) : null;
  const broken = new Set<string>();
  const trackBuildings = (events: readonly GameEvent[]): void => {
    const board = state.board;
    if (!board) return;
    for (const ev of events) if (ev.e === "BuildingChanged" && ev.reason === "shortageBreak") broken.add(boardSel.groupOf(board, ev.idx)!);
    for (const g of [...broken].sort()) {
      const lv = boardSel.groupMembers(board, g).map((i) => boardSel.level(state.properties[i]!));
      if (Math.max(...lv) - Math.min(...lv) <= 1) broken.delete(g);
    }
  };

  // metrics state
  let startedAt = 0;
  let lastTurnAt: number | null = null;
  const turnDurations: number[] = [];
  let giniNext = 0;
  const minuteOf = (t: number) => round1((t - startedAt) / 60_000);

  const strikes = new Map<PlayerId, number>();
  const onEvents = (events: readonly GameEvent[]): void => {
    let ownership = false;
    for (const ev of events) {
      if (ev.e === "TurnStarted") {
        if (lastTurnAt !== null) turnDurations.push((now - lastTurnAt) / 1000);
        lastTurnAt = now;
      } else if (ev.e === "AutoAction") {
        rec.ops.autoActions[ev.action] = (rec.ops.autoActions[ev.action] ?? 0) + 1;
        if (ev.action === "EndTurn") rec.turnSec.budgetTimeouts++;
        if (ev.afkStrikes > (strikes.get(ev.player) ?? 0)) rec.ops.afkStrikes++;
        strikes.set(ev.player, ev.afkStrikes);
      } else if (ev.e === "PlayerBankrupt") rec.bankruptAt.push({ minute: minuteOf(now), round: state.turn.round });
      else if (ev.e === "PlayerRemoved") rec.ops.afkRemovals++;
      if (OWNERSHIP_EVENTS.has(ev.e)) ownership = true;
    }
    if (ownership && rec.firstSetRound === null && anySetOwned(state)) rec.firstSetRound = state.turn.round;
    // Every seat counts: a player who is out holds 0 (no survivorship bias).
    while (giniNext < GINI_ROUNDS.length && state.turn.round >= GINI_ROUNDS[giniNext]! && boardSel.inGame(state)) {
      const live = (p: (typeof state.players)[number]) => p.status === "active";
      rec.giniCash[giniNext] = round3(gini(state.players.map((p) => (live(p) ? p.cash : 0))));
      rec.giniNetWorth[giniNext] = round3(gini(state.players.map((p) => (live(p) ? netWorth(state, p.id) : 0))));
      giniNext++;
    }
  };

  const send = (input: DecideInput): DecideResult => {
    const before = state;
    const result = decide(state, secret, input, ctx(now));
    steps++;
    if (result.ok) {
      state = fold(state, result.events);
      secret = result.secret;
      trackBuildings(result.events);
      animEndAt = Math.max(animEndAt, now + animBudgetMs(result.events));
      onEvents(result.events);
    }
    if (chk) {
      const bad = chk.check(state, { before, now, input, result, shortageBroken: broken, secret });
      if (bad.length > 0) throw new RunnerFailure(`invariant at step ${steps} ${input.actor} ${JSON.stringify(input.cmd)}: ${bad.join("; ")}`);
    }
    return result;
  };
  const must = (input: DecideInput): void => {
    const r = send(input);
    if (!r.ok) throw new RunnerFailure(`setup ${input.cmd.type} rejected: ${r.error.code} ${r.error.msg}`);
  };

  // ---------- lobby (as the Stage 2 driver) ----------
  const ids: PlayerId[] = [];
  for (let i = 0; i < o.players; i++) {
    const id = `p${i}`;
    ids.push(id);
    must({ actor: "system", cmd: { type: "AddPlayer", playerId: id, name: `Bot ${i}` } });
    must({ actor: "system", cmd: { type: "PlayerConnection", player: id, connected: true } });
  }
  const host = ids[0]!;
  must({ actor: host, cmd: env.overrides ? { type: "HostSetRules", preset: o.preset, overrides: env.overrides } : { type: "HostSetRules", preset: o.preset } });
  for (const id of ids.slice(1)) must({ actor: id, cmd: { type: "SetReady", ready: true } });
  must({ actor: host, cmd: { type: "HostStart" } });
  if (state.rulesChoice.preset !== o.preset) throw new RunnerFailure(`preset ${o.preset} did not apply`);
  startedAt = state.startedAt ?? now;

  // seats, positions, strategies
  const seatOf = new Map<PlayerId, number>(state.players.map((p) => [p.id, p.seat]));
  const firstIdx = ids.findIndex((id) => seatOf.get(id) === state.turn.firstSeat);
  const position = (seat: number) => (seat - firstIdx + o.players) % o.players;
  const strat = ids.map((_, s) => strategyFor(o.mix, s, seed));
  rec.strategies = ids.map((_, k) => strat[(firstIdx + k) % o.players]!);
  const bots = strat.map((id) => env.makeBot(id));
  const pace = ids.map(() => (env.jitter ? uniform(tint, tm.seatPace) : 1));

  // per-seat runner state
  const done = ids.map(() => new Set<string>());
  const keySteps = ids.map(() => new Map<string, number>());
  const memo: (BotMemo | null)[] = ids.map(() => null);
  const pending: (Pending | null)[] = ids.map(() => null);
  let overheadTurn = -1;

  const markDone = (s: number, key: string) => {
    done[s]!.add(key);
    keySteps[s]!.delete(key);
  };
  /**
   * The bot's answer and its new memo. The memo is not stored here: refresh only plans, and
   * fire stores it once the command is sent and accepted (or the bot has nothing to do).
   */
  const ask = (s: number, pr: Prompt, at: number): { cmd: Command | null; memo: BotMemo | undefined } => {
    const me = ids[s]!;
    const step = keySteps[s]!.get(pr.key) ?? 0;
    const input = makeInput(state, me, at, pr, step, seed, memo[s]!);
    const d = bots[s]!.decide(input);
    if (d.cmd) {
      const bad = contractError(d.cmd, input.legal);
      if (bad) {
        if (o.strict) throw new RunnerFailure(`seat ${s} (${strat[s]}) ${pr.key}: ${bad}: ${JSON.stringify(d.cmd)}`);
        rec.ops.offContract++;
      }
    }
    return { cmd: d.cmd, memo: d.memo };
  };
  const cut = (type: string) => {
    rec.turnSec.cutBy[type] = (rec.turnSec.cutBy[type] ?? 0) + 1;
  };
  /** Turn order from the current turn player. */
  const order = (): number[] => {
    const tp = state.turn.player ? (seatOf.get(state.turn.player) ?? 0) : 0;
    return ids.map((_, k) => (tp + k) % o.players).filter((s) => boardSel.findPlayer(state, ids[s]!)?.status === "active");
  };

  const refresh = (): void => {
    for (const s of order()) {
      const me = ids[s]!;
      const cur = pending[s];
      if (cur && promptFor(state, me, now, done[s]!)?.key !== cur.key) pending[s] = null;
      while (!pending[s]) {
        const pr = promptFor(state, me, now, done[s]!);
        if (!pr) break;
        const ph = state.phase;
        // Roll is only legal from the phase's opensAt; the human decides once the board settles.
        const askAt = pr.kind === "turn" && (ph.t === "awaitRoll" || ph.t === "cellDecision") ? Math.max(now, ph.opensAt) : now;
        const a = ask(s, pr, askAt);
        let cmd = a.cmd;
        if (!cmd) {
          if (a.memo !== undefined) memo[s] = a.memo;
          markDone(s, pr.key);
          continue;
        }
        const step = keySteps[s]!.get(pr.key) ?? 0;
        const overhead = pr.kind === "turn" && ph.t === "awaitRoll" && overheadTurn !== state.turn.opensAt;
        if (overhead) overheadTurn = state.turn.opensAt;
        const ownTurn = pr.kind === "turn";
        const factor = (env.jitter ? uniform(tint, tm.jitter) * pace[s]! : 1) * env.timeScale;
        const think = (c: Command) => Math.round(baseSeconds(tm, c.type, step, { inCell: ph.t === "cellDecision", turnOverhead: overhead, ownTurn }) * 1000 * factor);
        let thinkMs = think(cmd);
        let forced = false;
        const from = Math.max(now, animEndAt);
        let readyAt = from + thinkMs;
        if (cmd.type === "Roll" && (ph.t === "awaitRoll" || ph.t === "cellDecision")) readyAt = Math.max(readyAt, ph.opensAt);
        // A human who sees the turn clock will not start what leaves no time to end the turn:
        // they end it instead.
        const dl = state.turn.deadlineAt;
        if (ownTurn && ph.t === "postRoll" && dl !== null && cmd.type !== "EndTurn") {
          const end = botLegal(state, me, now).find((c) => c.type === "EndTurn");
          if (end && readyAt + think(end) >= dl) {
            cut(cmd.type);
            cmd = end;
            forced = true;
            thinkMs = think(end);
            readyAt = from + thinkMs;
          }
        }
        const p: Pending = { me, seat: s, key: pr.key, kind: pr.kind, cmd, step, from, thinkMs, readyAt, forced };
        pending[s] = p;
        o.onPending?.(p);
      }
    }
  };

  const fire = (p: Pending): void => {
    const s = p.seat;
    pending[s] = null;
    const pr = promptFor(state, p.me, now, done[s]!);
    // The occasion passed while the human was thinking.
    if (!pr || pr.key !== p.key) return;
    // An EndTurn forced by the turn clock stands; otherwise the bot is asked again (D3).
    const a = p.forced ? { cmd: p.cmd, memo: undefined } : ask(s, pr, now);
    const cmd = a.cmd;
    if (!cmd) {
      if (a.memo !== undefined) memo[s] = a.memo;
      markDone(s, pr.key);
      return;
    }
    rec.ops.sent++;
    const r = send({ actor: p.me, cmd });
    o.onSent?.({ now, seat: s, key: pr.key, cmd, ok: r.ok, code: r.ok ? null : r.error.code });
    if (!r.ok) {
      const k = `${cmd.type}:${r.error.code}`;
      rec.ops.rejected[k] = (rec.ops.rejected[k] ?? 0) + 1;
      markDone(s, pr.key);
      return;
    }
    if (a.memo !== undefined) memo[s] = a.memo;
    const n = (keySteps[s]!.get(pr.key) ?? 0) + 1;
    if (n >= PROMPT_CAP) {
      markDone(s, pr.key);
      rec.ops.promptCaps++;
    } else keySteps[s]!.set(pr.key, n);
  };

  let at90: number | null = null;
  const capHit = (): GameRecord["stalemate"] => {
    if (now - startedAt >= caps.minutes * 60_000) return "minutes";
    if (state.turn.round > caps.rounds) return "rounds";
    if (steps >= caps.steps) return "steps";
    return null;
  };

  // ---------- play ----------
  while (state.phase.t !== "gameOver") {
    if (at90 === null && now - startedAt >= 90 * 60_000) at90 = state.turn.round;
    const cap = capHit();
    if (cap) {
      rec.stalemate = cap;
      break;
    }
    refresh();
    const d = nextDeadlines(state)[0];
    let next: Pending | null = null;
    for (const s of order()) {
      const p = pending[s];
      if (p && (!next || p.readyAt < next.readyAt || (p.readyAt === next.readyAt && PRIORITY[p.kind] < PRIORITY[next.kind]))) next = p;
    }
    if (!d && !next) throw new RunnerFailure(`dead end at step ${steps}, phase ${state.phase.t}, round ${state.turn.round}`);
    if (d && (!next || d.at <= next.readyAt)) {
      now = Math.max(now, d.at);
      if (now - startedAt >= caps.minutes * 60_000) continue;
      o.onTimeout?.(now, d.timerToken);
      // The turn timer kills the turn player's planned command.
      if (d.kind === "turn" && state.phase.t === "postRoll" && state.turn.player) {
        const tp = pending[ids.indexOf(state.turn.player)];
        if (tp && tp.kind === "turn") cut(tp.cmd.type);
      }
      send({ actor: "system", cmd: { type: "Timeout", timerToken: d.timerToken } });
      continue;
    }
    now = Math.max(now, next!.readyAt);
    if (now - startedAt >= caps.minutes * 60_000) continue;
    fire(next!);
  }

  // ---------- record ----------
  const ph = state.phase;
  if (ph.t === "gameOver") {
    if (ph.reason !== "lastStanding") throw new RunnerFailure(`game ended by ${ph.reason}, not lastStanding`);
    rec.ended = true;
    const w = ph.winners[0];
    if (w !== undefined) {
      const s = ids.indexOf(w);
      rec.winnerPosition = position(s);
      rec.winnerStrategy = strat[s]!;
    }
  }
  rec.minutes = rec.stalemate ? caps.minutes : round1((now - startedAt) / 60_000);
  rec.rounds = state.turn.round;
  rec.roundsAt90 = at90 ?? state.turn.round;
  rec.turnSec.n = turnDurations.length;
  rec.turnSec.sum = round1(turnDurations.reduce((a, b) => a + b, 0));
  rec.turnSec.p50 = round1(median(turnDurations));
}
