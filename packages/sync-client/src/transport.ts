import {
  ENGINE_VERSION,
  fold,
  projectFor,
  stateHash,
  type Command,
  type GameEvent,
  type GameState,
  type Viewer,
} from "@game/engine";
import {
  AckMsg,
  Close,
  EvMsg,
  Limits,
  Msg,
  NoticeMsg,
  PongMsg,
  PROTOCOL_VERSION,
  RETRYABLE_ERRORS,
  Welcome,
  type CmdMsg,
  type EvBatch,
  type Hello,
  type You,
} from "@game/protocol";
import { ClockSync } from "./clock";
import { Emitter, type Unsub } from "./emitter";
import { HashMismatchError, NoRoomError, OutboxFullError, ProtocolError, RestError, TransportClosedError } from "./errors";
import { defaultChannelFactory, handoverChannelName, parseHandover, type ChannelFactory, type ChannelLike, type HandoverMsg } from "./handover";
import { randomId } from "./ids";
import { colyseusBackend, type Backend, type RoomLink } from "./link";
import { defaultStorage, type SeatStorage } from "./storage";

/** live = caught up; syncing = connected, fetching missed events; superseded = another tab or device has the seat. */
export type Status = "connecting" | "syncing" | "live" | "reconnecting" | "superseded" | "closed";

export interface StateInfo {
  seq: number;
  /** Events just applied, or null when the state came from a snapshot. */
  events: GameEvent[] | null;
  snapshot: boolean;
}

/** One value for React's useSyncExternalStore; replaced on every change. */
export interface TransportSnapshot {
  status: Status;
  seq: number;
  state: GameState | null;
  you: You | null;
}

export interface GameTransport {
  readonly status: Status;
  readonly seq: number;
  readonly state: GameState | null;
  readonly you: You | null;
  send(cmd: Command): { cmdId: string; ack: Promise<AckMsg> };
  onState(cb: (s: GameState, info: StateInfo) => void): Unsub;
  onStatus(cb: (s: Status) => void): Unsub;
  onNotice(cb: (n: NoticeMsg) => void): Unsub;
  onError(cb: (e: Error) => void): Unsub;
  subscribe(cb: () => void): Unsub;
  getSnapshot(): TransportSnapshot;
  serverNow(): number;
  sync(fromSeq: number): void;
  takeover(): Promise<void>;
  close(): Promise<void>;
}

export interface ConnectOptions {
  /** HTTP base of the game server, e.g. https://rt.example.com */
  api: string;
  /** WebSocket base, e.g. wss://rt.example.com */
  rt: string;
  code: string;
  /** Player. Without seatToken and spectatorTicket, a stored token for this code is used, else we spectate. */
  seatToken?: string;
  spectatorTicket?: string;
  /** Pin the game: a reused code for another game answers NoRoomError. */
  gameId?: string;
  /** Ignore any stored seat token and join as a spectator. */
  spectate?: boolean;
  clientId?: string;
  storage?: SeatStorage;
  /** Hash mismatches also go to onError (dev, CI, tests). */
  strictHash?: boolean;
  /** Tab handover channel. Default: BroadcastChannel in a browser, none in Node. null turns it off. */
  bc?: ChannelFactory | null;
  /** Listen to visibilitychange, pageshow and online. Default: true when a document exists. */
  visibility?: boolean;
  /** Override REST + socket (unit tests). */
  backend?: Backend;
  /** Called when the transport gives up, with the cmdIds that were never acked. */
  onGiveUp?: (unacked: string[]) => void;
  /** Test hooks. */
  debug?: { dropEv?: (ev: EvMsg) => boolean };
}

interface OutboxEntry {
  msg: CmdMsg;
  resolve: (a: AckMsg) => void;
  reject: (e: Error) => void;
  internalTries: number;
  retryTimer: ReturnType<typeof setTimeout> | null;
  waitResume: boolean;
}

type Role = { kind: "player"; seatToken: string } | { kind: "spectator"; ticket: string | null };

/** Rejoin attempts after a terminal close (deploy, restart, expired reconnection). */
export const RECOVER_DELAYS_MS = [250, 500, 1000, 2000, 4000, 8000, 8000, 8000, 8000, 8000] as const;
/** After those, still offline: try again this often (or at once on wake()), keeping the outbox. */
export const OFFLINE_RETRY_MS = 15_000;
const ONE_RETRY_MS = [250] as const;
const RATE_LIMITED_RETRY_MS = 1000;
const INTERNAL_RETRY_MS = 2000;
const INTERNAL_MAX_RETRIES = 3;
const CONNECT_TIMEOUT_MS = 15_000;

