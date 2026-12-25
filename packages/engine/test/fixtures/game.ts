// Test table: a tiny in-memory server around decide/evolve, plus builders that put a
// game straight into any state by folding events (no decide needed, so every group can
// test before the lobby code exists).
import {
  createTestRng,
  decide,
  fold,
  initialSecret,
  initialState,
  rulesHashOf,
  type BoardDef,
  type Command,
  type ContentPort,
  type DecideInput,
  type DecideResult,
  type GameEvent,
  type GameState,
  type HouseRules,
  type PlayerId,
  type Rng,
  type ServerSecret,
  type SystemCommand,
} from "../../src";
import { TEST_BOARD } from "./board";
import { testContent, testRules } from "./rules";

export const T0 = 1_000_000;

/** Rng that returns queued values first (each must be < n), then falls back to a seeded one. */
export function scriptedRng(values: number[], seed = 1): Rng & { push(...v: number[]): void } {
  const q = [...values];
  const fallback = createTestRng(seed);
  return {
    int(n: number) {
      const v = q.shift();
      if (v === undefined) return fallback.int(n);
      if (v >= n) throw new Error(`scripted ${v} >= ${n}`);
      return v;
    },
    push: (...v: number[]) => void q.push(...v),
  };
}

/** Dice faces 1-6 as rng values (d - 1). */
export const dice = (...faces: number[]): number[] => faces.map((f) => f - 1);

export interface TableOpts {
  players?: number;
  rules?: Partial<HouseRules>;
  board?: BoardDef;
  seed?: number;
  /** All players connected (default true). */
  connected?: boolean;
}

export const pid = (seat: number): PlayerId => `p${seat}`;

export class Table {
  state: GameState;
  secret: ServerSecret;
  now = T0;
  rng: Rng & { push(...v: number[]): void };
  content: ContentPort;
  log: GameEvent[][] = [];

  constructor(state: GameState, secret: ServerSecret, content: ContentPort, seed = 1) {
    this.state = state;
    this.secret = secret;
    this.content = content;
    this.rng = scriptedRng([], seed);
  }

  /** A lobby with n joined players (folded events, no decide). */
  static lobby(o: TableOpts = {}): Table {
    const rules = testRules(o.rules);
    const content = testContent(rules);
    let s = initialState({ gameId: "g1", seedCommitment: "c0", rulesChoice: { preset: "test" }, rules });
    const n = o.players ?? 4;
    const evs: GameEvent[] = [];
    for (let i = 0; i < n; i++) {
      evs.push({ e: "PlayerJoined", player: { id: pid(i), seat: i, name: `P${i}`, color: `#00000${i.toString(16)}`, tokenStyle: `t${i}`, initials: `P${i}` }, at: T0 });
      if (o.connected !== false) evs.push({ e: "ConnectionChanged", player: pid(i), connected: true, at: T0, removeAt: null });
    }
    s = fold(s, evs);
    return new Table(s, initialSecret({ seedHex: "00", saltHex: "11" }), content, o.seed ?? 1);
  }

  /** A started game, p0 to roll, decks in board order (front first). */
  static game(o: TableOpts = {}): Table {
    const t = Table.lobby(o);
    const board = o.board ?? TEST_BOARD;
    const rules = t.state.rules;
    t.apply([
      { e: "GameStarted", order: t.state.players.map((p) => p.id), board, rules, rulesHash: rulesHashOf(rules), seedCommitment: "c0", startedAt: T0, endAt: null },
      { e: "DeckShuffled", deck: "deckA", count: board.decks.deckA.length },
      { e: "DeckShuffled", deck: "deckB", count: board.decks.deckB.length },
      { e: "TurnStarted", player: pid(0), round: 1, opensAt: T0, budgetAt: T0 + rules.timers.turnBudgetMs },
      { e: "PhaseChanged", phase: { t: "awaitRoll", player: pid(0), opensAt: T0 }, stepId: 1, deadlineAt: T0 + rules.timers.rollMs },
    ]);
    t.secret = { ...t.secret, deckOrder: { deckA: board.decks.deckA.map((c) => c.id), deckB: board.decks.deckB.map((c) => c.id) } };
    return t;
  }

  /** Fold events straight in (test setup, no rules checks). */
  apply(evs: GameEvent[]): this {
    this.state = fold(this.state, evs);
    return this;
  }

  /** Give a property to a player, optionally with buildings / mortgaged. */
  own(idx: number, owner: PlayerId, o: { small?: number; large?: boolean; mortgaged?: boolean } = {}): this {
    const evs: GameEvent[] = [{ e: "OwnershipTransferred", idx, from: null, to: owner }];
    if (o.small || o.large) {
      const bank = this.state.bank;
      evs.push({ e: "BuildingChanged", idx, small: o.small ?? 0, large: !!o.large, bankSmall: bank.small - (o.small ?? 0), bankLarge: bank.large - (o.large ? 1 : 0), reason: "build" });
    }
    if (o.mortgaged) evs.push({ e: "MortgageChanged", idx, mortgaged: true, amount: 0 });
    return this.apply(evs);
  }

  setCash(player: PlayerId, cash: number): this {
    const p = this.state.players.find((x) => x.id === player)!;
    const d = cash - p.cash;
    if (d === 0) return this;
    return this.apply([{ e: "MoneyTransferred", from: d > 0 ? "bank" : player, to: d > 0 ? player : "bank", amount: Math.abs(d), reason: "test" }]);
  }

  moveTo(player: PlayerId, idx: number): this {
    const p = this.state.players.find((x) => x.id === player)!;
    return this.apply([{ e: "TokenMoved", player, from: p.position, to: idx, path: [idx], mode: "jump" }]);
  }

  /** decide + fold on success. */
  run(actor: PlayerId | "system", cmd: Command | SystemCommand): DecideResult {
    const input: DecideInput = actor === "system" ? { actor: "system", cmd: cmd as SystemCommand } : { actor, cmd: cmd as Command };
    const res = decide(this.state, this.secret, input, { now: this.now, rng: this.rng, content: this.content });
    if (res.ok) {
      this.state = fold(this.state, res.events);
      this.secret = res.secret;
      this.log.push(res.events);
    }
    return res;
  }

  /** run and expect success; returns the events. */
  ok(actor: PlayerId | "system", cmd: Command | SystemCommand): GameEvent[] {
    const res = this.run(actor, cmd);
    if (!res.ok) throw new Error(`${cmd.type} rejected: ${res.error.code} ${res.error.msg}`);
    return res.events;
  }

  player(id: PlayerId) {
    return this.state.players.find((p) => p.id === id)!;
  }

  get stepId(): number {
    return this.state.stepId;
  }
}
