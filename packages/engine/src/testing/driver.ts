// Group D: the one random-play driver for the property tests and tools/sim. See docs/stage2-design.md §11.3.
// Pure: all choices come from the given seed, time is a number it advances itself.
import { groupOf, groupMembers, level, playerAtSeat } from "../board";
import { decide } from "../decide";
import { nextDeadlines } from "../deadlines";
import { fold } from "../evolve";
import { initialSecret, initialState } from "../init";
import { legalActions } from "../legal";
import { createTestRng, type Rng } from "../rng";
import type { Command, CommandType, ContentPort, DecideInput, DecideResult, GameEvent, GameState, PlayerId, RulesChoice, ServerSecret, SystemCommand } from "../types";

export * from "./invariants";

/** Relative step weights. Host commands are rare so they do not dominate games. */
export interface DriverWeights {
  /** A random legalActions entry of a random player (non-host commands). */
  legal: number;
  /** A host command from legalActions (HostKick excluded). */
  host: number;
  kick: number;
  /** Advance now to the next deadline and send its Timeout. */
  timeout: number;
  connection: number;
  rebase: number;
}

export const DEFAULT_WEIGHTS: DriverWeights = { legal: 1000, host: 20, kick: 2, timeout: 200, connection: 10, rebase: 2 };

export interface DriverOpts {
  content: ContentPort;
  rulesChoice: RulesChoice;
  players: number;
  seed: number;
  maxSteps: number;
  /** Relative weights of command types inside one player's legal list (merged over the defaults). */
  typeWeights?: Partial<Record<CommandType, number>> | undefined;
  /** Most room time that passes between two steps (default 1500 ms). */
  maxStepMs?: number | undefined;
  /** Stop once this round would start (0 or unset = no round cap). */
  maxRounds?: number | undefined;
  weights?: Partial<DriverWeights> | undefined;
}

/** Thrown when nobody can do anything and no deadline is due: a dead end. */
export class DeadEndError extends Error {}

export interface DriverResult {
  state: GameState;
  steps: number;
  ended: boolean;
  /** Round the game was in when it stopped. */
  rounds: number;
  /** Why an unfinished game stopped. */
  capped: "steps" | "rounds" | null;
}

export interface DriverStep {
  /** State before the step (the convergence oracle starts its views from the first one). */
  before: GameState;
  now: number;
  input: DecideInput;
  result: DecideResult;
  /** Groups whose last building change was a shortage break and that are not even again. */
  shortageBroken: ReadonlySet<string>;
  /** Server secret after the step (the invariant checker replays legal commands with it). */
  secret: ServerSecret;
}

/** Room time the driver starts at. */
export const DRIVER_T0 = 1_000_000;

/** Relative weight of a command type inside one player's legal list (default 1). Rare ones would end or skew games. */
export const TYPE_WEIGHT: Partial<Record<CommandType, number>> = {
  VoteEndGame: 0.003,
  DeclareBankruptcy: 0.1,
  ProposeTrade: 0.2,
  CounterTrade: 0.2,
  Mortgage: 0.3,
  Unmortgage: 0.3,
  SellBuilding: 0.3,
};

const isHostCmd = (c: Command): boolean => c.type.startsWith("Host");

function pickWeighted<T>(rng: Rng, items: readonly T[], weight: (t: T) => number): T | undefined {
  // Weights in thousandths, so rng.int stays an integer draw.
  const ws = items.map((t) => Math.max(0, Math.round(weight(t) * 1000)));
  const total = ws.reduce((a, b) => a + b, 0);
  if (total === 0) return items.length > 0 ? items[rng.int(items.length)] : undefined;
  let r = rng.int(total);
  for (let i = 0; i < items.length; i++) {
    r -= ws[i]!;
    if (r < 0) return items[i];
  }
  return items[items.length - 1];
}