const noop = () => undefined;
const isOurCode = (code: number) => code >= 4100 && code <= 4199;
/** Errors after which retrying cannot help: the room is gone, or the request is refused. */
const isFinal = (err: unknown) =>
  err instanceof NoRoomError || (err instanceof RestError && err.status >= 400 && err.status < 500 && err.status !== 408 && err.status !== 429);
const sameYou = (a: You, b: You) => a.kind === b.kind && (a.kind === "spectator" || (b.kind === "player" && a.seat === b.seat && a.playerId === b.playerId));

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  promise.catch(noop); // callers may ignore it
  return { promise, resolve, reject };
}

interface VisibilityGlobals {
  document?: {
    visibilityState?: string;
    addEventListener(t: string, cb: () => void): void;
    removeEventListener(t: string, cb: () => void): void;
  };
  addEventListener?(t: string, cb: () => void): void;
  removeEventListener?(t: string, cb: () => void): void;
}

/**
 * The client side of docs/stage1-design.md §13 over Colyseus:
 * - hello after every socket open, welcome brings the client to the head (snapshot or events);
 * - ev applied in seq order; gaps are buffered and fetched with one sync in flight;
 * - per-viewer hash checked on welcome and checkpoint evs; a mismatch resyncs from a snapshot;
 * - outbox keyed by cmdId, re-sent after every welcome (paced), removed on a final ack;
 * - terminal closes are recovered by rejoining, except 41xx codes (§1.4);
 * - one tab per seat in a browser: a new tab claims the seat over BroadcastChannel.
 */
export class ColyseusTransport implements GameTransport {
  status: Status = "connecting";
  seq = 0;
  state: GameState | null = null;
  you: You | null = null;
  gameId: string | null;
  readonly code: string;
  /** Sent with this transport's handover messages, to tell them from a duplicated tab's. */
  private readonly inst = randomId();
  private _clientId: string;
  /** sha256 of the room's RNG seed, from the welcome. */
  seedCommitment: string | null = null;
  /** Hash mismatches seen (tests assert 0). */
  hashMismatches = 0;
  /** Last close code from the server, if any. */
  lastCloseCode: number | null = null;
  /** Counters for tests and debug pages. */
  readonly stats = { hellos: 0, welcomes: 0, snapshots: 0, syncs: 0 };

  private readonly opts: ConnectOptions;
  private readonly backend: Backend;
  private readonly storage: SeatStorage;
  private role: Role;
  private seat: number | null = null;

  private link: RoomLink | null = null;
  private ready = false; // welcomed on the current link
  private welcomedOnce = false;
  private firstWelcome = deferred<void>();
  private helloAt = 0;
  private helloPending = false; // the next welcome answers a hello (not a sync)
  private takeoverNext = false;

  private buffer = new Map<number, EvMsg>();
  private syncInFlight: { from: number; timer: ReturnType<typeof setTimeout> } | null = null;
  private snapshotQueued = false;

  private outbox = new Map<string, OutboxEntry>();
  private resendQueue: string[] = [];
  private resendTimer: ReturnType<typeof setInterval> | null = null;

  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private readonly clock = new ClockSync();

  private recovering = false;
  /** Ends the current recover() wait early (wake()). */
  private wakeRecover: (() => void) | null = null;
  private userClosed = false;
  private oneRetryUsed = false;

  private readonly bcFactory: ChannelFactory | null;
  private channel: ChannelLike | null = null;
  private claiming: { done: () => void } | null = null;
  private removeVisibility: (() => void) | null = null;

  private readonly stateEv = new Emitter<[GameState, StateInfo]>();
  private readonly statusEv = new Emitter<[Status]>();
  private readonly noticeEv = new Emitter<[NoticeMsg]>();
  private readonly errorEv = new Emitter<[Error]>();
  private readonly changeEv = new Emitter<[]>();
  private snap: TransportSnapshot = { status: "connecting", seq: 0, state: null, you: null };

