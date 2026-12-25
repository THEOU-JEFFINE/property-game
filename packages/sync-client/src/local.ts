// In-process server for hot-seat play, the tutorial and tests (docs/stage2-design.md §10.4).
// The only place outside the server that runs decide. Every seat gets a GameTransport that
// folds its own redacted events, like a real client, and checks its hash at checkpoints.
import {
  createTestRng,
  decide,
  fold,
  initialSecret,
  initialState,
  isHashCheckpoint,
  nextTimer,
  projectFor,
  redactFor,
  stateHash,
  type Command,
  type ContentPort,
  type GameEvent,
  type GameState,
  type PlayerId,
  type Rng,
  type RulesChoice,
  type ServerSecret,
  type SystemCommand,
  type Viewer,
} from "@game/engine";
import type { AckMsg, ErrorCode, NoticeMsg, You } from "@game/protocol";
import { Emitter, type Unsub } from "./emitter";
import { HashMismatchError, TransportClosedError } from "./errors";
import { randomId } from "./ids";
import type { GameTransport, StateInfo, Status, TransportSnapshot } from "./transport";

export interface LocalOptions {
  /** Boards and presets (sync-client may not import @game/content). */
  content: ContentPort;
  /** 1-12 names; seat order. The first is the host. */
  names: string[];
  rulesChoice?: RulesChoice;
  /** RNG seed. Random when absent. */
  seed?: number;
  /** Room clock. Default Date.now. */
  now?: () => number;
  animBudgetMs?: (events: readonly GameEvent[]) => number;
  /** Arm a real setTimeout on the next deadline (default true). Tests turn it off and call fireDue(). */
  autoTimers?: boolean;
}

interface Entry {
  seq: number;
  events: GameEvent[];
  by?: number;
}

/** What a hot-seat table keeps in localStorage so a reload can carry on (JSON-safe). */
export interface LocalSave {
  v: 1;
  seed: number;
  seq: number;
  /** now() when saved; the restore shifts every deadline by the time the page was gone. */
  savedAt: number;
  state: GameState;
  secret: ServerSecret;
}

export const isLocalSave = (x: unknown): x is LocalSave => {
  const o = x as Partial<LocalSave> | null;
  return !!o && o.v === 1 && Number.isInteger(o.seed) && Number.isInteger(o.seq) && typeof o.savedAt === "number" && !!o.state && !!o.secret;
};

const TIMER_BACKOFF_MS = 1_000;

/**
 * Holds the full state and secret and one Rng for its whole life (a new Rng per call would
 * replay the same draws). save() and restore() carry a game over a page reload; the restored
 * Rng is seeded from (seed, seq), so draws after a reload differ from an unbroken game.
 */
export class LocalTransport {
  private state: GameState;
  private secret: ServerSecret;
  private readonly rng: Rng;
  private readonly now: () => number;
  private readonly views = new Set<LocalView>();
  private seqNo = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  /** Every accepted batch, for debugging and replay. */
  readonly log: Entry[] = [];
  readonly seed: number;

  private constructor(
    private readonly opts: LocalOptions,
    seed: number,
    saved?: LocalSave,
  ) {
    this.seed = seed;
    this.now = opts.now ?? (() => Date.now());
    if (saved) {
      this.rng = createTestRng((Math.imul(seed, 0x9e3779b1) ^ saved.seq) >>> 0);
      this.state = saved.state;
      this.secret = saved.secret;
      this.seqNo = saved.seq;
      return;
    }
    this.rng = createTestRng(seed);
    const choice = opts.rulesChoice ?? { preset: "auto" };
    const r = opts.content.resolveRules(choice, 1);
    if (!r.ok) throw new Error(`rules: ${r.msg}`);
    this.state = initialState({ gameId: `local-${randomId().slice(0, 8)}`, seedCommitment: "local", rulesChoice: choice, rules: r.rules });
    this.secret = initialSecret({ seedHex: seed.toString(16), saltHex: "00" });
  }

  /** Carries on a saved table. Deadlines move by the time since the save, so nothing times out for the reload. */
  static restore(opts: Omit<LocalOptions, "names" | "seed">, saved: LocalSave): LocalTransport {
    if (!isLocalSave(saved)) throw new Error("not a hot-seat save");
    const lt = new LocalTransport({ ...opts, names: [] }, saved.seed, structuredClone(saved));
    const gone = Math.round(lt.now() - saved.savedAt);
    if (gone > 0 && lt.state.phase.t !== "lobby" && lt.state.phase.t !== "gameOver") lt.system({ type: "RebaseTimers", deltaMs: gone });
    else lt.arm();
    return lt;
  }

  save(): LocalSave {
    return structuredClone({ v: 1, seed: this.seed, seq: this.seqNo, savedAt: this.now(), state: this.state, secret: this.secret });
  }

  static create(opts: LocalOptions): LocalTransport {
    if (opts.names.length < 1 || opts.names.length > 12) throw new Error("1-12 names");
    const seed = opts.seed ?? randomSeed();
    const lt = new LocalTransport(opts, seed);
    for (const name of opts.names) lt.addPlayer(name);
    return lt;
  }

