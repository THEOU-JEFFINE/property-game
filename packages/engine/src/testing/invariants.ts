// Group D: the invariants checked after every driver step (docs/stage2-design.md §11.3).
// Shared by the engine property tests and tools/sim. Pure.
import { activeConnected, groupMembers, level, playerAtSeat, topInterrupt } from "../board";
import { decide } from "../decide";
import { nextDeadlines } from "../deadlines";
import { TURN_PHASES } from "../flow";
import { stateHash } from "../hash";
import { legalActions } from "../legal";
import { fold } from "../evolve";
import { projectFor, redactFor } from "../project";
import { createTestRng, type Rng } from "../rng";
import type { ContentPort, GameEvent, GameState, Viewer } from "../types";
import type { DriverStep } from "./driver";

export interface InvariantOpts {
  content: ContentPort;
  /** Seed for the sampling choices (which legal command to re-check). */
  seed?: number | undefined;
  /** Re-check one legal command every this many steps (0 = never). Default 1. */
  legalEvery?: number | undefined;
  /** Check every viewer's projection every this many steps (0 = never). Default 1. */
  viewsEvery?: number | undefined;
  /**
   * Convergence oracle: every viewer folds its redacted events onto its projected start and
   * must match projectFor of the server state. Default off.
   */
  converge?: boolean | undefined;
  /** Compare the folded views every this many steps, and at gameOver. Default viewsEvery. */
  convergeEvery?: number | undefined;
}

/** First path holding undefined, NaN or Infinity, or null (JSON-safe). */
export function jsonUnsafePath(v: unknown, path = "$"): string | null {
  if (v === undefined) return path;
  if (typeof v === "number") return Number.isFinite(v) ? null : path;
  if (v === null || typeof v !== "object") return null;
  if (Array.isArray(v)) {
    for (let i = 0; i < v.length; i++) {
      const p = jsonUnsafePath(v[i], `${path}[${i}]`);
      if (p) return p;
    }
    return null;
  }
  for (const k of Object.keys(v).sort()) {
    const p = jsonUnsafePath((v as Record<string, unknown>)[k], `${path}.${k}`);
    if (p) return p;
  }
  return null;
}

/** Plain-data deep equality (objects, arrays, primitives). */
export function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  return ka.every((k) => Object.hasOwn(b, k) && deepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}

function hasKey(v: unknown, keys: ReadonlySet<string>): boolean {
  if (v === null || typeof v !== "object") return false;
  if (Array.isArray(v)) return v.some((x) => hasKey(x, keys));
  const o = v as Record<string, unknown>;
  return Object.keys(o).some((k) => (keys.has(k) && o[k] !== undefined) || hasKey(o[k], keys));
}

const SECRET_KEYS: ReadonlySet<string> = new Set(["deckOrder", "seedReveal"]);

/**
 * Tracks money minted and burnt by the bank across steps, and checks every invariant of
 * §11.3 after each step. check() returns the violations (empty when all hold).
 */
export class InvariantChecker {
  /** Σ starting cash + Σ (bank -> anyone) - Σ (anyone -> bank), from events. */
  private minted = 0;
  private steps = 0;
  private readonly pick: Rng;
  /** Each viewer's folded state, for the convergence oracle. */
  private readonly folded = new Map<Viewer, GameState>();

  constructor(private readonly opts: InvariantOpts) {
    this.pick = createTestRng((opts.seed ?? 1) >>> 0);
  }