  constructor(opts: ConnectOptions) {
    this.opts = opts;
    this.code = opts.code;
    this.gameId = opts.gameId ?? null;
    this.backend = opts.backend ?? colyseusBackend(opts.api, opts.rt);
    this.storage = opts.storage ?? defaultStorage();
    this.bcFactory = opts.bc === undefined ? defaultChannelFactory() : opts.bc;

    let clientId = opts.clientId ?? this.storage.getClientId();
    if (!clientId) {
      clientId = randomId();
      this.storage.setClientId(clientId);
    }
    this._clientId = clientId;

    if (opts.seatToken) this.role = { kind: "player", seatToken: opts.seatToken };
    else if (opts.spectatorTicket) this.role = { kind: "spectator", ticket: opts.spectatorTicket };
    else {
      const gid = opts.spectate ? null : (this.gameId ?? this.storage.getGameId(opts.code));
      const stored = gid ? this.storage.getSeatToken(gid) : null;
      this.role = stored ? { kind: "player", seatToken: stored } : { kind: "spectator", ticket: null };
      if (stored && gid) this.gameId = gid;
    }
  }

  /** Connects and resolves after the first welcome. */
  static async connect(opts: ConnectOptions): Promise<ColyseusTransport> {
    const t = new ColyseusTransport(opts);
    await t.start();
    return t;
  }

  async start(): Promise<void> {
    try {
      const r = await this.backend.rejoin(this.code, this.rejoinReq());
      this.gameId = r.gameId;
      if (this.role.kind === "player") {
        if (r.seat === undefined) throw new ProtocolError("rejoin did not name a seat");
        this.seat = r.seat;
        this.storage.setSeatToken(r.gameId, this.role.seatToken);
        this.storage.setGameId(this.code, r.gameId);
        this.openChannel();
        await this.claim();
      } else if (this.role.ticket === null) {
        this.role.ticket = (await this.backend.spectate(this.code)).ticket;
      }
      this.assertRunning();
      this.installVisibility();
      await this.openLink(false);
      const timeout = setTimeout(() => this.firstWelcome.reject(new Error("no welcome in time")), CONNECT_TIMEOUT_MS);
      try {
        await this.firstWelcome.promise;
      } finally {
        clearTimeout(timeout);
      }
    } catch (err) {
      if (!this.welcomedOnce) await this.shutdown("closed");
      throw err;
    }
  }

  // ---------- public API ----------

  get clientId(): string {
    return this._clientId;
  }

  get unacked(): string[] {
    return [...this.outbox.keys()];
  }

  get viewer(): Viewer | null {
    if (!this.you) return null;
    return this.you.kind === "player" ? this.you.playerId : "spectator";
  }

  /** stateHash(projectFor(local, viewer)), or null before the first welcome. */
  localHash(): string | null {
    const v = this.viewer;
    return this.state && v !== null ? stateHash(projectFor(this.state, v)) : null;
  }

  get syncing(): boolean {
    return this.syncInFlight !== null;
  }

  get clockOffset(): number {
    return this.clock.offset;
  }

  serverNow(): number {
    return Date.now() + this.clock.offset;
  }

  send(cmd: Command): { cmdId: string; ack: Promise<AckMsg> } {
    if (this.status === "closed" || this.status === "superseded") throw new TransportClosedError(this.status);
    if (this.role.kind !== "player") throw new Error("spectators cannot send commands");
    if (this.outbox.size >= Limits.OUTBOX_CAP) throw new OutboxFullError();
    const cmdId = randomId();
    const d = deferred<AckMsg>();
    this.outbox.set(cmdId, { msg: { cmdId, cmd }, resolve: d.resolve, reject: d.reject, internalTries: 0, retryTimer: null, waitResume: false });
    // While a hello is unanswered (also inside the welcome's own state and status
    // events), the welcome re-sends the whole outbox in order, this one last.
    if (this.ready && !this.helloPending) {
      if (this.resendTimer) this.resendQueue.push(cmdId); // keep order behind the paced resend
      else this.link?.send(Msg.Cmd, { cmdId, cmd });
    }
    return { cmdId, ack: d.promise };
  }

  onState(cb: (s: GameState, info: StateInfo) => void): Unsub {
    return this.stateEv.on(cb);
  }

  /** Calls cb with the current status at once. */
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

  /** Ask for a catch-up from fromSeq (0 = snapshot). */
  sync(fromSeq: number): void {
    this.requestSync(fromSeq);
  }

  /** "Play here": take the seat back after being superseded. */
  async takeover(): Promise<void> {
    if (this.status !== "superseded" || this.userClosed || this.role.kind !== "player") return;
    this.takeoverNext = true;
    const old = this.link;
    this.link = null;
    if (old) void old.leave();
    // Before any await: a wake() meanwhile must not start a second connect (recover).
    this.firstWelcome = deferred<void>();
    this.welcomedOnce = false;
    this.setStatus("reconnecting");
    this.openChannel();
    await this.claim();
    this.assertRunning();
    try {
      await this.backend.rejoin(this.code, this.rejoinReq());
      await this.openLink(false);
      await this.firstWelcome.promise;
    } catch (err) {
      if (this.status !== "superseded") this.fail(this.lastCloseCode ?? undefined);
      throw err;
    }
  }

