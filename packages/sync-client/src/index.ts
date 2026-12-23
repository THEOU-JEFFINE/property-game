import { Client, type Room } from "@colyseus/sdk";
import {
  Msg,
  PROTOCOL_VERSION,
  type Ack,
  type Batch,
  type CmdEnvelope,
  type Hello,
  type SyncReply,
} from "@game/protocol";

/**
 * The only way UI code talks to a game. Stage 0 has the Colyseus implementation;
 * LocalTransport and ReplayTransport arrive later (plan §4, §9).
 */
export interface GameTransport {
  readonly status: TransportStatus;
  readonly lastSeq: number;
  send(cmd: CmdEnvelope["cmd"]): string;
  onBatch(cb: (b: Batch) => void): () => void;
  onStatus(cb: (s: TransportStatus) => void): () => void;
  close(): Promise<void>;
}

/** live = caught up with the server head; syncing = connected but still fetching missed events. */
export type TransportStatus = "connecting" | "syncing" | "live" | "reconnecting" | "closed";

export class NoRoomError extends Error {
  constructor(code: string) {
    super(`Room ${code} does not exist`);
    this.name = "NoRoomError";
  }
}
export class OutboxFullError extends Error {
  constructor() {
    super("Too many unsent commands; wait for the connection to recover");
    this.name = "OutboxFullError";
  }
}

export interface TransportOptions {
  /** HTTP base of the game server, e.g. https://rt.example.com */
  api: string;
  /** WebSocket base, e.g. wss://rt.example.com */
  rt: string;
  code: string;
  nickname: string;
  /** Called when the transport gives up, with the cmdIds that were never acked. */
  onGiveUp?: (unacked: string[]) => void;
}

const OUTBOX_CAP = 100;
/** Resend pacing after a reconnect, well under the server's 60 msg/s backstop. */
const RESEND_PER_TICK = 10;
const RESEND_TICK_MS = 500;
const SYNC_TIMEOUT_MS = 3000;
/** Rejoin attempts after a terminal close (deploy, restart, expired reconnection). */
const RECOVER_DELAYS_MS = [250, 500, 1000, 2000, 4000, 8000, 8000, 8000, 8000, 8000];

async function rejoin(api: string, code: string): Promise<void> {
  const res = await fetch(`${api}/rooms/${encodeURIComponent(code)}/rejoin`, { method: "POST" });
  if (res.status === 404) throw new NoRoomError(code);
  if (!res.ok) throw new Error(`rejoin failed: ${res.status}`);
}

/** POST rejoin (recreates the room from its journal if needed), then join; retry once on a dispose race. */
async function joinRoom(opts: TransportOptions): Promise<Room> {
  const client = new Client(opts.rt);
  // The SDK sends matchmaking requests with credentials: "include" by default. We use no cookies,
  // and the server never allows credentials (CORS), so a browser would block that request.
  client.http.options.credentials = "omit";
  for (let attempt = 0; ; attempt++) {
    await rejoin(opts.api, opts.code);
    try {
      return await client.joinById(opts.code, { nickname: opts.nickname });
    } catch (err) {
      if (attempt >= 1) throw err; // room was disposing between rejoin and join: try once more
    }
  }
}

/**
 * Colyseus-backed transport with the sync rules from plan §6:
 * - every command carries a cmdId and stays in the outbox until acked; after a reconnect the
 *   outbox is re-sent with the same cmdIds, paced (the server dedupes);
 * - batches are applied strictly in seq order; out-of-order batches are buffered, and one
 *   sync request at a time fetches the gap, page by page, until the client reaches the head;
 * - a terminal close (server deploy, expired reconnection) is recovered by rejoining the room,
 *   keeping lastSeq and the outbox.
 */
export class ColyseusTransport implements GameTransport {
  status: TransportStatus = "connecting";
  lastSeq = 0;
  private head = 0;
  private room!: Room;
  private outbox = new Map<string, CmdEnvelope>();
  private buffer = new Map<number, Batch>();
  private syncPending: { from: number; timer: ReturnType<typeof setTimeout> } | null = null;
  private resendTimer: ReturnType<typeof setInterval> | null = null;
  private resendQueue: string[] = [];
  private closedByUser = false;
  private recovering = false;
  private batchCbs = new Set<(b: Batch) => void>();
  private statusCbs = new Set<(s: TransportStatus) => void>();

  private constructor(private readonly opts: TransportOptions) {}

  static async join(opts: TransportOptions): Promise<ColyseusTransport> {
    const t = new ColyseusTransport(opts);
    t.bind(await joinRoom(opts));
    return t;
  }

  get unacked(): string[] {
    return [...this.outbox.keys()];
  }

  send(cmd: CmdEnvelope["cmd"]): string {
    if (this.status === "closed") throw new Error("transport closed");
    if (this.outbox.size >= OUTBOX_CAP) throw new OutboxFullError();
    const env: CmdEnvelope = { cmdId: globalThis.crypto.randomUUID(), cmd };
    this.outbox.set(env.cmdId, env);
    if (this.resendTimer) this.resendQueue.push(env.cmdId); // keep order behind the paced resend
    else if (this.status !== "reconnecting") this.room.send(Msg.Cmd, env);
    return env.cmdId;
  }

  onBatch(cb: (b: Batch) => void) {
    this.batchCbs.add(cb);
    return () => void this.batchCbs.delete(cb);
  }

  onStatus(cb: (s: TransportStatus) => void) {
    this.statusCbs.add(cb);
    cb(this.status);
    return () => void this.statusCbs.delete(cb);
  }