  check(state: GameState, step: DriverStep): string[] {
    this.steps++;
    const out: string[] = [];
    const { result, input } = step;
    if (result.ok) this.track(result.events);

    // 7. A due Timeout (the driver only sends due ones) makes progress and its token leaves the list.
    if (input.actor === "system" && input.cmd.type === "Timeout") {
      const token = input.cmd.timerToken;
      if (!result.ok) out.push(`7: Timeout ${token} rejected: ${result.error.code}`);
      else if (result.events.length === 0) out.push(`7: Timeout ${token} made no events`);
      else if (nextDeadlines(state).some((d) => d.timerToken === token)) out.push(`7: Timeout ${token} still listed`);
    }
    if (!result.ok) {
      // The driver only sends legal commands; a rejection of one is a legalActions bug (6).
      if (input.actor !== "system") out.push(`6: legal ${input.cmd.type} by ${input.actor} rejected: ${result.error.code} ${result.error.msg}`);
      return out;
    }

    out.push(...this.money(state), ...this.stock(state), ...this.even(state, step), ...this.liveness(state));
    out.push(...this.sentEvents(state, step));

    // 8. JSON-safe state. The board never changes after GameStarted, so it is walked only then.
    const started = result.events.some((e) => e.e === "GameStarted");
    const bad = jsonUnsafePath(started ? state : { ...state, board: null });
    if (bad) out.push(`8: not JSON-safe at ${bad}`);

    const legalEvery = this.opts.legalEvery ?? 1;
    if (legalEvery > 0 && this.steps % legalEvery === 0) out.push(...this.legalAccepted(state, step));
    const viewsEvery = this.opts.viewsEvery ?? 1;
    if (viewsEvery > 0 && this.steps % viewsEvery === 0) {
      // 8. Serialize then parse gives the same state.
      if (!deepEqual(JSON.parse(JSON.stringify(state)), state)) out.push("8: JSON round trip changed the state");
      out.push(...this.views(state));
    }
    const convergeEvery = this.opts.convergeEvery ?? viewsEvery;
    if (this.opts.converge && ((convergeEvery > 0 && this.steps % convergeEvery === 0) || state.phase.t === "gameOver")) out.push(...this.converged(state));
    return out;
  }

  /**
   * 9, on what is sent: per viewer, the redacted events of this step hold no secret (the seed
   * reveal only in GameEnded, once the game is over) and, with privateTrades, no TradeUpdated
   * of a trade the viewer is not a party to. Also folds them for the convergence oracle.
   */
  private sentEvents(state: GameState, step: DriverStep): string[] {
    if (!step.result.ok) return [];
    const events = step.result.events;
    const out: string[] = [];
    for (const ev of events) {
      const rest = ev.e === "GameEnded" ? { ...ev, seedReveal: undefined } : ev;
      if (hasKey(rest, SECRET_KEYS)) out.push(`9: secret key in event ${ev.e}`);
      if (ev.e === "GameEnded" && state.phase.t !== "gameOver") out.push("9: seed reveal before the game is over");
    }
    const viewers: Viewer[] = [...state.players.map((p) => p.id), "spectator"];
    for (const v of viewers) {
      const sent = redactFor(state, events, v);
      if (sent.length !== events.length) out.push(`9: ${v} got ${sent.length} events, not ${events.length}`);
      if (state.rules.privateTrades) {
        for (const ev of sent) if (ev.e === "TradeUpdated" && (v === "spectator" || (ev.trade.from !== v && ev.trade.to !== v))) out.push(`9: ${v} was sent private trade ${ev.trade.id}`);
      }
      if (this.opts.converge) this.folded.set(v, fold(this.folded.get(v) ?? projectFor(step.before, v), sent));
    }
    return out;
  }

  /** Convergence oracle: each viewer's folded state equals the server's projection for it. */
  private converged(state: GameState): string[] {
    const out: string[] = [];
    for (const [v, view] of this.folded) if (stateHash(view) !== stateHash(projectFor(state, v))) out.push(`10 (convergence): viewer ${v} diverged`);
    return out;
  }

  private track(events: readonly GameEvent[]): void {
    for (const ev of events) {
      if (ev.e === "GameStarted") this.minted += ev.rules.startingCash * ev.order.length;
      else if (ev.e === "SalaryPaid") this.minted += ev.amount;
      else if (ev.e === "MoneyTransferred") {
        if (ev.from === "bank") this.minted += ev.amount;
        if (ev.to === "bank") this.minted -= ev.amount;
      }
    }
  }

  /** 1 and 4: money conserved, integers, never negative. */
  private money(s: GameState): string[] {
    const out: string[] = [];
    let sum = s.bank.jackpot;
    for (const p of s.players) {
      sum += p.cash;
      if (!Number.isInteger(p.cash) || p.cash < 0) out.push(`4: ${p.id} cash ${p.cash}`);
    }
    if (!Number.isInteger(s.bank.jackpot) || s.bank.jackpot < 0) out.push(`4: jackpot ${s.bank.jackpot}`);
    if (sum !== this.minted) out.push(`1: money ${sum} != ${this.minted}`);
    return out;
  }

  /** 2: bank stock + buildings on the board = rules.stock. */
  private stock(s: GameState): string[] {
    if (!s.board) return [];
    const out: string[] = [];
    let small = s.bank.small;
    let large = s.bank.large;
    for (const k of Object.keys(s.properties)) {
      const p = s.properties[Number(k)]!;
      small += p.small;
      large += p.large ? 1 : 0;
      if (p.large && p.small !== 0) out.push(`2: property ${k} large with small ${p.small}`);
    }
    if (small !== s.rules.stock.small) out.push(`2: small ${small} != ${s.rules.stock.small}`);
    if (large !== s.rules.stock.large) out.push(`2: large ${large} != ${s.rules.stock.large}`);
    if (s.bank.small < 0 || s.bank.large < 0) out.push(`2: negative stock ${s.bank.small}/${s.bank.large}`);
    return out;
  }

