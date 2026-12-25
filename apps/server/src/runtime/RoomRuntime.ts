// Framework-free room (docs/stage1-design.md §6-11, docs/stage2-design.md §10.2). No Colyseus import.
// Every entry point except ping goes through one synchronous FIFO queue, so commands,
// timers, presence changes and REST seat claims never interleave.
import { contentPort } from "@game/content";
import type { NewJournalRow, NewSeatRow } from "@game/db";
import {
  ENGINE_VERSION,
  boardSel,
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
  type DecideInput,
  type GameEvent,
  type GameState,
  type InitConfig,
  type PlayerId,
  type RuleError,
  type RulesChoice,
  type ServerSecret,
  type SystemCommand,
  type Viewer,
} from "@game/engine";
import {
  Close,
  CmdMsg,
  Hello,
  HelloVersionProbe,
  Limits,
  MAX_MESSAGE_BYTES,
  Msg,
  PingMsg,
  PROTOCOL_VERSION,
  SeatToken,
  SyncMsg,
  TRANSIENT_ERRORS,
  isSupportedProtocol,
  type AckMsg,
  type Cause,
  type ErrorCode,
  type EvBatch,
  type EvMsg,
  type RoomStatus,
  type Welcome,
  type You,
} from "@game/protocol";
import { randomUUID } from "node:crypto";
import { newSalt, newSeed, seedCommitment } from "../crypto/hmacRng";
import { hashToken, matchTokenHash, newSeatToken } from "../crypto/tokens";
import type { CommitExtra, Conn, Log, MonotonicClock, Persistence, RngFactory, RuntimeHooks, Scheduler, SecretBox, TicketSigner, TimerHandle } from "./ports";

export interface RuntimeLimits {
  helloTimeoutMs: number;
  ringSize: number;
  snapshotThreshold: number;
  snapshotEvery: number;
  snapshotsKept: number;
  syncMinIntervalMs: number;
  cmdRatePerSec: number;
  cmdBurst: number;
  dedupeLru: number;
  rebaseGraceMs: number;
  disconnectGraceMs: number;
  restoreGraceMs: number;
  maxSpectators: number;
  ticketTtlMs: number;
  /** Backoff for re-running system duties after a failed commit: first delay, doubling to the cap. */
  retryMinMs: number;
  retryMaxMs: number;
  /** While a turn timer runs, rooms.updated_at is refreshed this often so a crash's downtime can be measured. */
  heartbeatMs: number;
  /** Per-seat bucket for commands that end up stored as rejections (each one is an fsynced insert). */
  rejectRatePerSec: number;
  rejectBurst: number;
  /** Stored rejections kept per seat; older ones are pruned. */
  rejectedKeptPerSeat: number;
  /** Fixed animation budget for the pacing floor (tests); null = the engine default. */
  animBudgetMs: number | null;
}

export const DEFAULT_LIMITS: RuntimeLimits = {
  helloTimeoutMs: Limits.HELLO_TIMEOUT_MS,
  ringSize: Limits.RING_SIZE,
  snapshotThreshold: Limits.SNAPSHOT_THRESHOLD,
  snapshotEvery: Limits.SNAPSHOT_EVERY,
  snapshotsKept: Limits.SNAPSHOTS_KEPT,
  syncMinIntervalMs: Limits.SYNC_MIN_INTERVAL_MS,
  cmdRatePerSec: Limits.CMD_RATE_PER_SEC,
  cmdBurst: Limits.CMD_BURST,
  dedupeLru: Limits.DEDUPE_LRU,
  rebaseGraceMs: Limits.REBASE_GRACE_MS,
  disconnectGraceMs: Limits.DISCONNECT_GRACE_MS,
  restoreGraceMs: Limits.RESTORE_GRACE_MS,
  maxSpectators: Limits.MAX_SPECTATORS,
  ticketTtlMs: 24 * 60 * 60_000,
  retryMinMs: 1_000,
  retryMaxMs: 30_000,
  heartbeatMs: 5_000,
  rejectRatePerSec: 2,
  rejectBurst: 20,
  rejectedKeptPerSeat: 256,
  animBudgetMs: null,
};

export interface RuntimeDeps {
  persistence: Persistence;
  clock: MonotonicClock;
  scheduler: Scheduler;
  secretBox: SecretBox;
  rngFactory: RngFactory;
  tickets: TicketSigner;
  log: Log;
  hooks?: RuntimeHooks;
  limits?: Partial<RuntimeLimits>;
  /** Boards and presets; @game/content by default. */
  content?: ContentPort;
}

export interface CreateParams {
  gameId: string;
  code: string;
  hostName: string;
  /** Default { preset: "auto" }; the host changes it with HostSetRules. */
  rulesChoice?: RulesChoice;
  /** Client claim key for seat 0 (see ClaimKey). */
  claimKey?: string;
}

/** REST maps these to 400 / 409 / 503. */
export class ClaimSeatError extends Error {
  constructor(readonly code: "GAME_STARTED" | "ROOM_FULL" | "ROOM_LOCKED" | "RETRY_LATER" | "BAD_REQUEST") {
    super(code);
    this.name = "ClaimSeatError";
  }
}

/** AddPlayer rejections as REST errors (stage2-design §10.2 item 3). */
const claimErrorOf = (code: string): ClaimSeatError["code"] =>
  code === "ILLEGAL_PHASE" ? "GAME_STARTED" : code === "LIMIT_REACHED" ? "ROOM_FULL" : code === "LOCKED" ? "ROOM_LOCKED" : "BAD_REQUEST";

/** Sealed into journal rows and snapshots. engine.seedReveal holds seed and salt. */
interface Envelope {
  v: 2;
  rng: { seed: string; counter: number };
  engine: ServerSecret;
}

interface RingEntry {
  seq: number;
  events: GameEvent[];
  cause?: Cause;
}

type Binding = { kind: "player"; seat: number; playerId: PlayerId; clientId: string } | { kind: "spectator" };

interface ConnInfo {
  conn: Conn;
  bound: Binding | null;
  helloTimer: TimerHandle | null;
  sync: { lastServedAt: number; queuedFrom: number | null; timer: TimerHandle | null };
}

/** The tab that holds a seat. Kept after a drop or leave so a later tab can supersede it. */
interface SeatHolder {
  connId: string;
  clientId: string;
  conn: Conn | null;
  live: boolean;
}

type DedupeHit = { ok: true; seq: number } | { ok: false; error: { code: ErrorCode; msg: string } };

type Outcome =
  | { kind: "rejected"; error: RuleError }
  | { kind: "noop" }
  | { kind: "failed" }
  /** seatToken: a HostReissueSeat rotated a seat; it goes only in the sender's ack. */
  | { kind: "committed"; entry: RingEntry; seatToken?: string; rotatedSeat?: number };

const MAX_SUPERSEDED = 16;

function approxSize(raw: unknown): number {
  try {
    return JSON.stringify(raw)?.length ?? 0;
  } catch {
    return Infinity;
  }
}

export class RoomRuntime {
  readonly gameId: string;
  readonly code: string;
  private readonly L: RuntimeLimits;
  private readonly log: Log;