  /** Seat a new player (lobby only) and connect them. Returns the playerId. */
  addPlayer(name: string): PlayerId {
    const playerId = `local-${this.state.players.length}-${randomId().slice(0, 6)}`;
    const r = this.system({ type: "AddPlayer", playerId, name });
    if (!r.ok) throw new Error(`AddPlayer: ${r.error.code} ${r.error.msg}`);
    this.system({ type: "PlayerConnection", player: playerId, connected: true });
    return playerId;
  }

  /** Seated players (lobby kicks remove them), seat order. */
  get players(): PlayerId[] {
    return this.state.players.filter((p) => p.status !== "left").map((p) => p.id);
  }

  get fullState(): GameState {
    return this.state;
  }

  get seq(): number {
    return this.seqNo;
  }

  serverNow(): number {
    return this.now();
  }

  seat(playerId: PlayerId): GameTransport {
    const p = this.state.players.find((x) => x.id === playerId);
    if (!p) throw new Error(`no player ${playerId}`);
    const v = new LocalView(this, playerId);
    this.views.add(v);
    return v;
  }

  spectator(): GameTransport {
    const v = new LocalView(this, "spectator");
    this.views.add(v);
    return v;
  }

  /** Mark a player connected or not (tests, "leave seat" in the debug board). */
  setConnected(playerId: PlayerId, connected: boolean): void {
    this.system({ type: "PlayerConnection", player: playerId, connected });
  }

  /** Runs every deadline that is due at now(). Returns how many Timeouts ran. */
  fireDue(): number {
    let n = 0;
    for (let i = 0; i < 1000; i++) {
      const t = nextTimer(this.state);
      if (!t || t.dueAt > this.now()) break;
      const before = this.seqNo;
      this.system({ type: "Timeout", timerToken: t.timerToken });
      n++;
      if (this.seqNo === before) break; // a stuck deadline: do not spin
    }
    return n;
  }

  close(): void {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    for (const v of this.views) v.markClosed();
  }

  // ---------- internals ----------

  /** @internal */
  projected(viewer: Viewer): GameState {
    return projectFor(this.state, viewer);
  }

  /** @internal */
  detach(v: LocalView) {
    this.views.delete(v);
  }

  /** @internal Runs a player command. */
  run(actor: PlayerId, cmd: Command): { ok: true; seq: number } | { ok: false; code: ErrorCode; msg: string } {
    if (this.closed) return { ok: false, code: "RETRY_LATER", msg: "closed" };
    let r;
    try {
      r = decide(this.state, this.secret, { actor, cmd }, this.ctx());
    } catch (err) {
      this.emitError(err instanceof Error ? err : new Error(String(err)));
      return { ok: false, code: "INTERNAL", msg: "engine error" };
    }
    if (!r.ok) return { ok: false, code: r.error.code, msg: r.error.msg };
    const by = this.state.players.find((p) => p.id === actor)?.seat;
    this.apply(r.events, r.secret, by);
    return { ok: true, seq: this.seqNo };
  }

  private ctx() {
    return { now: this.now(), rng: this.rng, content: this.opts.content, ...(this.opts.animBudgetMs ? { animBudgetMs: this.opts.animBudgetMs } : {}) };
  }

  private system(cmd: SystemCommand): { ok: true } | { ok: false; error: { code: string; msg: string } } {
    if (this.closed) return { ok: true };
    let r;
    try {
      r = decide(this.state, this.secret, { actor: "system", cmd }, this.ctx());
    } catch (err) {
      this.emitError(err instanceof Error ? err : new Error(String(err)));
      // A deadline whose handler throws would fire again at once: back off.
      this.arm(TIMER_BACKOFF_MS);
      return { ok: false, error: { code: "INTERNAL", msg: "engine error" } };
    }
    if (!r.ok) return r;
    if (r.events.length > 0) this.apply(r.events, r.secret, undefined);
    else this.arm();
    return { ok: true };
  }

  private apply(events: GameEvent[], secret: ServerSecret, by: number | undefined) {
    this.state = fold(this.state, events);
    this.secret = secret;
    this.seqNo++;
    const entry: Entry = by === undefined ? { seq: this.seqNo, events } : { seq: this.seqNo, events, by };
    this.log.push(entry);
    for (const v of [...this.views]) v.deliver(entry, redactFor(this.state, events, v.viewer));
    this.arm();
  }

  private arm(delayMs?: number) {
    if (this.opts.autoTimers === false || this.closed) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const t = nextTimer(this.state);
    if (!t && delayMs === undefined) return;
    const wait = Math.max(delayMs ?? 0, t ? t.dueAt - this.now() : 0);
    this.timer = setTimeout(() => {
      this.timer = null;
      const due = nextTimer(this.state);
      if (!due) return;
      if (due.dueAt > this.now()) return this.arm();
      this.system({ type: "Timeout", timerToken: due.timerToken });
    }, wait);
  }

  private emitError(err: Error) {
    for (const v of this.views) v.error(err);
  }
}

function randomSeed(): number {
  const b = new Uint32Array(1);
  globalThis.crypto.getRandomValues(b);
  return b[0]! >>> 1;
}

