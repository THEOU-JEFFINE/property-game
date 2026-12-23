import { Room, type Client } from "@colyseus/core";
import {
  CmdEnvelope,
  ENGINE_VERSION,
  JoinOptions,
  Msg,
  PROTOCOL_VERSION,
  RoomCode,
  SYNC_PAGE_SIZE,
  SyncRequest,
  type Ack,
  type Batch,
  type GameEvent,
  type Hello,
  type SyncReply,
} from "@game/protocol";
import { randomBytes } from "node:crypto";
import type { Logger } from "pino";
import type { Journal } from "../journal";

export interface EchoRoomDeps {
  journal: Journal;
  log: Logger;
  /** Seconds a dropped client's seat is held. Stage 0 spike (c). */
  reconnectSeconds: number;
}

/** Injected once at boot by app.ts. */
let deps: EchoRoomDeps | null = null;
export function setEchoRoomDeps(d: EchoRoomDeps) {
  deps = d;
}

/**
 * Only our own REST routes create rooms (matchMaker.createRoom runs in-process). Colyseus'
 * public create/joinOrCreate routes are switched off, and this per-process token is a second lock.
 */
export const SERVER_CREATE_TOKEN = { key: "__serverCreate", value: randomBytes(16).toString("hex") } as const;

/** A client may have one sync answered per interval; extra requests are merged into one. */
const SYNC_MIN_INTERVAL_MS = 250;

interface CreateOptions {
  code: string;
  [SERVER_CREATE_TOKEN.key]?: string;
}

interface SyncState {
  lastServedAt: number;
  /** fromSeq of a request waiting for the interval to pass. */
  queuedFrom: number | null;
}

/**
 * Stage 0 sync-core room. Proves, without any Colyseus Schema state:
 *  (a) message-only state: one ordered {seq, events} stream, acks correlated by cmdId
 *  (b) roomId = our room code
 *  (c) allowReconnection() from onDrop() holds the seat
 *  (d) setMetadata() replaces (does not merge) metadata
 * Commands are journaled (committed) before any broadcast or ack.
 * Replaced by GameRoom + RoomRuntime in Stage 1.
 */
export class EchoRoom extends Room<{ metadata: { code: string; players: number; status?: string } }> {
  override maxClients = 12;
  override patchRate = null; // no Schema state: nothing to patch
  // Colyseus counts messages in fixed 1 s windows and force-closes the socket (no auto-reconnect)
  // when exceeded. Keep it as a loose abuse backstop only; Stage 1's RoomRuntime adds a per-seat
  // token bucket that rejects commands with RATE_LIMITED instead of disconnecting (ADR 0001).
  override maxMessagesPerSecond = 60;

  private seq = 0;
  private code = "";
  private names = new Map<string, string>();
  private syncs = new Map<string, SyncState>();

  private get d(): EchoRoomDeps {
    if (!deps) throw new Error("EchoRoom deps not set");
    return deps;
  }

  override messages = {
    [Msg.Cmd]: (client: Client, raw: unknown) => this.onCmd(client, raw),
    [Msg.Sync]: (client: Client, raw: unknown) => this.onSync(client, raw),
  };

  override onCreate(options: CreateOptions) {
    if (options?.[SERVER_CREATE_TOKEN.key] !== SERVER_CREATE_TOKEN.value) throw new Error("rooms are created by the server only");
    const code = RoomCode.parse(options.code);
    this.code = code;
    this.roomId = code; // spike (b)
    this.seq = this.d.journal.lastSeq(code); // continue after a restart or auto-dispose
    void this.setMetadata({ code, players: 0 });
    this.d.log.info({ roomCode: code, seq: this.seq }, "room created");
  }

  override onJoin(client: Client, options: unknown) {
    const parsed = JoinOptions.safeParse(options ?? {});
    this.names.set(client.sessionId, (parsed.success && parsed.data.nickname) || "guest");
    const hello: Hello = { protocol: PROTOCOL_VERSION, engine: ENGINE_VERSION, roomCode: this.code, lastSeq: this.seq };
    client.send(Msg.Hello, hello);
    void this.setMetadata({ code: this.code, players: this.clients.length });
  }

  override async onDrop(client: Client) {
    // spike (c): hold the seat; the SDK reconnects automatically.
    try {
      await this.allowReconnection(client, this.d.reconnectSeconds);
    } catch {
      /* timed out: onLeave runs */
    }
  }

  override onLeave(client: Client) {
    this.names.delete(client.sessionId);
    this.syncs.delete(client.sessionId);
    void this.setMetadata({ code: this.code, players: this.clients.length });
  }

  private onSync(client: Client, raw: unknown) {
    const parsed = SyncRequest.safeParse(raw);
    if (!parsed.success) return;
    const st = this.syncs.get(client.sessionId) ?? { lastServedAt: 0, queuedFrom: null };
    this.syncs.set(client.sessionId, st);
    const wait = st.lastServedAt + SYNC_MIN_INTERVAL_MS - Date.now();
    if (wait <= 0) return this.serveSync(client, st, parsed.data.fromSeq);
    // Merge: answer once, from the lowest seq anyone asked for, when the interval has passed.
    const pending = st.queuedFrom !== null;
    st.queuedFrom = Math.min(st.queuedFrom ?? Infinity, parsed.data.fromSeq);
    if (!pending) {
      this.clock.setTimeout(() => {
        if (!this.syncs.has(client.sessionId) || st.queuedFrom === null) return;
        const from = st.queuedFrom;
        st.queuedFrom = null;
        this.serveSync(client, st, from);
      }, wait);
    }
  }

  private serveSync(client: Client, st: SyncState, fromSeq: number) {
    st.lastServedAt = Date.now();
    const batches = this.d.journal.since(this.code, fromSeq - 1, SYNC_PAGE_SIZE);
    const upTo = batches.at(-1)?.seq ?? fromSeq - 1;
    const reply: SyncReply = { batches, head: this.seq, more: upTo < this.seq };
    client.send(Msg.SyncReply, reply);
  }

  private onCmd(client: Client, raw: unknown) {
    const parsed = CmdEnvelope.safeParse(raw);
    if (!parsed.success) {
      const id = (raw as { cmdId?: unknown } | null)?.cmdId;
      const cmdId = typeof id === "string" ? id.slice(0, 64) : "";
      client.send(Msg.Ack, { cmdId, status: "rejected", reason: "BAD_REQUEST" } satisfies Ack);
      return;
    }
    const { cmdId, cmd } = parsed.data;
    const { journal, log } = this.d;

    const dupSeq = journal.findCmd(this.code, cmdId);
    if (dupSeq !== null) {
      client.send(Msg.Ack, { cmdId, status: "duplicate", seq: dupSeq } satisfies Ack);
      return;
    }

    const events: GameEvent[] = [{ e: "Echoed", by: this.names.get(client.sessionId) ?? "guest", text: cmd.text }];
    const seq = this.seq + 1;
    try {
      journal.append(this.code, seq, cmdId, client.sessionId, events, Date.now()); // committed to disk here
    } catch (err) {
      log.error({ err, roomCode: this.code, cmdId }, "journal append failed");
      client.send(Msg.Ack, { cmdId, status: "rejected", reason: "INTERNAL" } satisfies Ack);
      return;
    }
    this.seq = seq;

    const batch: Batch = { seq, events };
    this.broadcast(Msg.Batch, batch);
    client.send(Msg.Ack, { cmdId, status: "accepted", seq } satisfies Ack);
  }
}