  private state: GameState;
  private envelope: Envelope;
  private head = 0;
  private ring: RingEntry[] = [];
  private roomStatus: RoomStatus;

  private anchorWall: number;
  private anchorMono: number;

  private readonly content: ContentPort;
  private seatHashes = new Map<number, Buffer>();
  /** seat -> playerId, from the seat rows. A lobby kick deletes the seat. */
  private seatPlayers = new Map<number, PlayerId>();
  private conns = new Map<string, ConnInfo>();
  private holders = new Map<number, SeatHolder>();
  private superseded = new Map<number, Set<string>>();
  // Keyed by playerId: a seat freed by a lobby kick may get a new player.
  private buckets = new Map<string, { tokens: number; at: number }>();
  private rejectBuckets = new Map<string, { tokens: number; at: number }>();
  private dedupe = new Map<string, Map<string, DedupeHit>>();

  private engineTimer: TimerHandle | null = null;
  private graceTimers = new Map<number, TimerHandle>();
  /** Runs while the engine is in a noHumans pause; marks the room suspended (rules.afk.noHumansSuspendMs). */
  private suspendTimer: TimerHandle | null = null;
  private heartbeatTimer: TimerHandle | null = null;
  private lastSnapshotSeq = 0;

  // A failed system command is not retried on its own: reconcile() re-derives every duty.
  private retryTimer: TimerHandle | null = null;
  private retryDelayMs: number;
  /** Set at restore until the RebaseTimers row is written. The engine timer stays off until then. */
  private pendingRebase: number | null = null;
  /** The no-humans timer fired and Suspend is not written yet. */
  private suspendDue = false;

  private queue: Array<() => void> = [];
  private running = false;
  private draining = false;
  private disposed = false;

  private constructor(
    private readonly deps: RuntimeDeps,
    init: { gameId: string; code: string; state: GameState; envelope: Envelope; status: RoomStatus; anchorWall: number },
  ) {
    this.gameId = init.gameId;
    this.code = init.code;
    this.L = { ...DEFAULT_LIMITS, ...deps.limits };
    this.log = deps.log;
    this.state = init.state;
    this.envelope = init.envelope;
    this.roomStatus = init.status;
    this.anchorWall = init.anchorWall;
    this.anchorMono = deps.clock.mono();
    this.retryDelayMs = this.L.retryMinMs;
    this.content = deps.content ?? contentPort;
  }

  // ---------- create and restore ----------

  /** Writes rooms, seat 0 and journal seq 1 in one transaction. Throws CodeTakenError on a code clash. */
  static create(deps: RuntimeDeps, p: CreateParams): { runtime: RoomRuntime; seatToken: string } {
    const content = deps.content ?? contentPort;
    const rulesChoice = p.rulesChoice ?? { preset: "auto" };
    const resolved = content.resolveRules(rulesChoice, 1);
    if (!resolved.ok) throw new Error(`create failed: ${resolved.msg}`);
    const seed = newSeed();
    const salt = newSalt();
    const commitment = seedCommitment(seed, salt);
    const config: InitConfig = { gameId: p.gameId, seedCommitment: commitment, rulesChoice, rules: resolved.rules };
    const start = initialState(config);
    const env0: Envelope = { v: 2, rng: { seed, counter: 0 }, engine: initialSecret({ seedHex: seed, saltHex: salt }) };
    const now = Math.floor(deps.clock.wall());
    const rng = deps.rngFactory(seed, 0);
    const playerId = randomUUID();
    const cmd: SystemCommand = { type: "AddPlayer", playerId, name: p.hostName };
    const r = decide(start, env0.engine, { actor: "system", cmd }, { now, rng, content });
    if (!r.ok) throw new Error(`create failed: ${r.error.code} ${r.error.msg}`);
    const joined = r.events.find((e) => e.e === "PlayerJoined");
    if (joined?.e !== "PlayerJoined") throw new Error("AddPlayer without PlayerJoined");
    const seat = joined.player.seat;
    const env: Envelope = { v: 2, rng: { seed, counter: rng.counter }, engine: r.secret };
    const seatToken = newSeatToken();
    deps.persistence.createRoom(
      {
        gameId: p.gameId,
        code: p.code,
        status: "lobby",
        hostSeat: seat,
        engineVersion: ENGINE_VERSION,
        protocolVersion: PROTOCOL_VERSION,
        configJson: JSON.stringify(config),
        seedCommitment: commitment,
        createdAt: now,
        updatedAt: now,
      },
      {
        gameId: p.gameId,
        seat,
        playerId,
        displayName: p.hostName,
        tokenHash: hashToken(seatToken),
        kind: "human",
        createdAt: now,
        ...(p.claimKey ? { claimHash: hashToken(p.claimKey) } : {}),
      },
      {
        gameId: p.gameId,
        seq: 1,
        cmdId: null,
        actor: "system",
        cmdJson: JSON.stringify(cmd),
        eventsJson: JSON.stringify(r.events),
        secretDeltaEnc: deps.secretBox.seal(JSON.stringify(env), `${p.gameId}:1`),
        createdAt: now,
      },
    );
    const rt = new RoomRuntime(deps, { gameId: p.gameId, code: p.code, state: fold(start, r.events), envelope: env, status: "lobby", anchorWall: now });
    rt.head = 1;
    rt.pushRing({ seq: 1, events: r.events });
    rt.seatHashes.set(seat, hashToken(seatToken));
    rt.seatPlayers.set(seat, playerId);
    rt.rearm();
    return { runtime: rt, seatToken };
  }