/** One seat's (or a spectator's) view of a LocalTransport. */
class LocalView implements GameTransport {
  status: Status = "live";
  seq: number;
  state: GameState | null;
  you: You | null;
  hashMismatches = 0;
  private paused: { cmdId: string; cmd: Command; resolve: (a: AckMsg) => void }[] = [];
  private readonly stateEv = new Emitter<[GameState, StateInfo]>();
  private readonly statusEv = new Emitter<[Status]>();
  private readonly noticeEv = new Emitter<[NoticeMsg]>();
  private readonly errorEv = new Emitter<[Error]>();
  private readonly changeEv = new Emitter<[]>();
  private snap: TransportSnapshot;

  constructor(
    private readonly host: LocalTransport,
    readonly viewer: Viewer,
  ) {
    this.state = host.projected(viewer);
    this.seq = host.seq;
    this.you = this.youOf(this.state);
    this.snap = { status: this.status, seq: this.seq, state: this.state, you: this.you };
  }

  private youOf(s: GameState): You {
    if (this.viewer === "spectator") return { kind: "spectator" };
    const p = s.players.find((x) => x.id === this.viewer);
    return { kind: "player", seat: p?.seat ?? 0, playerId: this.viewer, isHost: p !== undefined && p.seat === s.hostSeat };
  }

  /** @internal */
  deliver(entry: Entry, events: GameEvent[]) {
    if (this.status === "closed" || !this.state) return;
    this.state = fold(this.state, events);
    this.seq = entry.seq;
    if (isHashCheckpoint(entry.seq, events)) {
      const want = stateHash(this.host.projected(this.viewer));
      if (stateHash(projectFor(this.state, this.viewer)) !== want) {
        this.hashMismatches++;
        this.errorEv.emit(new HashMismatchError(entry.seq, want, stateHash(this.state)));
        this.state = this.host.projected(this.viewer);
      }
    }
    this.you = this.youOf(this.state);
    this.touch();
    this.stateEv.emit(this.state, { seq: this.seq, events, snapshot: false });
    const kicked = this.viewer !== "spectator" && events.some((e) => (e.e === "PlayerLeftLobby" || e.e === "PlayerRemoved") && e.player === this.viewer && e.reason === "kicked");
    if (kicked) this.noticeEv.emit({ kind: "kicked" });
    if (events.some((e) => e.e === "GameResumed")) this.resendPaused();
  }

  /** @internal */
  error(err: Error) {
    this.errorEv.emit(err);
  }

  /** @internal */
  markClosed() {
    if (this.status === "closed") return;
    this.status = "closed";
    this.touch();
    this.statusEv.emit(this.status);
    for (const p of this.paused) p.resolve({ cmdId: p.cmdId, ok: false, error: { code: "RETRY_LATER", msg: "closed" } });
    this.paused = [];
  }

  send(cmd: Command): { cmdId: string; ack: Promise<AckMsg> } {
    if (this.status === "closed") throw new TransportClosedError("closed");
    if (this.viewer === "spectator") throw new Error("spectators cannot send commands");
    const cmdId = randomId();
    const ack = new Promise<AckMsg>((resolve) => {
      // Async like the network: the caller sees its ack after the state change.
      queueMicrotask(() => this.exec(cmdId, cmd, resolve));
    });
    return { cmdId, ack };
  }

  private exec(cmdId: string, cmd: Command, resolve: (a: AckMsg) => void) {
    const r = this.host.run(this.viewer as PlayerId, cmd);
    if (r.ok) return resolve({ cmdId, ok: true, seq: r.seq });
    // PAUSED is transient: held until GameResumed, like ColyseusTransport.
    if (r.code === "PAUSED") return void this.paused.push({ cmdId, cmd, resolve });
    resolve({ cmdId, ok: false, error: { code: r.code, msg: r.msg } });
  }

  private resendPaused() {
    const list = this.paused;
    this.paused = [];
    for (const p of list) queueMicrotask(() => this.exec(p.cmdId, p.cmd, p.resolve));
  }

  onState(cb: (s: GameState, info: StateInfo) => void): Unsub {
    return this.stateEv.on(cb);
  }
  onStatus(cb: (s: Status) => void): Unsub {
    const off = this.statusEv.on(cb);
    cb(this.status);
    return off;
  }
  onNotice(cb: (n: NoticeMsg) => void): Unsub {
    return this.noticeEv.on(cb);
  }
  onError(cb: (e: Error) => void): Unsub {
    return this.errorEv.on(cb);
  }
  subscribe(cb: () => void): Unsub {
    return this.changeEv.on(cb);
  }
  getSnapshot(): TransportSnapshot {
    return this.snap;
  }
  serverNow(): number {
    return this.host.serverNow();
  }
  sync(): void {
    // Nothing to fetch: the local state is always current.
  }
  takeover(): Promise<void> {
    return Promise.resolve();
  }
  close(): Promise<void> {
    this.markClosed();
    this.host.detach(this);
    return Promise.resolve();
  }

  private touch() {
    this.snap = { status: this.status, seq: this.seq, state: this.state, you: this.you };
    this.changeEv.emit();
  }
}