  /** 3: even building, except a group still uneven after a shortage break. */
  private even(s: GameState, step: DriverStep): string[] {
    const b = s.board;
    if (!b || !s.rules.evenBuilding) return [];
    const out: string[] = [];
    for (const g of Object.keys(b.groups).sort()) {
      if (step.shortageBroken.has(g)) continue;
      const lv = groupMembers(b, g).map((i) => level(s.properties[i]!));
      if (Math.max(...lv) - Math.min(...lv) > 1) out.push(`3: group ${g} uneven ${lv.join(",")}`);
    }
    return out;
  }

  /** 5 and 11: no dead ends; the turn and the top interrupt always have a live deadline. */
  private liveness(s: GameState): string[] {
    if (s.phase.t === "lobby" || s.phase.t === "gameOver") return [];
    const out: string[] = [];
    const ds = nextDeadlines(s);
    if (s.pause) {
      if (s.pause.reason === "host") {
        const h = playerAtSeat(s, s.hostSeat);
        const hostCan = !!h && h.status === "active" && h.conn.connected;
        if (!hostCan && !ds.some((d) => d.kind === "hostMigrate")) out.push("5: host pause with no host able to resume and no migration");
      } else if (activeConnected(s).length > 0) out.push("5: noHumans pause while an active player is connected");
      return out;
    }
    if (activeConnected(s).length === 0) out.push("11: not paused but no active player connected");
    if (ds.length === 0) out.push(`5: no deadline in ${s.phase.t}`);
    const top = topInterrupt(s);
    if (!top) {
      if (s.phase.t === "resolvingLanding") out.push("5: resolvingLanding with an empty stack");
      if (TURN_PHASES.has(s.phase.t) && s.turn.deadlineAt === null) out.push(`5: ${s.phase.t} with no turn deadline`);
    } else {
      const kind = top.kind;
      const ref = kind === "auction" ? top.auction.id : kind === "debt" ? top.debt.id : top.player;
      if (!ds.some((d) => d.kind === kind && d.ref === ref)) out.push(`5: top ${kind} ${ref} has no deadline`);
    }
    return out;
  }

  /** 6: one sampled legal command, re-run at the same now, is accepted. */
  private legalAccepted(s: GameState, step: DriverStep): string[] {
    const live = s.players.filter((p) => p.status !== "left");
    if (live.length === 0) return [];
    const p = live[this.pick.int(live.length)]!;
    const cmds = legalActions(s, p.id, step.now);
    if (cmds.length === 0) return [];
    const cmd = cmds[this.pick.int(cmds.length)]!;
    const res = decide(s, step.secret, { actor: p.id, cmd }, { now: step.now, rng: createTestRng(this.pick.int(2 ** 31)), content: this.opts.content });
    return res.ok ? [] : [`6: legal ${cmd.type} by ${p.id} rejected: ${res.error.code} ${res.error.msg} (${JSON.stringify(cmd)})`];
  }

  /** 9: no secret in any view, private trades only to their parties, projectFor idempotent. */
  private views(s: GameState): string[] {
    const out: string[] = [];
    // A view only ever drops trades, so the secret-key walk of the full state covers every view.
    if (hasKey(s, SECRET_KEYS)) out.push("9: secret key in the state");
    const keys = Object.keys(s) as (keyof GameState)[];
    const viewers: Viewer[] = [...s.players.map((p) => p.id), "spectator"];
    for (const v of viewers) {
      const view = projectFor(s, v);
      if (view === s) continue;
      // Everything but trades must be the server's own (same objects); trades only the viewer's.
      if (keys.some((k) => k !== "trades" && view[k] !== s[k]) || Object.keys(view).length !== keys.length) out.push(`9: view of ${v} changed more than trades`);
      if (s.rules.privateTrades) {
        for (const id of Object.keys(view.trades)) {
          const t = view.trades[id]!;
          if (v === "spectator" || (t.from !== v && t.to !== v)) out.push(`9: ${v} sees private trade ${id}`);
        }
      }
      if (stateHash(projectFor(view, v)) !== stateHash(view)) out.push(`9: projectFor not idempotent for ${v}`);
    }
    return out;
  }
}
