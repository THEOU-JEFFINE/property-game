import { evolve } from "./evolve";
import type { Rng } from "./rng";
import type { BoardDef, ContentPort, GameEvent, GameState, Player, PlayerId, RuleErrorCode, ServerSecret } from "./types";

export interface DecideCtx {
  /** Room wall-clock ms, never decreasing within a room. */
  now: number;
  rng: Rng;
  content: ContentPort;
  /** Pacing floor override (presentation timing table). Default: pacing.ts. */
  animBudgetMs?: ((events: readonly GameEvent[]) => number) | undefined;
}

/** Thrown by reject(); decide() turns it into { ok: false }. Anything else thrown is a bug. */
export class RuleFailure extends Error {
  constructor(
    readonly code: RuleErrorCode,
    msg: string,
  ) {
    super(msg);
  }
}

export function reject(code: RuleErrorCode, msg: string): never {
  throw new RuleFailure(code, msg);
}

/**
 * The working copy one decide() call builds on. Helpers append events with emit(), which
 * folds each one through evolve at once, so later checks see the updated state. A rule
 * failure anywhere throws and the whole Tx is dropped. The secret is replaced, never mutated.
 */
export class Tx {
  state: GameState;
  secret: ServerSecret;
  readonly events: GameEvent[] = [];
  /** Key of the top interrupt (or "turn") when the Tx started; finalize uses it to spot an uncovered deadline. */
  readonly startTopKey: string;

  constructor(
    state: GameState,
    secret: ServerSecret,
    readonly ctx: DecideCtx,
  ) {
    this.state = state;
    this.secret = secret;
    this.startTopKey = topKey(state);
  }

  get now(): number {
    return this.ctx.now;
  }

  emit(...evs: GameEvent[]): void {
    for (const ev of evs) {
      this.events.push(ev);
      this.state = evolve(this.state, ev);
    }
  }

  /** The board; throws (a bug) when called in the lobby. */
  get board(): BoardDef {
    const b = this.state.board;
    if (!b) throw new Error("no board in the lobby");
    return b;
  }

  player(id: PlayerId): Player {
    const p = this.state.players.find((x) => x.id === id);
    if (!p) throw new Error(`no player ${id}`);
    return p;
  }

  /** A fresh engine id ("T7", "A8", "D9"). The event that carries it raises state.nextNo. */
  newId(prefix: "T" | "A" | "D"): string {
    return `${prefix}${this.state.nextNo}`;
  }
}

/** "turn" when the stack is empty, else "<kind>:<id>" of the top interrupt. */
export function topKey(state: GameState): string {
  const top = state.pending[state.pending.length - 1];
  if (!top) return "turn";
  switch (top.kind) {
    case "auction":
      return `auction:${top.auction.id}`;
    case "debt":
      return `debt:${top.debt.id}`;
    case "mortgageTransfer":
      return `mt:${top.player}`;
  }
}
