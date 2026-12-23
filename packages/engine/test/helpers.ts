import {
  createTestRng,
  decide,
  fold,
  initialSecret,
  initialState,
  type DecideInput,
  type GameEvent,
  type GameState,
  type Rng,
  type ServerSecret,
} from "../src";

/** A tiny in-memory "server": state, secret, clock and rng. */
export class Table {
  state: GameState;
  secret: ServerSecret = initialSecret();
  now = 1_000_000;
  rng: Rng;
  log: GameEvent[][] = [];

  constructor(seed = 1, turnMs = 30_000) {
    this.state = initialState({ gameId: "g1", turnMs, maxSeats: 12, minPlayers: 1 });
    this.rng = createTestRng(seed);
  }

  run(input: DecideInput) {
    const res = decide(this.state, this.secret, input, { now: this.now, rng: this.rng });
    if (res.ok) {
      this.state = fold(this.state, res.events);
      this.secret = res.secret;
      if (res.events.length) this.log.push(res.events);
    }
    return res;
  }

  ok(input: DecideInput): GameEvent[] {
    const res = this.run(input);
    if (!res.ok) throw new Error(`expected ok, got ${res.error.code}: ${res.error.msg}`);
    return res.events;
  }

  /** Adds n players, connects them, and starts. */
  start(n: number) {
    for (let i = 0; i < n; i++) this.ok({ actor: "system", cmd: { type: "AddPlayer", name: `p${i}` } });
    for (let i = 0; i < n; i++) this.ok({ actor: "system", cmd: { type: "PlayerConnection", seat: i, connected: true } });
    this.ok({ actor: 0, cmd: { type: "Start" } });
    return this;
  }
}

export function deepFreeze<T>(o: T): T {
  if (o && typeof o === "object" && !Object.isFrozen(o)) {
    Object.freeze(o);
    for (const v of Object.values(o)) deepFreeze(v);
  }
  return o;
}