  /** Visible again, back online, or restored from the bfcache. */
  wake(): void {
    if (this.userClosed || this.status === "superseded" || this.status === "closed") return;
    if (!this.link) {
      if (this.recovering) this.wakeRecover?.(); // offline wait: try now
      else if (this.welcomedOnce) void this.recover(RECOVER_DELAYS_MS);
      return;
    }
    if (!this.ready) return; // SDK is reconnecting, or hello is pending
    this.sendPing();
    this.requestSync(this.seq + 1);
  }

  async close(): Promise<void> {
    await this.shutdown("closed");
  }

  // ---------- connection lifecycle ----------

  private rejoinReq() {
    return {
      ...(this.role.kind === "player" ? { seatToken: this.role.seatToken } : {}),
      ...(this.gameId ? { gameId: this.gameId } : {}),
    };
  }

  private assertRunning() {
    if (this.userClosed || this.status === "closed") throw new TransportClosedError("closed");
    if (this.status === "superseded") throw new TransportClosedError("superseded");
  }

  /** Join (rejoin first unless just done), bind, send hello. Retries the join once (dispose race). */
  private async openLink(rejoinFirst: boolean): Promise<void> {
    if (rejoinFirst) await this.backend.rejoin(this.code, this.rejoinReq());
    let link: RoomLink;
    try {
      link = await this.backend.join(this.code);
    } catch {
      this.assertRunning();
      await this.backend.rejoin(this.code, this.rejoinReq());
      link = await this.backend.join(this.code);
    }
    if (this.userClosed || this.status === "superseded" || this.status === "closed") {
      await link.leave();
      this.assertRunning();
    }
    this.bind(link);
    this.sendHello();
  }

  private bind(link: RoomLink) {
    this.link = link;
    this.ready = false;
    const live = () => this.link === link;
    link.onMessage(Msg.Welcome, (p) => live() && this.onWelcome(p));
    link.onMessage(Msg.Ev, (p) => live() && this.onEv(p));
    link.onMessage(Msg.Ack, (p) => live() && this.onAck(p));
    link.onMessage(Msg.Pong, (p) => live() && this.onPong(p));
    link.onMessage(Msg.Notice, (p) => live() && this.handleNotice(p));
    link.onDrop(() => {
      if (!live()) return;
      this.ready = false;
      this.stopActive();
      if (this.status !== "superseded" && this.status !== "closed") this.setStatus("reconnecting");
    });
    link.onReconnect(() => {
      if (!live()) return;
      if (this.status === "superseded" || this.status === "closed") return void link.leave();
      this.sendHello();
    });
    link.onLeave((code) => {
      if (!live()) return;
      this.link = null;
      this.ready = false;
      this.lastCloseCode = code;
      this.stopActive();
      this.onLinkClosed(code);
    });
  }

  private sendHello() {
    const link = this.link;
    if (!link) return;
    const auth = this.role.kind === "player" ? { seatToken: this.role.seatToken } : { spectatorTicket: this.role.ticket ?? "" };
    // lastSeq only for a state built for this identity and engine version (§8); both are fixed per transport.
    const hello: Hello = {
      protocolVersion: PROTOCOL_VERSION,
      engineVersion: ENGINE_VERSION,
      clientId: this.clientId,
      ...auth,
      ...(this.state ? { lastSeq: this.seq } : {}),
      ...(this.takeoverNext ? { takeover: true } : {}),
    };
    this.helloAt = Date.now();
    this.helloPending = true;
    link.send(Msg.Hello, hello);
    this.stats.hellos++;
    if (this.welcomedOnce && this.status !== "superseded" && this.status !== "closed") this.setStatus("syncing");
  }

  private onLinkClosed(code: number) {
    if (this.userClosed) return void this.setStatus("closed");
    if (this.status === "superseded") return;
    // Replaced: our own clientId bound the seat on another socket that we do not own,
    // so another tab has it. Rejoining would just take it back and loop.
    if (code === Close.Superseded || code === Close.Replaced) return this.becomeSuperseded();
    if (code === Close.AuthFailed && this.role.kind === "spectator" && !this.oneRetryUsed) {
      this.oneRetryUsed = true;
      return void this.recover(ONE_RETRY_MS, true);
    }
    if (code === Close.HelloTimeout && !this.oneRetryUsed) {
      this.oneRetryUsed = true;
      return void this.recover(ONE_RETRY_MS);
    }
    if (isOurCode(code)) return this.fail(code);
    void this.recover(RECOVER_DELAYS_MS); // deploy (4001), backstop (4002), expired reconnection, failed retries
  }