  /** Latest usable snapshot plus a fold over later journal rows. decide is never called. */
  static restore(deps: RuntimeDeps, gameId: string): RoomRuntime {
    const { persistence: db, secretBox, log } = deps;
    const L = { ...DEFAULT_LIMITS, ...deps.limits };
    const room = db.getRoom(gameId);
    if (!room) throw new Error(`no room ${gameId}`);
    if (room.engineVersion !== ENGINE_VERSION) throw new Error(`room ${gameId} was made by engine ${room.engineVersion}, this is ${ENGINE_VERSION}`);
    const config = JSON.parse(room.configJson) as InitConfig;

    let state = initialState(config);
    let envelope: Envelope | null = null;
    let head = 0;
    let lastActivity = room.updatedAt;
    let snapSeq = 0;
    const snap = db.latestSnapshot(gameId);
    if (snap) {
      try {
        const s = JSON.parse(snap.stateJson) as GameState;
        if (s.engineVersion !== ENGINE_VERSION) throw new Error(`snapshot engine ${s.engineVersion}`);
        if (stateHash(projectFor(s, "spectator")) !== snap.publicHash) throw new Error("snapshot hash mismatch");
        envelope = JSON.parse(secretBox.open(snap.secretEnc, `${gameId}:snap:${snap.seq}`)) as Envelope;
        state = s;
        head = snap.seq;
        snapSeq = snap.seq;
        lastActivity = Math.max(lastActivity, snap.createdAt);
      } catch (err) {
        log.error({ err, gameId, seq: snap.seq }, "snapshot unusable, replaying the whole journal");
        state = initialState(config);
        envelope = null;
        head = 0;
      }
    }

    const rows: { seq: number; events: GameEvent[]; cmdId: string | null; actor: string }[] = [];
    const PAGE = 1000;
    for (;;) {
      const page = db.journalFrom(gameId, head + 1, PAGE);
      for (const row of page) {
        if (row.seq !== head + 1) throw new Error(`journal gap in ${gameId}: expected ${head + 1}, got ${row.seq}`);
        const events = JSON.parse(row.eventsJson) as GameEvent[];
        state = fold(state, events);
        if (row.secretDeltaEnc) envelope = JSON.parse(secretBox.open(row.secretDeltaEnc, `${gameId}:${row.seq}`)) as Envelope;
        head = row.seq;
        lastActivity = Math.max(lastActivity, row.createdAt);
        rows.push({ seq: row.seq, events, cmdId: row.cmdId, actor: row.actor });
        if (rows.length > L.ringSize) rows.shift();
      }
      if (page.length < PAGE) break;
    }
    if (!envelope) throw new Error(`no secret envelope for ${gameId}`);

    const rt = new RoomRuntime(deps, {
      gameId,
      code: room.code,
      state,
      envelope,
      status: room.status,
      anchorWall: Math.max(Math.floor(deps.clock.wall()), lastActivity),
    });
    rt.head = head;
    rt.ring = rows.map((r) => rt.entryOf(r.seq, r.events, r.cmdId, r.actor));
    rt.lastSnapshotSeq = snapSeq;
    for (const s of db.seats(gameId)) {
      rt.seatHashes.set(s.seat, Buffer.from(s.tokenHash));
      rt.seatPlayers.set(s.seat, s.playerId);
    }
    for (const p of state.players) if (p.conn.connected && rt.seatPlayers.get(p.seat) === p.id) rt.startGrace(p.seat, L.restoreGraceMs);
    // Downtime starts at the last durable write: a journal row, a snapshot or a heartbeat.
    rt.pendingRebase = rt.roomNow() - lastActivity + L.rebaseGraceMs;
    rt.enqueue(() => rt.applyRebase());
    rt.syncSuspendTimer();
    log.info({ gameId, code: room.code, seq: rt.head, fromSnapshot: snapSeq }, "room restored");
    return rt;
  }

  /** A journal row as a ring entry. Cause.by is a seat: the journaled playerId is mapped through the state. */
  private entryOf(seq: number, events: GameEvent[], cmdId: string | null, actor: string): RingEntry {
    const p = cmdId ? boardSel.findPlayer(this.state, actor) : undefined;
    return cmdId && p ? { seq, events, cause: { cmdId, by: p.seat } } : { seq, events };
  }

  // ---------- public API ----------

  /** Socket joined: unbound until a valid hello. */
  open(conn: Conn) {
    this.enqueue(() => this.addConn(conn));
  }

  message(conn: Conn, type: string, raw: unknown) {
    if (type === Msg.Ping) {
      const p = PingMsg.safeParse(raw);
      if (p.success && this.conns.has(conn.id)) conn.send(Msg.Pong, { t0: p.data.t0, serverNow: this.roomNow() });
      return;
    }
    this.enqueue(() => this.onMessage(conn, type, raw));
  }

  /** Colyseus onDrop: the socket is gone but may come back with the same id. */
  drop(conn: Conn) {
    this.enqueue(() => this.removeConn(conn.id));
  }

  /** Colyseus onReconnect: unbound until it sends hello again. */
  reconnect(conn: Conn) {
    this.enqueue(() => {
      const h = this.holderByConn(conn.id);
      if (h) h.conn = conn;
      this.addConn(conn);
    });
  }

  /** Colyseus onLeave: gone for good. */
  leave(conn: Conn) {
    this.enqueue(() => {
      this.removeConn(conn.id);
      const h = this.holderByConn(conn.id);
      if (h) h.conn = null;
    });
  }

  /**
   * With a claim key that already claimed a seat here, returns that seat with a new token
   * (the response to the first claim was lost), whatever the phase.
   */
  claimSeat(nickname: string, claimKey?: string): Promise<{ seat: number; seatToken: string }> {
    return this.run(() => {
      if (this.draining || this.disposed) throw new ClaimSeatError("RETRY_LATER");
      const claimHash = claimKey ? hashToken(claimKey) : null;
      if (claimHash) {
        const prev = this.deps.persistence.seatByClaim(claimHash);
        if (prev && prev.gameId !== this.gameId) throw new ClaimSeatError("BAD_REQUEST");
        if (prev) return { seat: prev.seat, seatToken: this.reissue(prev.seat) };
      }
      const seatToken = newSeatToken();
      const tokenHash = hashToken(seatToken);
      const playerId = randomUUID();
      let seat = -1;
      const out = this.execute({ actor: "system", cmd: { type: "AddPlayer", playerId, name: nickname } }, null, (events, now): NewSeatRow => {
        const joined = events.find((e) => e.e === "PlayerJoined");
        if (joined?.e !== "PlayerJoined") throw new Error("AddPlayer without PlayerJoined");
        seat = joined.player.seat;
        return {
          gameId: this.gameId,
          seat,
          playerId,
          displayName: joined.player.name,
          tokenHash,
          kind: "human",
          createdAt: now,
          ...(claimHash ? { claimHash } : {}),
        };
      });
      if (out.kind === "rejected") throw new ClaimSeatError(claimErrorOf(out.error.code));
      if (out.kind !== "committed") throw new Error("seat claim was not committed");
      this.seatHashes.set(seat, tokenHash);
      this.seatPlayers.set(seat, playerId);
      this.afterApply(out.entry);
      return { seat, seatToken };
    });
  }

  /** The seat that claim key took in this room (POST /rooms retried), with a new token. Null if none. */
  reclaim(claimKey: string): Promise<{ seat: number; seatToken: string } | null> {
    return this.run(() => {
      if (this.draining || this.disposed) throw new ClaimSeatError("RETRY_LATER");
      const prev = this.deps.persistence.seatByClaim(hashToken(claimKey));
      if (!prev || prev.gameId !== this.gameId) return null;
      return { seat: prev.seat, seatToken: this.reissue(prev.seat) };
    });
  }

  /** New token for a seat. Sockets already bound stay bound; the old token stops working. */
  private reissue(seat: number): string {
    const seatToken = newSeatToken();
    const tokenHash = hashToken(seatToken);
    this.deps.persistence.rotateSeatToken(this.gameId, seat, tokenHash, this.roomNow());
    this.seatHashes.set(seat, tokenHash);
    return seatToken;
  }

  /** True when this socket holds (or held, before a drop) a seat. Only those get a reconnect hold. */
  holdsSeat(connId: string): boolean {
    return this.holderByConn(connId) !== undefined;
  }

  seatForToken(token: string): number | null {
    if (!SeatToken.safeParse(token).success) return null;
    const seats = [...this.seatHashes.keys()];
    const i = matchTokenHash(
      token,
      seats.map((s) => this.seatHashes.get(s)!),
    );
    return i === -1 ? null : seats[i]!;
  }