/** Runs one game from an empty lobby (AddPlayer, connections, HostStart) to gameOver or maxSteps. onStep sees the state after every step. */
export function runRandomGame(opts: DriverOpts, onStep: (state: GameState, step: DriverStep) => void): DriverResult {
  const w: DriverWeights = { ...DEFAULT_WEIGHTS };
  const typeW: Partial<Record<CommandType, number>> = { ...TYPE_WEIGHT, ...opts.typeWeights };
  const maxStepMs = opts.maxStepMs ?? 1500;
  for (const k of Object.keys(DEFAULT_WEIGHTS) as (keyof DriverWeights)[]) {
    const v = opts.weights?.[k];
    if (v !== undefined) w[k] = v;
  }
  const { content } = opts;
  const seed = opts.seed >>> 0;
  // One rng for the engine (like the server's), one for the driver's own choices.
  const rng = createTestRng(seed);
  const pick = createTestRng((seed ^ 0x9e3779b9) >>> 0);
  const base = content.resolveRules({ preset: "auto" }, 1);
  if (!base.ok) throw new Error(`driver: auto rules do not resolve: ${base.msg}`);

  let state = initialState({ gameId: `sim-${seed}`, seedCommitment: "sim", rulesChoice: { preset: "auto" }, rules: base.rules });
  let secret = initialSecret({ seedHex: seed.toString(16).padStart(8, "0"), saltHex: "00" });
  let now = DRIVER_T0;
  let steps = 0;
  const broken = new Set<string>();

  const trackBuildings = (events: readonly GameEvent[]): void => {
    const board = state.board;
    if (!board) return;
    for (const ev of events) {
      if (ev.e !== "BuildingChanged") continue;
      const g = groupOf(board, ev.idx);
      if (g !== null && ev.reason === "shortageBreak") broken.add(g);
    }
    for (const g of [...broken].sort()) {
      const lv = groupMembers(board, g).map((i) => level(state.properties[i]!));
      if (Math.max(...lv) - Math.min(...lv) <= 1) broken.delete(g);
    }
  };

  const send = (input: DecideInput): DecideResult => {
    const before = state;
    const result = decide(state, secret, input, { now, rng, content });
    if (result.ok) {
      state = fold(state, result.events);
      secret = result.secret;
      trackBuildings(result.events);
    }
    steps++;
    onStep(state, { before, now, input, result, shortageBroken: broken, secret });
    return result;
  };
  const must = (input: DecideInput): void => {
    const r = send(input);
    if (!r.ok) throw new Error(`driver setup ${input.cmd.type} rejected: ${r.error.code} ${r.error.msg}`);
  };
  const sys = (cmd: SystemCommand): DecideInput => ({ actor: "system", cmd });
  const as = (actor: PlayerId, cmd: Command): DecideInput => ({ actor, cmd });

  // ---------- lobby ----------
  const ids: PlayerId[] = [];
  for (let i = 0; i < opts.players; i++) {
    const id = `p${i}`;
    ids.push(id);
    must(sys({ type: "AddPlayer", playerId: id, name: `Player ${i}` }));
    must(sys({ type: "PlayerConnection", player: id, connected: true }));
  }
  const host0 = ids[0]!;
  must(as(host0, { type: "HostSetRules", preset: opts.rulesChoice.preset, overrides: opts.rulesChoice.overrides }));
  for (const id of ids.slice(1)) must(as(id, { type: "SetReady", ready: true }));
  must(as(host0, { type: "HostStart" }));

  // ---------- play ----------
  const host = (): PlayerId | null => playerAtSeat(state, state.hostSeat)?.id ?? null;

  const timeoutStep = (): boolean => {
    const d = nextDeadlines(state)[0];
    if (!d) return false;
    now = Math.max(now, d.at);
    send(sys({ type: "Timeout", timerToken: d.timerToken }));
    return true;
  };

  /** A reconnect of someone away, else a disconnect of someone present. */
  const connectionStep = (preferConnect: boolean): boolean => {
    const live = state.players.filter((p) => p.status !== "left");
    const away = live.filter((p) => !p.conn.connected && p.status === "active");
    if (preferConnect && away.length > 0) {
      send(sys({ type: "PlayerConnection", player: away[pick.int(away.length)]!.id, connected: true }));
      return true;
    }
    if (live.length === 0) return false;
    const p = live[pick.int(live.length)]!;
    send(sys({ type: "PlayerConnection", player: p.id, connected: !p.conn.connected }));
    return true;
  };

  const hostStep = (kick: boolean): boolean => {
    const h = host();
    if (!h) return false;
    const cmds = legalActions(state, h, now).filter((c) => (kick ? c.type === "HostKick" : isHostCmd(c) && c.type !== "HostKick"));
    const c = cmds.length > 0 ? cmds[pick.int(cmds.length)] : undefined;
    if (!c) return false;
    send(as(h, c));
    return true;
  };

  const legalStep = (): boolean => {
    const live = state.players.filter((p) => p.status !== "left");
    if (live.length === 0) return false;
    const turnPlayer = state.turn.player;
    const start = turnPlayer && pick.int(2) === 0 ? Math.max(0, live.findIndex((p) => p.id === turnPlayer)) : pick.int(live.length);
    for (let k = 0; k < live.length; k++) {
      const p = live[(start + k) % live.length]!;
      const cmds = legalActions(state, p.id, now).filter((c) => !isHostCmd(c));
      const c = pickWeighted(pick, cmds, (x) => typeW[x.type] ?? 1);
      if (c) {
        send(as(p.id, c));
        return true;
      }
    }
    return false;
  };

  const rebaseStep = (): boolean => {
    const delta = 1 + pick.int(30_000);
    now += delta;
    send(sys({ type: "RebaseTimers", deltaMs: delta }));
    return true;
  };
  const kinds: readonly (readonly [number, () => boolean])[] = [
    [w.legal, legalStep],
    [w.host, () => hostStep(false)],
    [w.kick, () => hostStep(true)],
    [w.timeout, timeoutStep],
    [w.connection, () => connectionStep(pick.int(2) === 0)],
    [w.rebase, rebaseStep],
  ];

  const maxRounds = opts.maxRounds ?? 0;
  const roundCapped = (): boolean => maxRounds > 0 && state.turn.round > maxRounds;
  while (state.phase.t !== "gameOver" && steps < opts.maxSteps && !roundCapped()) {
    const ds = nextDeadlines(state);
    const due = ds[0];
    // The runtime fires a due deadline before anything else happens.
    if (due && due.at <= now) {
      timeoutStep();
      continue;
    }
    // Time passes between commands, never past the next deadline.
    if (maxStepMs > 0) now += pick.int(maxStepMs);
    if (due && now >= due.at) now = due.at - 1;

    const chosen = pickWeighted(pick, kinds, ([weight]) => weight)![1];
    // Fallbacks so the game always moves: anyone's command, a host command, the next deadline, a reconnect.
    const done = chosen() || legalStep() || hostStep(false) || timeoutStep() || connectionStep(true);
    if (!done) throw new DeadEndError(`driver: no move possible at step ${steps} (seed ${seed}, phase ${state.phase.t})`);
  }
  const ended = state.phase.t === "gameOver";
  return { state, steps, ended, rounds: state.turn.round, capped: ended ? null : roundCapped() ? "rounds" : "steps" };
}