  /**
   * Rejoin with the given delays, then every OFFLINE_RETRY_MS for as long as the errors
   * are network or server errors (wake() cuts a wait short). Gives up only when the room
   * is gone or the server refuses us.
   */
  private async recover(delays: readonly number[], newTicket = false) {
    if (this.recovering) return;
    this.recovering = true;
    this.setStatus("reconnecting");
    try {
      for (let i = 0; ; i++) {
        await this.recoverWait(delays[i] ?? OFFLINE_RETRY_MS);
        if (this.userClosed || this.status === "superseded" || this.status === "closed") return;
        try {
          if (newTicket && this.role.kind === "spectator") this.role.ticket = (await this.backend.spectate(this.code)).ticket;
          await this.openLink(true);
          return; // welcome continues from here; a new close comes back to onLinkClosed
        } catch (err) {
          if (isFinal(err)) break;
          if (err instanceof TransportClosedError) return;
        }
      }
      this.fail(this.lastCloseCode ?? undefined);
    } finally {
      this.recovering = false;
      this.wakeRecover = null;
    }
  }

  private recoverWait(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.wakeRecover = null;
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.wakeRecover = done;
    });
  }

  /** Terminal: status closed, outbox given up. */
  private fail(code?: number) {
    if (this.status === "closed") return;
    this.opts.onGiveUp?.(this.unacked);
    void this.shutdown("closed", code);
  }

  /**
   * Another tab or device has the seat. Unacked commands fail now: replaying them on a
   * later takeover, maybe minutes later, would run stale moves.
   */
  private becomeSuperseded(reason: "superseded" | "handedOver" = "superseded") {
    this.ready = false;
    this.stopActive();
    this.link?.disableReconnect();
    this.dropOutbox(reason);
    this.setStatus("superseded");
  }

  private dropOutbox(reason: "closed" | "superseded" | "handedOver", code?: number) {
    const entries = [...this.outbox.values()];
    this.outbox.clear();
    for (const e of entries) {
      if (e.retryTimer) clearTimeout(e.retryTimer);
      e.reject(new TransportClosedError(reason, code));
    }
  }

  private async shutdown(status: "closed", code?: number) {
    this.userClosed = true; // terminal: nothing reconnects after this
    this.ready = false;
    this.stopActive();
    this.removeVisibility?.();
    this.removeVisibility = null;
    this.closeChannel();
    const link = this.link;
    this.link = null;
    this.dropOutbox("closed", code);
    this.setStatus(status);
    if (link) await link.leave();
  }

  /** Timers that only run while connected. */
  private stopActive() {
    this.stopResend();
    this.clearSync();
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = null;
  }

  // ---------- server messages ----------

  private onWelcome(raw: unknown) {
    const p = Welcome.safeParse(raw);
    if (!p.success) return this.protocolError(`bad welcome: ${p.error.message}`);
    const w = p.data;
    this.stats.welcomes++;
    if (w.snapshot) this.stats.snapshots++;
    this.clearSync();
    const snapshotWanted = this.snapshotQueued;
    this.snapshotQueued = false;
    this.takeoverNext = false;
    if (this.helloAt) {
      this.clock.add(this.helloAt, w.serverNow, Date.now());
      this.helloAt = 0;
    }
    if (this.seat !== null && (w.you.kind !== "player" || w.you.seat !== this.seat)) {
      this.protocolError(`welcome for ${JSON.stringify(w.you)}, expected seat ${this.seat}`);
    }
    if (this.you && !sameYou(this.you, w.you)) {
      this.state = null;
      this.seq = 0;
    }
    // Everything buffered came before this welcome on the same ordered socket (so it is
    // at or below w.seq and covered by it), or from an older socket, maybe from a
    // timeline the server has since lost (a DB restore). Either way it must go.
    this.buffer.clear();
    this.you = w.you;
    this.gameId = w.gameId;
    if (w.seedCommitment) this.seedCommitment = w.seedCommitment;
    this.ready = true;
    this.oneRetryUsed = false;

    let needSnapshot = false;
    if (w.snapshot) {
      this.state = w.snapshot;
      this.seq = w.seq;
      this.emitState(null, true);
      this.checkHash(w.hash, true);
    } else if (!this.state) {
      this.protocolError("welcome with events but no local state");
      needSnapshot = true;
    } else {
      for (const b of w.events ?? []) {
        if (b.seq <= this.seq) continue;
        if (b.seq !== this.seq + 1) break;
        this.applyBatch(b);
      }
      if (this.seq !== w.seq) {
        this.protocolError(`welcome ended at ${this.seq}, expected ${w.seq}`);
        needSnapshot = true;
      } else if (!this.checkHash(w.hash, false)) needSnapshot = true;
    }

    const firstTime = !this.welcomedOnce;
    this.welcomedOnce = true;
    this.setStatus("live");
    if (needSnapshot || (snapshotWanted && !w.snapshot)) this.requestSync(0);
    if (this.helloPending) {
      // After every socket open: the whole outbox again (a sync reply does not need it).
      this.helloPending = false;
      this.startResend();
      this.startPing();
    } else if (w.snapshot && this.state && !this.state.pause) {
      // A snapshot may have folded in the GameResumed that PAUSED commands wait for.
      this.resendPaused();
    }
    if (firstTime) this.firstWelcome.resolve();
  }

  private onEv(raw: unknown) {
    const p = EvMsg.safeParse(raw);
    if (!p.success) return this.protocolError(`bad ev: ${p.error.message}`);
    const ev = p.data;
    if (this.opts.debug?.dropEv?.(ev)) return;
    if (ev.seq <= this.seq) return;
    if (!this.ready || !this.state) {
      this.buffer.set(ev.seq, ev); // the welcome comes first; keep it for after
      return;
    }
    if (ev.seq === this.seq + 1) {
      this.applyBatch(ev);
      if (!this.checkHash(ev.hash, false)) this.requestSync(0);
      this.drainBuffer();
    } else {
      this.buffer.set(ev.seq, ev);
      if (this.buffer.size > Limits.RING_SIZE) {
        this.buffer.clear();
        this.requestSync(0);
      } else this.requestSync(this.seq + 1);
    }
    this.refreshStatus();
  }

  private onAck(raw: unknown) {
    const p = AckMsg.safeParse(raw);
    if (!p.success) return this.protocolError(`bad ack: ${p.error.message}`);
    const a = p.data;
    const e = this.outbox.get(a.cmdId);
    if (!e) return; // a duplicate ack, or a command handed to another tab
    if (a.ok && a.seatToken) this.adoptReissuedToken(e.msg, a.seatToken);
    if (a.ok || !RETRYABLE_ERRORS.has(a.error.code)) return this.finish(e, a);
    switch (a.error.code) {
      case "PAUSED":
        e.waitResume = true; // re-sent after the next GameResumed (or welcome)
        return;
      case "RETRY_LATER":
        return; // re-sent after the next welcome
      case "RATE_LIMITED":
        return this.retryLater(e, RATE_LIMITED_RETRY_MS);
      case "INTERNAL":
        e.internalTries++;
        if (e.internalTries > INTERNAL_MAX_RETRIES) return this.finish(e, a);
        return this.retryLater(e, INTERNAL_RETRY_MS);
    }
  }

  /** The host reissued their own seat: the old token is dead, so keep the new one for rejoin and reload. */
  private adoptReissuedToken(msg: CmdMsg, token: string) {
    if (msg.cmd.type !== "HostReissueSeat" || msg.cmd.seat !== this.seat || this.role.kind !== "player") return;
    this.role.seatToken = token;
    if (this.gameId) this.storage.setSeatToken(this.gameId, token);
  }

  private onPong(raw: unknown) {
    const p = PongMsg.safeParse(raw);
    if (!p.success) return this.protocolError(`bad pong: ${p.error.message}`);
    this.clock.add(p.data.t0, p.data.serverNow, Date.now());
  }

  private handleNotice(raw: unknown) {
    const p = NoticeMsg.safeParse(raw);
    if (!p.success) return this.protocolError(`bad notice: ${p.error.message}`);
    // Superseded: stop now and never reconnect; the 4100 close follows.
    if (p.data.kind === "superseded") this.becomeSuperseded();
    this.noticeEv.emit(p.data);
  }

  // ---------- ordering, hashes, catch-up ----------

  private applyBatch(b: EvBatch) {
    if (!this.state) return;
    // The wire schema is a little wider than GameEvent (AutoAction.action is any name); evolve ignores what it does not know.
    const events = b.events as GameEvent[];
    this.state = fold(this.state, events);
    this.seq = b.seq;
    this.buffer.delete(b.seq);
    this.emitState(events, false);
    if (b.events.some((e) => e.e === "GameResumed")) this.resendPaused();
  }

  private drainBuffer() {
    for (let next = this.buffer.get(this.seq + 1); next && this.state; next = this.buffer.get(this.seq + 1)) {
      this.applyBatch(next);
      if (!this.checkHash(next.hash, false)) this.requestSync(0);
    }
    for (const s of this.buffer.keys()) if (s <= this.seq) this.buffer.delete(s);
  }

  /** True when there is no hash or it matches. */
  private checkHash(expected: string | undefined, fromSnapshot: boolean): boolean {
    if (expected === undefined) return true;
    const actual = this.localHash();
    if (actual === expected) return true;
    this.hashMismatches++;
    const err = new HashMismatchError(this.seq, expected, actual ?? "none");
    if (this.opts.strictHash) this.errorEv.emit(err);
    else console.warn(`[sync-client] ${err.message}`);
    // A snapshot is the server's own state: asking again would loop.
    return fromSnapshot;
  }

  /** At most one sync in flight; a lost reply is retried after SYNC_TIMEOUT_MS. */
  private requestSync(from: number) {
    const link = this.link;
    if (!link || !this.ready) return;
    if (this.syncInFlight) {
      if (from === 0 && this.syncInFlight.from !== 0) this.snapshotQueued = true;
      return;
    }
    this.syncInFlight = {
      from,
      timer: setTimeout(() => {
        this.syncInFlight = null;
        this.requestSync(from === 0 ? 0 : this.seq + 1);
      }, Limits.SYNC_TIMEOUT_MS),
    };
    link.send(Msg.Sync, { fromSeq: from });
    this.stats.syncs++;
    this.refreshStatus();
  }

  private clearSync() {
    if (this.syncInFlight) clearTimeout(this.syncInFlight.timer);
    this.syncInFlight = null;
  }

  private refreshStatus() {
    if (!this.ready || this.status === "superseded" || this.status === "closed") return;
    this.setStatus(this.syncInFlight ? "syncing" : "live");
  }

  // ---------- outbox ----------

  private finish(e: OutboxEntry, a: AckMsg) {
    if (e.retryTimer) clearTimeout(e.retryTimer);
    this.outbox.delete(e.msg.cmdId);
    e.resolve(a);
  }

  private retryLater(e: OutboxEntry, ms: number) {
    if (e.retryTimer) clearTimeout(e.retryTimer);
    e.retryTimer = setTimeout(() => {
      e.retryTimer = null;
      if (this.outbox.get(e.msg.cmdId) === e) this.pump([e.msg.cmdId]);
    }, ms);
  }

  private resendPaused() {
    const ids: string[] = [];
    for (const e of this.outbox.values()) {
      if (!e.waitResume) continue;
      e.waitResume = false;
      ids.push(e.msg.cmdId);
    }
    if (ids.length) this.pump(ids);
  }

  /** After every welcome: the whole outbox, same cmdIds, in order, paced. */
  private startResend() {
    this.stopResend();
    for (const e of this.outbox.values()) {
      if (e.retryTimer) clearTimeout(e.retryTimer);
      e.retryTimer = null;
      e.waitResume = false;
    }
    this.pump([...this.outbox.keys()]);
  }

  /** Paced sender: RESEND_PER_TICK now, then the same every RESEND_TICK_MS. */
  private pump(ids: string[]) {
    if (!this.ready) return; // the next welcome re-sends everything
    for (const id of ids) if (!this.resendQueue.includes(id)) this.resendQueue.push(id);
    if (this.resendTimer || this.resendQueue.length === 0) return;
    this.resendTick();
    if (this.resendQueue.length === 0) return;
    this.resendTimer = setInterval(() => {
      this.resendTick();
      if (this.resendQueue.length === 0) this.stopResend();
    }, Limits.RESEND_TICK_MS);
  }

  private resendTick() {
    for (let i = 0; i < Limits.RESEND_PER_TICK && this.resendQueue.length > 0; ) {
      const e = this.outbox.get(this.resendQueue.shift()!);
      if (!e) continue; // acked meanwhile: skipped, does not use a slot
      this.link?.send(Msg.Cmd, e.msg);
      i++;
    }
  }

  private stopResend() {
    if (this.resendTimer) clearInterval(this.resendTimer);
    this.resendTimer = null;
    this.resendQueue = [];
  }

  // ---------- ping ----------

  private startPing() {
    this.sendPing();
    if (this.pingTimer) return;
    this.pingTimer = setInterval(() => this.sendPing(), Limits.PING_INTERVAL_MS);
  }

  private sendPing() {
    if (this.ready) this.link?.send(Msg.Ping, { t0: Date.now() });
  }

  // ---------- tab handover ----------

  private openChannel() {
    if (this.channel || !this.bcFactory || this.seat === null || !this.gameId) return;
    try {
      this.channel = this.bcFactory(handoverChannelName(this.gameId, this.seat));
    } catch {
      return;
    }
    this.channel.onmessage = (ev) => {
      const m = parseHandover(ev.data);
      if (m && m.inst !== this.inst) this.onHandover(m);
    };
  }

  private closeChannel() {
    this.claiming?.done();
    if (!this.channel) return;
    this.channel.onmessage = null;
    try {
      this.channel.close();
    } catch {
      /* already closed */
    }
    this.channel = null;
  }

  /** Post claim and wait up to HANDOVER_WAIT_MS for a yield. The server rule is the backstop. */
  private claim(): Promise<void> {
    const ch = this.channel;
    if (!ch) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const timer = setTimeout(() => this.claiming?.done(), Limits.HANDOVER_WAIT_MS);
      this.claiming = {
        done: () => {
          clearTimeout(timer);
          this.claiming = null;
          resolve();
        },
      };
      ch.postMessage({ t: "claim", clientId: this.clientId, inst: this.inst } satisfies HandoverMsg);
    });
  }

  private onHandover(m: HandoverMsg) {
    if (m.t === "yield") {
      if (!this.claiming) return;
      if (m.clientId === this._clientId) {
        // A duplicated tab copied our sessionStorage. Two sockets with one clientId would
        // replace each other on the server, so this tab takes a new one.
        this._clientId = randomId();
        this.storage.setClientId(this._clientId);
      }
      for (const msg of m.outbox) {
        if (this.outbox.has(msg.cmdId) || this.outbox.size >= Limits.OUTBOX_CAP) continue;
        const d = deferred<AckMsg>();
        this.outbox.set(msg.cmdId, { msg, resolve: d.resolve, reject: d.reject, internalTries: 0, retryTimer: null, waitResume: false });
      }
      this.claiming.done();
      return;
    }
    // A claim. While claiming ourselves, ignore it: two tabs must not both yield.
    if (this.claiming || this.userClosed || this.status === "superseded" || this.status === "closed") return;
    this.yieldSeat();
  }

  /** Another tab of this browser wants the seat: give it the outbox and leave without a server round trip. */
  private yieldSeat() {
    const outbox = [...this.outbox.values()].map((e) => e.msg);
    this.becomeSuperseded("handedOver");
    const link = this.link;
    this.link = null;
    if (link) void link.leave();
    this.channel?.postMessage({ t: "yield", clientId: this.clientId, inst: this.inst, seq: this.seq, outbox } satisfies HandoverMsg);
  }

  // ---------- visibility ----------

  private installVisibility() {
    const g = globalThis as VisibilityGlobals;
    const want = this.opts.visibility ?? g.document !== undefined;
    if (!want || !g.document || this.removeVisibility) return;
    const doc = g.document;
    const onVis = () => {
      if (doc.visibilityState === undefined || doc.visibilityState === "visible") this.wake();
    };
    const onWake = () => this.wake();
    doc.addEventListener("visibilitychange", onVis);
    g.addEventListener?.("pageshow", onWake);
    g.addEventListener?.("online", onWake);
    this.removeVisibility = () => {
      doc.removeEventListener("visibilitychange", onVis);
      g.removeEventListener?.("pageshow", onWake);
      g.removeEventListener?.("online", onWake);
    };
  }

  // ---------- emit ----------

  private emitState(events: GameEvent[] | null, snapshot: boolean) {
    if (!this.state) return;
    this.touch();
    this.stateEv.emit(this.state, { seq: this.seq, events, snapshot });
  }

  private setStatus(s: Status) {
    if (this.status === s) return;
    this.status = s;
    if ((s === "closed" || s === "superseded") && !this.welcomedOnce) {
      this.firstWelcome.reject(new TransportClosedError(s, this.lastCloseCode ?? undefined));
    }
    this.touch();
    this.statusEv.emit(s);
  }

  private touch() {
    this.snap = { status: this.status, seq: this.seq, state: this.state, you: this.you };
    this.changeEv.emit();
  }

  private protocolError(msg: string) {
    this.errorEv.emit(new ProtocolError(msg));
  }
}