  issueTicket(): string {
    return this.deps.tickets.issue(this.gameId, this.deps.clock.wall() + this.L.ticketTtlMs);
  }

  /** SIGTERM: stop timers and commands, tell everyone, snapshot at the head. */
  drain(etaSec = 30): Promise<void> {
    return this.run(() => {
      this.draining = true;
      this.cancelEngineTimer();
      this.cancelRetry();
      for (const info of this.conns.values()) if (info.bound) info.conn.send(Msg.Notice, { kind: "restarting", etaSec });
      this.writeSnapshot();
    });
  }

  /**
   * Stops every timer and snapshots the head. The runtime is dead afterwards. The snapshot
   * is written even at an already snapshotted seq: its time marks when the room stopped.
   */
  dispose() {
    if (this.disposed) return;
    this.cancelEngineTimer();
    this.cancelRetry();
    for (const t of this.graceTimers.values()) this.deps.scheduler.cancel(t);
    this.graceTimers.clear();
    this.cancelSuspendTimer();
    for (const info of this.conns.values()) this.clearConnTimers(info);
    this.conns.clear();
    this.writeSnapshot();
    this.disposed = true;
    this.queue = [];
  }

  get status(): RoomStatus {
    return this.roomStatus;
  }
  get seq(): number {
    return this.head;
  }
  get isDraining(): boolean {
    return this.draining;
  }
  get isDisposed(): boolean {
    return this.disposed;
  }
  spectatorCount(): number {
    let n = 0;
    for (const c of this.conns.values()) if (c.bound?.kind === "spectator") n++;
    return n;
  }
  liveSeats(): number[] {
    return [...this.holders.entries()].filter(([, h]) => h.live).map(([s]) => s);
  }
  /** Room clock (§9.1): anchored wall + monotonic elapsed. */
  roomNow(): number {
    return Math.floor(this.anchorWall + (this.deps.clock.mono() - this.anchorMono));
  }

  // test helpers
  debugState(): { state: GameState; seq: number; secret: ServerSecret; rngCounter: number } {
    return structuredClone({ state: this.state, seq: this.head, secret: this.envelope.engine, rngCounter: this.envelope.rng.counter });
  }
  viewerHash(viewer: Viewer): string {
    return stateHash(projectFor(this.state, viewer));
  }
  /** The playerId at a seat (from the seat rows), or null. */
  playerIdAt(seat: number): PlayerId | null {
    return this.seatPlayers.get(seat) ?? null;
  }

  // ---------- queue ----------

  private enqueue(fn: () => void) {
    if (this.disposed) return;
    this.queue.push(fn);
    if (this.running) return;
    this.running = true;
    try {
      while (this.queue.length > 0) {
        const next = this.queue.shift()!;
        try {
          next();
        } catch (err) {
          this.log.error({ err, gameId: this.gameId }, "room queue item failed");
        }
      }
    } finally {
      this.running = false;
    }
  }

