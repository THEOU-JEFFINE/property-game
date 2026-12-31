// A small game loop for the bot tests (docs/stage3-design.md §10.1). Fixed think time, no
// human-time model. It runs decide directly; it does not import tools/sim.
import { contentPort } from "@game/content";
import {
  boardSel,
  canonicalJson,
  createTestRng,
  decide,
  fold,
  initialSecret,
  initialState,
  minBid,
  nextDeadlines,
  type Command,
  type ContentPort,
  type DecideInput,
  type GameState,
  type PlayerId,
  type RulesChoice,
  type ServerSecret,
} from "@game/engine";
import { createBot, makeInput, promptFor, type Bot, type BotDecision, type BotInput, type BotMemo, type StrategyId } from "../../src";

export const T0 = 1_000_000;
/** Room time each accepted bot command takes. */
const THINK_MS = 700;

export interface PlayOpts {
  players: number;
  seed: number;
  /** Seat s plays mix[(s + seed) % mix.length]. */
  mix: readonly StrategyId[];
  rules?: RulesChoice;
  content?: ContentPort;
  maxSteps?: number;
  maxRounds?: number;
  /** Override bots (e.g. the fallback) by strategy id. */
  bots?: Partial<Record<StrategyId, Bot>>;
  onAsk?: (input: BotInput, out: BotDecision, strategy: StrategyId, state: GameState) => void;
}

export interface StratStats {
  sent: number;
  rejected: number;
  codes: Record<string, number>;
  contract: string[];
  wins: number;
}

export interface PlayResult {
  state: GameState;
  ended: boolean;
  reason: string | null;
  rounds: number;
  steps: number;
  minutes: number;
  afkRemovals: number;
  autoActions: number;
  notYet: number;
  strategies: Record<PlayerId, StrategyId>;
  stats: Record<string, StratStats>;
  firstSetRound: number | null;
}

/** Does the bot's command follow §2.2 (from legal, a built trade, or a jump bid)? */
export function contractError(input: BotInput, cmd: Command): string | null {
  if (cmd.type.startsWith("Host") || cmd.type === "VoteEndGame" || cmd.type === "SetReady" || cmd.type === "SetProfile") return `forbidden ${cmd.type}`;
  const key = canonicalJson(cmd);
  if (input.legal.some((c) => canonicalJson(c) === key)) return null;
  if (cmd.type === "ProposeTrade" || cmd.type === "CounterTrade") return null;
  if (cmd.type === "PlaceBid") {
    const a = boardSel.currentAuction(input.view);
    const legalBid = input.legal.find((c) => c.type === "PlaceBid");
    if (a && a.id === cmd.auctionId && legalBid && legalBid.type === "PlaceBid" && cmd.amount >= legalBid.amount && Number.isInteger(cmd.amount)) return null;
    if (a && a.id === cmd.auctionId && !legalBid) return "bid without a legal bid";
    if (a && cmd.amount >= minBid(a.high, input.view.rules.auctionMinIncrement)) return null;
  }
  // Roll waits for the pacing floor; it is the bot's answer before opensAt passes.
  if (cmd.type === "Roll" && (input.view.phase.t === "awaitRoll" || input.view.phase.t === "cellDecision") && cmd.stepId === input.view.stepId) return null;
  return `not legal: ${cmd.type}`;
}

function ownsAnySet(state: GameState): boolean {
  const board = state.board;
  if (!board) return false;
  return Object.keys(board.groups).some((g) => state.players.some((p) => p.status === "active" && boardSel.ownsGroup(state, board, g, p.id)));
}