  async close() {
    this.closedByUser = true;
    this.stopResend();
    this.clearSync();
    this.room.reconnection.enabled = false;
    try {
      await this.room.leave();
    } finally {
      this.setStatus("closed");
    }
  }

  // ---- connection lifecycle ----

  private bind(room: Room) {
    this.room = room;
    // SDK defaults: no auto-reconnect in a room's first 5 s, give up after 15 tries (ADR 0001).
    room.reconnection.minUptime = 0;
    room.reconnection.maxRetries = 30;
    room.reconnection.maxEnqueuedMessages = 0; // our outbox owns retries

    room.onMessage(Msg.Hello, (h: Hello) => {
      if (h.protocol < PROTOCOL_VERSION - 1 || h.protocol > PROTOCOL_VERSION) {
        void this.close(); // Stage 1: notice{protocolMismatch} → hard reload
        return;
      }
      this.head = Math.max(this.head, h.lastSeq);
      this.afterConnect();
    });
    room.onMessage(Msg.Batch, (b: Batch) => this.onLiveBatch(b));
    room.onMessage(Msg.SyncReply, (r: SyncReply) => this.onSyncReply(r));
    room.onMessage(Msg.Ack, (a: Ack) => void this.outbox.delete(a.cmdId));
    room.onDrop(() => {
      this.stopResend();
      this.clearSync();
      this.setStatus("reconnecting");
    });
    room.onReconnect(() => this.afterConnect());
    room.onLeave(() => {
      if (this.room !== room) return; // an old room after recovery
      this.stopResend();
      this.clearSync();
      if (this.closedByUser) return this.setStatus("closed");
      void this.recover(); // deploy (4001), expired reconnection, or failed retries
    });
  }

  /** After the first join, a reconnect or a recovery: catch up, then re-send the outbox (paced). */
  private afterConnect() {
    this.setStatus(this.lastSeq < this.head ? "syncing" : "live");
    this.requestSync(); // also learns the head after a reconnect, where no Hello arrives
    this.startResend();
  }

  private async recover() {
    if (this.recovering) return;
    this.recovering = true;
    this.setStatus("reconnecting");
    try {
      for (const delay of RECOVER_DELAYS_MS) {
        await new Promise((r) => setTimeout(r, delay));
        if (this.closedByUser) return;
        try {
          this.bind(await joinRoom(this.opts));
          return; // Hello → afterConnect
        } catch (err) {
          if (err instanceof NoRoomError) break;
        }
      }
      this.setStatus("closed");
      this.opts.onGiveUp?.(this.unacked);
    } finally {
      this.recovering = false;
    }
  }

  // ---- ordering and catch-up ----

  private onLiveBatch(b: Batch) {
    this.head = Math.max(this.head, b.seq);
    if (b.seq <= this.lastSeq) return;
    if (b.seq === this.lastSeq + 1) {
      this.apply(b);
      this.drainBuffer();
    } else {
      this.buffer.set(b.seq, b);
      this.requestSync();
    }
    this.refreshStatus();
  }

  private onSyncReply(r: SyncReply) {
    this.clearSync();
    this.head = Math.max(this.head, r.head);
    for (const b of r.batches) if (b.seq === this.lastSeq + 1) this.apply(b);
    this.drainBuffer();
    if (this.lastSeq < this.head) this.requestSync();
    this.refreshStatus();
  }

  private apply(b: Batch) {
    this.lastSeq = b.seq;
    this.buffer.delete(b.seq);
    for (const cb of this.batchCbs) cb(b);
  }

  private drainBuffer() {
    for (let next = this.buffer.get(this.lastSeq + 1); next; next = this.buffer.get(this.lastSeq + 1)) this.apply(next);
    for (const seq of this.buffer.keys()) if (seq <= this.lastSeq) this.buffer.delete(seq);
  }

  /** At most one sync in flight; a lost reply is retried after a timeout. */
  private requestSync() {
    if (this.syncPending || this.status === "reconnecting" || this.status === "closed") return;
    const from = this.lastSeq + 1;
    this.syncPending = {
      from,
      timer: setTimeout(() => {
        this.syncPending = null;
        if (this.lastSeq < this.head) this.requestSync();
      }, SYNC_TIMEOUT_MS),
    };
    this.room.send(Msg.Sync, { fromSeq: from });
  }

  private clearSync() {
    if (this.syncPending) clearTimeout(this.syncPending.timer);
    this.syncPending = null;
  }

  private refreshStatus() {
    if (this.status === "syncing" || this.status === "live") this.setStatus(this.lastSeq < this.head ? "syncing" : "live");
  }

  // ---- outbox resend ----

  private startResend() {
    this.stopResend();
    this.resendQueue = [...this.outbox.keys()];
    if (this.resendQueue.length === 0) return;
    const tick = () => {
      for (let i = 0; i < RESEND_PER_TICK && this.resendQueue.length; i++) {
        const env = this.outbox.get(this.resendQueue.shift()!);
        if (env) this.room.send(Msg.Cmd, env); // acked ones were removed from the outbox: skipped
      }
      if (this.resendQueue.length === 0) this.stopResend();
    };
    this.resendTimer = setInterval(tick, RESEND_TICK_MS);
    tick();
  }

  private stopResend() {
    if (this.resendTimer) clearInterval(this.resendTimer);
    this.resendTimer = null;
    this.resendQueue = [];
  }

  private setStatus(s: TransportStatus) {
    if (this.status === s) return;
    this.status = s;
    for (const cb of this.statusCbs) cb(s);
  }
}