  private run<T>(fn: () => T): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (this.disposed) return reject(new ClaimSeatError("RETRY_LATER"));
      this.enqueue(() => {
        try {
          resolve(fn());
        } catch (err) {
          reject(err);
        }
      });
    });
  }

  // ---------- connections ----------

  private addConn(conn: Conn) {
    const old = this.conns.get(conn.id);
    if (old) this.clearConnTimers(old);
    const info: ConnInfo = { conn, bound: null, helloTimer: null, sync: { lastServedAt: -Infinity, queuedFrom: null, timer: null } };
    info.helloTimer = this.deps.scheduler.at(this.deps.clock.mono() + this.L.helloTimeoutMs, () =>
      this.enqueue(() => {
        info.helloTimer = null;
        if (this.conns.get(conn.id) === info && !info.bound) {
          this.removeConn(conn.id);
          conn.close(Close.HelloTimeout);
        }
      }),
    );
    this.conns.set(conn.id, info);
  }

  private removeConn(id: string) {
    const info = this.conns.get(id);
    if (!info) return;
    this.clearConnTimers(info);
    this.unbind(info);
    this.conns.delete(id);
  }

  /** Closes a conn we no longer serve. Later drop/leave calls for it do nothing. */
  private closeConn(info: ConnInfo, code: number) {
    this.removeConn(info.conn.id);
    info.conn.close(code);
  }

  private clearConnTimers(info: ConnInfo) {
    if (info.helloTimer) this.deps.scheduler.cancel(info.helloTimer);
    if (info.sync.timer) this.deps.scheduler.cancel(info.sync.timer);
    info.helloTimer = null;
    info.sync.timer = null;
  }

  private holderByConn(connId: string): SeatHolder | undefined {
    for (const h of this.holders.values()) if (h.connId === connId) return h;
    return undefined;
  }

  private unbind(info: ConnInfo) {
    const b = info.bound;
    info.bound = null;
    if (b?.kind !== "player") return;
    const h = this.holders.get(b.seat);
    if (h && h.connId === info.conn.id && h.live) {
      h.live = false;
      this.seatNotLive(b.seat);
    }
  }

  private seatLive(seat: number) {
    const g = this.graceTimers.get(seat);
    if (g) this.deps.scheduler.cancel(g);
    this.graceTimers.delete(seat);
    const id = this.seatPlayers.get(seat);
    if (id && !boardSel.findPlayer(this.state, id)?.conn.connected) this.enqueue(() => this.runSystem({ type: "PlayerConnection", player: id, connected: true }));
    // Presence check: the PlayerConnection above already resumes a noHumans pause (engine finalize).
    this.enqueue(() => {
      if (this.state.pause?.reason === "noHumans" || this.roomStatus === "suspended") this.runSystem({ type: "ResumeFromSuspend" });
    });
  }

  private seatNotLive(seat: number) {
    this.startGrace(seat, this.L.disconnectGraceMs);
  }

  private startGrace(seat: number, ms: number) {
    const old = this.graceTimers.get(seat);
    if (old) this.deps.scheduler.cancel(old);
    const t = this.deps.scheduler.at(this.deps.clock.mono() + ms, () =>
      this.enqueue(() => {
        if (this.graceTimers.get(seat) !== t) return;
        this.graceTimers.delete(seat);
        if (this.holders.get(seat)?.live) return;
        const id = this.seatPlayers.get(seat);
        if (id && boardSel.findPlayer(this.state, id)?.conn.connected) this.runSystem({ type: "PlayerConnection", player: id, connected: false });
      }),
    );
    this.graceTimers.set(seat, t);
  }

  private cancelSuspendTimer() {
    if (this.suspendTimer) this.deps.scheduler.cancel(this.suspendTimer);
    this.suspendTimer = null;
  }

  /**
   * The engine pauses by itself (noHumans) when no active player is connected. After
   * rules.afk.noHumansSuspendMs in that pause the room is marked suspended (stage2-design §10.2 item 13).
   */
  private syncSuspendTimer() {
    const p = this.state.pause;
    if (this.disposed || p?.reason !== "noHumans" || this.roomStatus !== "active") return this.cancelSuspendTimer();
    if (this.suspendTimer) return;
    const dueRoom = p.since + this.state.rules.afk.noHumansSuspendMs;
    const t = this.deps.scheduler.at(this.deps.clock.mono() + Math.max(0, dueRoom - this.roomNow()), () =>
      this.enqueue(() => {
        if (this.suspendTimer !== t) return;
        this.suspendTimer = null;
        this.suspendDue = true;
        this.suspend();
      }),
    );
    this.suspendTimer = t;
  }

  /** Re-checks presence in the engine, then marks the room suspended. Returns false when a write failed. */
  private suspend(): boolean {
    if (this.runSystem({ type: "SuspendNoHumans" }).kind === "failed") return false;
    if (this.state.pause?.reason !== "noHumans" || this.roomStatus !== "active") {
      this.suspendDue = false;
      return true;
    }
    try {
      this.deps.persistence.setStatus(this.gameId, "suspended", this.roomNow());
    } catch (err) {
      this.log.error({ err, gameId: this.gameId }, "marking the room suspended failed");
      this.scheduleRetry();
      return false;
    }
    this.suspendDue = false;
    this.roomStatus = "suspended";
    this.log.info({ gameId: this.gameId }, "room suspended (no humans)");
    for (const info of this.conns.values()) if (info.bound?.kind === "spectator") info.conn.send(Msg.Notice, { kind: "suspended" });
    return true;
  }

  // ---------- messages ----------

  private onMessage(conn: Conn, type: string, raw: unknown) {
    const info = this.conns.get(conn.id);
    if (!info) return;
    if (approxSize(raw) > MAX_MESSAGE_BYTES) {
      if (type === Msg.Cmd && info.bound?.kind === "player") return this.ackError(info.conn, raw, "BAD_CMD", "message too large");
      return this.closeConn(info, Close.PolicyViolation);
    }
    switch (type) {
      case Msg.Hello:
        return this.onHello(info, raw);
      case Msg.Cmd:
        return this.onCmd(info, raw);
      case Msg.Sync:
        return this.onSync(info, raw);
      default:
        if (!info.bound) return this.closeConn(info, Close.PolicyViolation);
        this.log.debug({ gameId: this.gameId, type }, "ignored unknown message type");
    }
  }

  private onHello(info: ConnInfo, raw: unknown) {
    // One hello per socket: the client sends a new one only after a reconnect (a fresh
    // ConnInfo). A repeat would be an unthrottled welcome, so it is a protocol violation.
    if (info.bound) return this.closeConn(info, Close.PolicyViolation);
    const probe = HelloVersionProbe.safeParse(raw);
    if (!probe.success) return this.closeConn(info, Close.PolicyViolation);
    if (!isSupportedProtocol(probe.data.protocolVersion) || probe.data.engineVersion !== ENGINE_VERSION) {
      info.conn.send(Msg.Notice, { kind: "protocolMismatch", serverProtocol: PROTOCOL_VERSION, serverEngine: ENGINE_VERSION });
      return this.closeConn(info, Close.ProtocolMismatch);
    }
    const parsed = Hello.safeParse(raw);
    if (!parsed.success) return this.closeConn(info, Close.PolicyViolation);
    const h = parsed.data;

    if (h.seatToken !== undefined) {
      const seat = this.seatForToken(h.seatToken);
      if (seat === null) return this.closeConn(info, Close.AuthFailed);
      if (!this.bindPlayer(info, seat, h.clientId, h.takeover === true)) return;
    } else {
      if (!this.deps.tickets.verify(h.spectatorTicket!, this.gameId, this.deps.clock.wall())) return this.closeConn(info, Close.AuthFailed);
      if (this.spectatorCount() >= this.L.maxSpectators) return this.closeConn(info, Close.RoomFull);
      info.bound = { kind: "spectator" };
    }
    if (info.helloTimer) this.deps.scheduler.cancel(info.helloTimer);
    info.helloTimer = null;
    this.sendWelcome(info, h.lastSeq ?? 0, false);
  }

  /** §10.1. Returns false when this conn was refused. */
  private bindPlayer(info: ConnInfo, seat: number, clientId: string, takeover: boolean): boolean {
    const sup = this.superseded.get(seat);
    if (sup?.has(clientId) && !takeover) {
      info.conn.send(Msg.Notice, { kind: "superseded" });
      this.closeConn(info, Close.Superseded);
      return false;
    }
    const cur = this.holders.get(seat);
    let wasLive = cur?.live === true && cur.connId === info.conn.id;
    if (cur && cur.connId !== info.conn.id) {
      wasLive = cur.live;
      const old = this.conns.get(cur.connId);
      if (old) {
        // Move the binding without a presence change.
        old.bound = null;
        this.clearConnTimers(old);
        this.conns.delete(cur.connId);
      }
      if (cur.clientId === clientId) {
        // Same tab on a newer socket: the old one is stale. If it is not stale (a
        // duplicated tab), this code makes it stop like a superseded tab, not rejoin.
        cur.conn?.close(Close.Replaced);
      } else {
        cur.conn?.send(Msg.Notice, { kind: "superseded" });
        cur.conn?.close(Close.Superseded);
        const set = this.superseded.get(seat) ?? new Set<string>();
        set.add(cur.clientId);
        while (set.size > MAX_SUPERSEDED) set.delete(set.values().next().value!);
        this.superseded.set(seat, set);
      }
    }
    if (takeover) this.superseded.get(seat)?.delete(clientId);
    const playerId = this.seatPlayers.get(seat);
    if (!playerId) {
      this.closeConn(info, Close.AuthFailed);
      return false;
    }
    info.bound = { kind: "player", seat, playerId, clientId };
    this.holders.set(seat, { connId: info.conn.id, clientId, conn: info.conn, live: true });
    if (!wasLive) this.seatLive(seat);
    return true;
  }

  private onSync(info: ConnInfo, raw: unknown) {
    if (!info.bound) return this.closeConn(info, Close.PolicyViolation);
    const p = SyncMsg.safeParse(raw);
    if (!p.success) return this.closeConn(info, Close.PolicyViolation);
    const st = info.sync;
    const readyAt = st.lastServedAt + this.L.syncMinIntervalMs;
    if (st.timer === null && this.deps.clock.mono() >= readyAt) return this.serveSync(info, p.data.fromSeq);
    st.queuedFrom = Math.min(st.queuedFrom ?? Infinity, p.data.fromSeq);
    if (st.timer) return;
    st.timer = this.deps.scheduler.at(readyAt, () =>
      this.enqueue(() => {
        st.timer = null;
        if (this.conns.get(info.conn.id) !== info || st.queuedFrom === null) return;
        const from = st.queuedFrom;
        st.queuedFrom = null;
        this.serveSync(info, from);
      }),
    );
  }

  private serveSync(info: ConnInfo, fromSeq: number) {
    info.sync.lastServedAt = this.deps.clock.mono();
    this.sendWelcome(info, fromSeq === 0 ? 0 : fromSeq - 1, fromSeq === 0);
  }

  private onCmd(info: ConnInfo, raw: unknown) {
    const b = info.bound;
    if (!b || b.kind !== "player") return this.closeConn(info, Close.PolicyViolation);
    const parsed = CmdMsg.safeParse(raw);
    if (!parsed.success) return this.ackError(info.conn, raw, "BAD_CMD", "bad command");
    const { cmdId } = parsed.data;
    const cmd = parsed.data.cmd as Command;
    const actor = b.playerId;
    if (!this.takeToken(actor, this.buckets, this.L.cmdRatePerSec, this.L.cmdBurst)) return this.ack(info.conn, { cmdId, ok: false, error: { code: "RATE_LIMITED", msg: "too many commands" } });
    if (this.draining) return this.ack(info.conn, { cmdId, ok: false, error: { code: "RETRY_LATER", msg: "server restarting" } });

    // Dedupe: this player's LRU, then the journal, then rejected_cmds. A retried
    // HostReissueSeat cannot get its token again (it was only in the lost ack), so it is
    // answered STALE and the host sends a fresh rotation (stage2-design §10.2 item 11).
    const reissueAgain: AckMsg = { cmdId, ok: false, error: { code: "STALE", msg: "reissue again" } };
    const hit = this.dedupe.get(actor)?.get(cmdId);
    if (hit) {
      if (hit.ok && cmd.type === "HostReissueSeat") return this.ack(info.conn, reissueAgain);
      return this.ack(info.conn, hit.ok ? { cmdId, ok: true, seq: hit.seq } : { cmdId, ok: false, error: hit.error });
    }
    const acc = this.deps.persistence.findAccepted(this.gameId, cmdId);
    if (acc) {
      if (acc.actor !== actor) return this.ack(info.conn, { cmdId, ok: false, error: { code: "BAD_CMD", msg: "cmdId already used" } });
      this.remember(actor, cmdId, { ok: true, seq: acc.seq });
      if (cmd.type === "HostReissueSeat") return this.ack(info.conn, reissueAgain);
      return this.ack(info.conn, { cmdId, ok: true, seq: acc.seq });
    }
    const rej = this.deps.persistence.findRejected(this.gameId, cmdId);
    if (rej) {
      if (rej.actor !== actor) return this.ack(info.conn, { cmdId, ok: false, error: { code: "BAD_CMD", msg: "cmdId already used" } });
      const error = JSON.parse(rej.errorJson) as { code: ErrorCode; msg: string };
      this.remember(actor, cmdId, { ok: false, error });
      return this.ack(info.conn, { cmdId, ok: false, error });
    }

    const out = this.execute({ actor, cmd }, cmdId, undefined, b.seat);
    switch (out.kind) {
      case "rejected": {
        const error = { code: out.error.code as ErrorCode, msg: out.error.msg.slice(0, 200) };
        if (!TRANSIENT_ERRORS.has(error.code)) {
          // Each stored rejection is an fsynced insert: a tighter bucket. Over it, nothing is
          // stored and the client re-sends the same cmdId later.
          if (!this.takeToken(actor, this.rejectBuckets, this.L.rejectRatePerSec, this.L.rejectBurst)) {
            return this.ack(info.conn, { cmdId, ok: false, error: { code: "RATE_LIMITED", msg: "too many rejected commands" } });
          }
          try {
            this.deps.persistence.reject(
              { gameId: this.gameId, cmdId, actor, errorJson: JSON.stringify(error), createdAt: this.roomNow() },
              this.L.rejectedKeptPerSeat,
            );
          } catch (err) {
            this.log.error({ err, gameId: this.gameId, cmdId }, "storing a rejection failed");
            return this.ack(info.conn, { cmdId, ok: false, error: { code: "INTERNAL", msg: "try again" } });
          }
          this.remember(actor, cmdId, { ok: false, error });
        }
        return this.ack(info.conn, { cmdId, ok: false, error });
      }
      case "committed":
        this.remember(actor, cmdId, { ok: true, seq: out.entry.seq });
        return this.afterApply(out.entry, { conn: info.conn, cmdId, ...(out.seatToken ? { seatToken: out.seatToken } : {}) });
      default:
        return this.ack(info.conn, { cmdId, ok: false, error: { code: "INTERNAL", msg: "try again" } });
    }
  }

  private takeToken(key: string, buckets: Map<string, { tokens: number; at: number }>, ratePerSec: number, burst: number): boolean {
    const t = this.deps.clock.mono();
    const b = buckets.get(key) ?? { tokens: burst, at: t };
    b.tokens = Math.min(burst, b.tokens + ((t - b.at) / 1000) * ratePerSec);
    b.at = t;
    buckets.set(key, b);
    if (b.tokens < 1) return false;
    b.tokens -= 1;
    return true;
  }

  private remember(actor: string, cmdId: string, hit: DedupeHit) {
    const m = this.dedupe.get(actor) ?? new Map<string, DedupeHit>();
    m.delete(cmdId);
    m.set(cmdId, hit);
    while (m.size > this.L.dedupeLru) m.delete(m.keys().next().value!);
    this.dedupe.set(actor, m);
  }

  private ack(conn: Conn, msg: AckMsg) {
    conn.send(Msg.Ack, msg);
  }

  private ackError(conn: Conn, raw: unknown, code: ErrorCode, msg: string) {
    const id = (raw as { cmdId?: unknown } | null)?.cmdId;
    this.ack(conn, { cmdId: typeof id === "string" ? id.slice(0, 64) : "", ok: false, error: { code, msg } });
  }

  // ---------- pipeline ----------

  /** decide, commit, apply. Nothing is sent and memory is unchanged until the commit returned. */
  private execute(input: DecideInput, cmdId: string | null, makeSeat?: (events: GameEvent[], now: number) => NewSeatRow, seat?: number): Outcome {
    const env = this.envelope;
    const now = this.roomNow();
    const rng = this.deps.rngFactory(env.rng.seed, env.rng.counter);
    let r;
    try {
      const budget = this.L.animBudgetMs;
      r = decide(this.state, env.engine, input, { now, rng, content: this.content, ...(budget === null ? {} : { animBudgetMs: () => budget }) });
    } catch (err) {
      this.log.error({ err, gameId: this.gameId, cmd: input.cmd }, "decide threw");
      return { kind: "failed" };
    }
    if (!r.ok) return { kind: "rejected", error: r.error };
    if (r.events.length === 0) return { kind: "noop" };

    const seq = this.head + 1;
    const changed = r.secret !== env.engine || rng.counter !== env.rng.counter;
    const next: Envelope = changed ? { v: 2, rng: { seed: env.rng.seed, counter: rng.counter }, engine: r.secret } : env;
    const row: NewJournalRow = {
      gameId: this.gameId,
      seq,
      cmdId,
      actor: input.actor,
      cmdJson: JSON.stringify(input.cmd),
      eventsJson: JSON.stringify(r.events),
      secretDeltaEnc: changed ? this.deps.secretBox.seal(JSON.stringify(next), `${this.gameId}:${seq}`) : null,
      createdAt: now,
    };
    const extra: CommitExtra = {};
    const status = this.statusAfter(r.events);
    if (status) extra.status = status;
    let rotated: { seat: number; token: string; hash: Buffer } | null = null;
    const leftSeats: number[] = [];
    try {
      const seatRow = makeSeat?.(r.events, now);
      if (seatRow) extra.seat = seatRow;
      for (const ev of r.events) {
        if (ev.e === "PlayerLeftLobby") {
          // The seat frees up: delete its row with this journal row.
          const s = boardSel.findPlayer(this.state, ev.player)?.seat;
          if (s !== undefined && this.seatPlayers.get(s) === ev.player) leftSeats.push(s);
        } else if (ev.e === "SeatTokenRotated" && this.seatPlayers.has(ev.seat)) {
          const token = newSeatToken();
          rotated = { seat: ev.seat, token, hash: hashToken(token) };
        } else if (ev.e === "GameEnded") {
          extra.seedReveal = ev.seedReveal;
          const started = this.state.startedAt ?? now;
          extra.result = {
            gameId: this.gameId,
            finishedAt: now,
            winnersJson: JSON.stringify(ev.winners),
            reason: ev.reason,
            netWorthsJson: JSON.stringify(ev.netWorths),
            rounds: this.state.turn.round,
            durationS: Math.max(0, Math.round((now - started) / 1000)),
          };
        }
      }
      if (leftSeats.length > 1) throw new Error("more than one lobby seat freed in one command");
      if (leftSeats.length === 1) extra.deleteSeat = leftSeats[0]!;
      if (rotated) extra.rotateSeat = { seat: rotated.seat, tokenHash: rotated.hash };
      this.deps.persistence.commit(row, extra);
    } catch (err) {
      this.log.error({ err, gameId: this.gameId, seq }, "journal commit failed");
      return { kind: "failed" };
    }
    this.deps.hooks?.afterCommit?.(seq);

    // Cause for the broadcast: the sender's seat (before the fold; a kicked seat is gone after).
    const bySeat = seat ?? (input.actor !== "system" ? boardSel.findPlayer(this.state, input.actor)?.seat : undefined);
    this.state = fold(this.state, r.events);
    this.head = seq;
    this.envelope = next;
    if (status) this.roomStatus = status;
    for (const s of leftSeats) this.freeSeat(s);
    if (rotated) this.seatHashes.set(rotated.seat, rotated.hash);
    const entry: RingEntry = cmdId && bySeat !== undefined ? { seq, events: r.events, cause: { cmdId, by: bySeat } } : { seq, events: r.events };
    this.pushRing(entry);
    return rotated ? { kind: "committed", entry, seatToken: rotated.token, rotatedSeat: rotated.seat } : { kind: "committed", entry };
  }

  private statusAfter(events: GameEvent[]): RoomStatus | undefined {
    let s = this.roomStatus;
    for (const e of events) {
      if (e.e === "GameStarted") s = "active";
      else if (e.e === "GameResumed" && s === "suspended") s = "active";
      else if (e.e === "GameEnded") s = "finished";
    }
    return s !== this.roomStatus ? s : undefined;
  }

  /** A lobby kick: the seat row is gone, the token dies, the socket is told and closed (4102). */
  private freeSeat(seat: number) {
    this.seatHashes.delete(seat);
    this.seatPlayers.delete(seat);
    this.superseded.delete(seat);
    const g = this.graceTimers.get(seat);
    if (g) this.deps.scheduler.cancel(g);
    this.graceTimers.delete(seat);
    const h = this.holders.get(seat);
    this.holders.delete(seat);
    const info = h ? this.conns.get(h.connId) : undefined;
    if (info) {
      info.bound = null;
      info.conn.send(Msg.Notice, { kind: "kicked" });
      this.closeConn(info, Close.Kicked);
    } else if (h?.conn) {
      h.conn.close(Close.Kicked);
    }
  }

  private runSystem(cmd: SystemCommand): Outcome {
    if (this.disposed) return { kind: "noop" };
    const out = this.execute({ actor: "system", cmd }, null);
    if (out.kind === "committed") {
      this.retryDelayMs = this.L.retryMinMs;
      this.afterApply(out.entry);
    } else if (out.kind === "failed" || out.kind === "rejected") {
      // A Timeout or PlayerConnection never rejects (the engine throws instead): either way
      // this is a bug or a failed write. Not re-armed from the state, since that timer is
      // already due and would fire again at once: back off and alert.
      if (out.kind === "rejected") this.log.error({ gameId: this.gameId, cmd, error: out.error }, "system command rejected");
      this.scheduleRetry();
    } else {
      this.rearm(); // noop: a stale or early Timeout re-arms from the state
    }
    return out;
  }

  private applyRebase(): Outcome | null {
    if (this.pendingRebase === null) return null;
    const out = this.runSystem({ type: "RebaseTimers", deltaMs: this.pendingRebase });
    if (out.kind !== "failed") {
      this.pendingRebase = null;
      this.rearm();
    }
    return out;
  }

  /** Backoff retry after a failed system command. While it is pending the engine timer is off. */
  private scheduleRetry() {
    this.cancelEngineTimer();
    if (this.retryTimer || this.draining || this.disposed) return;
    const delay = this.retryDelayMs;
    this.retryDelayMs = Math.min(this.L.retryMaxMs, delay * 2);
    const t = this.deps.scheduler.at(this.deps.clock.mono() + delay, () =>
      this.enqueue(() => {
        if (this.retryTimer !== t) return;
        this.retryTimer = null;
        this.reconcile();
      }),
    );
    this.retryTimer = t;
  }

  private cancelRetry() {
    if (this.retryTimer) this.deps.scheduler.cancel(this.retryTimer);
    this.retryTimer = null;
  }

  /**
   * Re-derives every system duty from the state and the live presence and writes what is
   * missing: the restore rebase, player presence, the presence pause checks, the suspend
   * mark, then the engine timer. Stops at the first failure (which schedules the next retry).
   */
  private reconcile() {
    if (this.draining || this.disposed) return;
    if (this.applyRebase()?.kind === "failed") return;
    for (const p of this.state.players) {
      if (this.seatPlayers.get(p.seat) !== p.id) continue;
      if (this.graceTimers.has(p.seat)) continue; // decided when its grace ends
      const live = this.holders.get(p.seat)?.live === true;
      if (p.conn.connected !== live && this.runSystem({ type: "PlayerConnection", player: p.id, connected: live }).kind === "failed") return;
    }
    if (boardSel.inGame(this.state)) {
      const anyone = boardSel.activeConnected(this.state).length > 0;
      const paused = this.state.pause?.reason === "noHumans";
      if (paused === anyone && this.runSystem({ type: anyone ? "ResumeFromSuspend" : "SuspendNoHumans" }).kind === "failed") return;
    }
    if (this.suspendDue && !this.suspend()) return;
    this.rearm();
  }

  /** Broadcast, ack the sender, seat side effects, re-arm, snapshot. */
  private afterApply(entry: RingEntry, sender?: { conn: Conn; cmdId: string; seatToken?: string }) {
    this.broadcast(entry);
    if (sender) this.ack(sender.conn, { cmdId: sender.cmdId, ok: true, seq: entry.seq, ...(sender.seatToken ? { seatToken: sender.seatToken } : {}) });
    for (const ev of entry.events) {
      if (ev.e === "SeatTokenRotated") this.closeSeatSockets(ev.seat, Close.AuthFailed, sender?.conn);
      else if (ev.e === "PlayerRemoved" && ev.reason === "kicked") {
        // In game a kicked player stays and watches as themselves.
        const p = boardSel.findPlayer(this.state, ev.player);
        const h = p ? this.holders.get(p.seat) : undefined;
        if (h?.live && h.conn) h.conn.send(Msg.Notice, { kind: "kicked" });
      }
    }
    this.rearm();
    this.syncSuspendTimer();
    if (entry.seq % this.L.snapshotEvery === 0 || entry.events.some((e) => e.e === "TurnStarted")) this.writeSnapshot();
  }

  /** A reissued seat: its old token is dead, so its socket goes (4105). The sender keeps theirs. */
  private closeSeatSockets(seat: number, code: number, except?: Conn) {
    const h = this.holders.get(seat);
    if (!h) return;
    const info = this.conns.get(h.connId);
    if (info && info.conn !== except) this.closeConn(info, code);
    else if (!info && h.conn && h.conn !== except) h.conn.close(code);
    if (h.conn !== except) this.holders.delete(seat);
  }

  private broadcast(entry: RingEntry) {
    const checkpoint = isHashCheckpoint(entry.seq, entry.events);
    const perViewer = new Map<string, { events: GameEvent[]; hidden: boolean; hash?: string }>();
    for (const info of this.conns.values()) {
      if (!info.bound) continue;
      const v = viewerOf(info.bound);
      let c = perViewer.get(String(v));
      if (!c) {
        const events = redactFor(this.state, entry.events, v);
        c = { events, hidden: redacted(entry.events, events) };
        if (checkpoint) c.hash = stateHash(projectFor(this.state, v));
        perViewer.set(String(v), c);
      }
      const msg: EvMsg = { seq: entry.seq, events: c.events };
      if (entry.cause && !c.hidden) msg.cause = entry.cause;
      if (c.hash !== undefined) msg.hash = c.hash;
      info.conn.send(Msg.Ev, msg);
    }
  }

  private pushRing(entry: RingEntry) {
    this.ring.push(entry);
    if (this.ring.length > this.L.ringSize) this.ring.shift();
  }

  // ---------- catch-up ----------

  /** §8. lastSeq 0 (or forceSnapshot) means snapshot. */
  private sendWelcome(info: ConnInfo, lastSeq: number, forceSnapshot: boolean) {
    const b = info.bound!;
    const v = viewerOf(b);
    const you: You =
      b.kind === "player" ? { kind: "player", seat: b.seat, playerId: b.playerId, isHost: b.seat === this.state.hostSeat } : { kind: "spectator" };
    const base = {
      you,
      gameId: this.gameId,
      code: this.code,
      serverNow: this.roomNow(),
      seq: this.head,
      hash: stateHash(projectFor(this.state, v)),
      seedCommitment: this.state.seedCommitment,
    };
    const snapshot = forceSnapshot || lastSeq <= 0 || lastSeq > this.head || this.head - lastSeq > this.L.snapshotThreshold;
    const msg: Welcome = snapshot
      ? { ...base, snapshot: projectFor(this.state, v) }
      : { ...base, events: this.entriesFrom(lastSeq + 1).map((e) => toBatch(this.state, e, v)) };
    info.conn.send(Msg.Welcome, msg);
  }

  private entriesFrom(from: number): RingEntry[] {
    if (from > this.head) return [];
    const first = this.ring[0]?.seq;
    if (first !== undefined && first <= from) return this.ring.slice(from - first);
    return this.deps.persistence
      .journalFrom(this.gameId, from, this.head - from + 1)
      .map((row) => this.entryOf(row.seq, JSON.parse(row.eventsJson) as GameEvent[], row.cmdId, row.actor));
  }

  // ---------- timers and snapshots ----------

  private cancelEngineTimer() {
    if (this.engineTimer) this.deps.scheduler.cancel(this.engineTimer);
    this.engineTimer = null;
    if (this.heartbeatTimer) this.deps.scheduler.cancel(this.heartbeatTimer);
    this.heartbeatTimer = null;
  }

  /**
   * One engine timer per room, on the monotonic clock. Off while draining, before the
   * restore rebase is written, and while a retry is pending (the retry re-arms it).
   */
  private rearm() {
    this.cancelEngineTimer();
    if (this.draining || this.disposed || this.pendingRebase !== null || this.retryTimer) return;
    const t = nextTimer(this.state);
    if (!t) return;
    const monoDue = this.deps.clock.mono() + (t.dueAt - this.roomNow());
    const h = this.deps.scheduler.at(monoDue, () =>
      this.enqueue(() => {
        if (this.engineTimer !== h) return;
        this.engineTimer = null;
        this.runSystem({ type: "Timeout", timerToken: t.timerToken });
      }),
    );
    this.engineTimer = h;
    this.armHeartbeat();
  }

  /**
   * While the turn clock runs, refresh rooms.updated_at every heartbeatMs after the last
   * commit. After a crash, restore measures downtime from it instead of from the last
   * event, so a crash does not hand the active player a fresh turn.
   */
  private armHeartbeat() {
    const t = this.deps.scheduler.at(this.deps.clock.mono() + this.L.heartbeatMs, () =>
      this.enqueue(() => {
        if (this.heartbeatTimer !== t) return;
        this.heartbeatTimer = null;
        try {
          this.deps.persistence.heartbeat(this.gameId, this.roomNow());
        } catch (err) {
          this.log.warn({ err, gameId: this.gameId }, "heartbeat write failed");
        }
        if (this.engineTimer) this.armHeartbeat();
      }),
    );
    this.heartbeatTimer = t;
  }

  private writeSnapshot() {
    try {
      const seq = this.head;
      this.deps.persistence.writeSnapshot(
        {
          gameId: this.gameId,
          seq,
          stateJson: JSON.stringify(this.state),
          secretEnc: this.deps.secretBox.seal(JSON.stringify(this.envelope), `${this.gameId}:snap:${seq}`),
          publicHash: stateHash(projectFor(this.state, "spectator")),
          createdAt: this.roomNow(),
        },
        this.L.snapshotsKept,
      );
      this.lastSnapshotSeq = seq;
    } catch (err) {
      this.log.error({ err, gameId: this.gameId }, "snapshot write failed");
    }
  }
}

const viewerOf = (b: Binding): Viewer => (b.kind === "player" ? b.playerId : "spectator");

/** Did redaction hide anything? Then the cause (who sent it) is hidden too. */
const redacted = (full: readonly GameEvent[], sent: readonly GameEvent[]): boolean => sent.some((ev, i) => ev !== full[i]);

function toBatch(state: GameState, e: RingEntry, v: Viewer): EvBatch {
  const events = redactFor(state, e.events, v);
  const b: EvBatch = { seq: e.seq, events };
  if (e.cause && !redacted(e.events, events)) b.cause = e.cause;
  return b;
}