export function playGame(o: PlayOpts): PlayResult {
  const content = o.content ?? contentPort;
  const seed = o.seed >>> 0;
  const rng = createTestRng(seed);
  const base = content.resolveRules({ preset: "auto" }, 1);
  if (!base.ok) throw new Error(base.msg);
  let state = initialState({ gameId: `bots-${seed}`, seedCommitment: "bots", rulesChoice: { preset: "auto" }, rules: base.rules });
  let secret: ServerSecret = initialSecret({ seedHex: seed.toString(16).padStart(8, "0"), saltHex: "00" });
  let now = T0;
  let steps = 0;
  let afkRemovals = 0;
  let autoActions = 0;
  let notYet = 0;
  let firstSetRound: number | null = null;

  const send = (input: DecideInput) => {
    const r = decide(state, secret, input, { now, rng, content });
    steps++;
    if (r.ok) {
      state = fold(state, r.events);
      secret = r.secret;
      for (const e of r.events) {
        if (e.e === "PlayerRemoved") afkRemovals++;
        if (e.e === "AutoAction") autoActions++;
      }
      if (firstSetRound === null && ownsAnySet(state)) firstSetRound = state.turn.round;
    }
    return r;
  };
  const must = (input: DecideInput): void => {
    const r = send(input);
    if (!r.ok) throw new Error(`setup ${input.cmd.type}: ${r.error.code}`);
  };

  const ids: PlayerId[] = [];
  for (let i = 0; i < o.players; i++) {
    const id = `p${i}`;
    ids.push(id);
    must({ actor: "system", cmd: { type: "AddPlayer", playerId: id, name: `Bot ${i}` } });
    must({ actor: "system", cmd: { type: "PlayerConnection", player: id, connected: true } });
  }
  const rules = o.rules ?? { preset: "auto" };
  must({ actor: ids[0]!, cmd: { type: "HostSetRules", preset: rules.preset, overrides: rules.overrides } });
  for (const id of ids.slice(1)) must({ actor: id, cmd: { type: "SetReady", ready: true } });
  must({ actor: ids[0]!, cmd: { type: "HostStart" } });
  const startedAt = state.startedAt ?? now;

  const strategies: Record<PlayerId, StrategyId> = {};
  const stats: Record<string, StratStats> = {};
  for (const p of state.players) {
    const s = o.mix[(p.seat + seed) % o.mix.length]!;
    strategies[p.id] = s;
    stats[s] ??= { sent: 0, rejected: 0, codes: {}, contract: [], wins: 0 };
  }
  const bots = new Map<StrategyId, Bot>();
  const botFor = (s: StrategyId): Bot => {
    let b = bots.get(s);
    if (!b) bots.set(s, (b = o.bots?.[s] ?? createBot(s)));
    return b;
  };
  const done = new Map<PlayerId, Set<string>>(ids.map((id) => [id, new Set<string>()]));
  const stepOf = new Map<string, number>();
  const memo = new Map<PlayerId, BotMemo | null>(ids.map((id) => [id, null]));
  const maxSteps = o.maxSteps ?? 200_000;
  const maxRounds = o.maxRounds ?? 300;

  /** Fire every deadline due at or before t, then move the clock to t. */
  const advanceTo = (t: number): void => {
    for (;;) {
      const d = nextDeadlines(state)[0];
      if (!d || d.at > t) break;
      now = Math.max(now, d.at);
      send({ actor: "system", cmd: { type: "Timeout", timerToken: d.timerToken } });
    }
    now = Math.max(now, t);
  };

  const order = (): PlayerId[] => {
    const cur = state.turn.player ? boardSel.findPlayer(state, state.turn.player) : undefined;
    const sorted = [...state.players].sort((a, b) => a.seat - b.seat);
    if (!cur) return sorted.map((p) => p.id);
    return [cur, ...boardSel.seatOrderAfter(state, cur.seat)].map((p) => p.id);
  };

  while (boardSel.inGame(state) && steps < maxSteps && state.turn.round <= maxRounds) {
    let acted = false;
    for (const me of order()) {
      const pr = promptFor(state, me, now, done.get(me)!);
      if (!pr) continue;
      const s = strategies[me]!;
      const sk = `${me}|${pr.key}`;
      const step = stepOf.get(sk) ?? 0;
      const input = makeInput(state, me, now, pr, step, seed, memo.get(me) ?? null);
      const out = botFor(s).decide(input);
      o.onAsk?.(input, out, s, state);
      if (out.memo !== undefined) memo.set(me, out.memo);
      const st = stats[s]!;
      if (!out.cmd || step >= 12) {
        done.get(me)!.add(pr.key);
        continue;
      }
      const ce = contractError(input, out.cmd);
      if (ce) st.contract.push(ce);
      let cmd = out.cmd;
      if (cmd.type === "Roll" && (state.phase.t === "awaitRoll" || state.phase.t === "cellDecision") && now < state.phase.opensAt) {
        advanceTo(state.phase.opensAt);
        // The occasion may have passed while waiting (a timeout fired).
        if (promptFor(state, me, now, done.get(me)!)?.key !== pr.key) {
          acted = true;
          break;
        }
        cmd = { type: "Roll", stepId: state.stepId };
      }
      st.sent++;
      const r = send({ actor: me, cmd });
      if (r.ok) {
        stepOf.set(sk, step + 1);
        advanceTo(now + THINK_MS);
      } else {
        st.rejected++;
        st.codes[r.error.code] = (st.codes[r.error.code] ?? 0) + 1;
        if (r.error.code === "NOT_YET") notYet++;
        done.get(me)!.add(pr.key);
      }
      acted = true;
      break;
    }
    if (acted) continue;
    const d = nextDeadlines(state)[0];
    if (!d) throw new Error(`dead end at step ${steps}`);
    advanceTo(d.at);
  }

  const ph = state.phase;
  const ended = ph.t === "gameOver" && ph.reason === "lastStanding";
  if (ph.t === "gameOver") for (const w of ph.winners) stats[strategies[w]!]!.wins++;
  return {
    state,
    ended,
    reason: ph.t === "gameOver" ? ph.reason : null,
    rounds: state.turn.round,
    steps,
    minutes: (now - startedAt) / 60_000,
    afkRemovals,
    autoActions,
    notYet,
    strategies,
    stats,
    firstSetRound,
  };
}
