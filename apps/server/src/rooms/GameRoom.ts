// Thin Colyseus adapter over RoomRuntime. No Schema state: patchRate null, messages only.
import { Room, type Client, type Deferred } from "@colyseus/core";
import { Limits, RoomCode, type ServerPayloads } from "@game/protocol";
import type { Logger } from "pino";
import type { Conn } from "../runtime/ports";
import type { RoomRuntime } from "../runtime/RoomRuntime";
import { SERVER_CREATE_TOKEN, type RoomRegistry } from "./registry";

export interface GameRoomDeps {
  registry: RoomRegistry;
  log: Logger;
  /** Seconds a dropped client's seat is held for an SDK reconnect. */
  reconnectSeconds: number;
}

/** Injected once at boot by app.ts. */
let deps: GameRoomDeps | null = null;
export function setGameRoomDeps(d: GameRoomDeps) {
  deps = d;
}

interface CreateOptions {
  code: string;
  gameId: string;
  [SERVER_CREATE_TOKEN.key]?: string;
}

/** One Colyseus client as a runtime Conn. Survives an SDK reconnect (same sessionId). */
class ClientConn implements Conn {
  /** Set when the runtime closed it: no reconnection hold. */
  closing = false;
  hold: Deferred<Client> | null = null;
  constructor(public client: Client) {}
  get id() {
    return this.client.sessionId;
  }
  send<T extends keyof ServerPayloads>(type: T, msg: ServerPayloads[T]) {
    if (this.hold || this.closing) return;
    this.client.send(type, msg);
  }
  close(code: number) {
    if (this.closing) return;
    this.closing = true;
    if (this.hold) {
      // Dropped and held: refuse the SDK reconnect. Colyseus then calls onLeave.
      this.hold.reject(new Error("closed by server"));
      return;
    }
    this.client.leave(code);
  }
}

export class GameRoom extends Room<{ metadata: { code: string; gameId: string } }> {
  // 12 seats + 24 spectators + room for sockets that are mid-handover or reserved. Above
  // what one IP can reserve at once (app.ts matchmake limit, 5 s reservations).
  override maxClients = 64;
  override patchRate = null;
  // Loose abuse backstop only: Colyseus force-closes (4002) instead of rejecting. The
  // runtime's per-seat token bucket answers RATE_LIMITED (ADR 0001).
  override maxMessagesPerSecond = Limits.COLYSEUS_MAX_MSG_PER_SEC;

  private runtime!: RoomRuntime;
  private conns = new Map<string, ClientConn>();

  private get d(): GameRoomDeps {
    if (!deps) throw new Error("GameRoom deps not set");
    return deps;
  }

  override onCreate(options: CreateOptions) {
    if (options?.[SERVER_CREATE_TOKEN.key] !== SERVER_CREATE_TOKEN.value) throw new Error("rooms are created by the server only");
    const code = RoomCode.parse(options.code);
    const rt = this.d.registry.get(String(options.gameId));
    if (!rt || rt.code !== code) throw new Error("no runtime for this room");
    this.runtime = rt;
    this.roomId = code;
    // A matchmake call holds a seat until the socket arrives; keep that short so bare
    // POST /matchmake/joinById calls cannot keep the room locked (maxClients).
    this.seatReservationTimeout = Limits.SEAT_RESERVATION_SEC;
    void this.setMetadata({ code, gameId: rt.gameId });
    this.onMessage("*", (client: Client, type: string | number, msg: unknown) => {
      const conn = this.conns.get(client.sessionId);
      if (conn) rt.message(conn, String(type), msg);
    });
    this.d.log.info({ roomCode: code, gameId: rt.gameId, seq: rt.seq }, "room created");
  }

  override onJoin(client: Client) {
    const conn = new ClientConn(client);
    this.conns.set(client.sessionId, conn);
    this.runtime.open(conn);
  }

  override onDrop(client: Client) {
    const conn = this.conns.get(client.sessionId);
    if (!conn) return;
    this.runtime.drop(conn);
    if (conn.closing) return; // closed by us: no hold, Colyseus calls onLeave
    // Only a socket that holds a seat gets a reconnect hold. Unbound and spectator
    // sockets would each lock a client slot for minutes; they rejoin over REST instead.
    if (!this.runtime.holdsSeat(conn.id)) return;
    const hold = this.allowReconnection(client, this.d.reconnectSeconds);
    conn.hold = hold;
    hold.then(
      () => {},
      () => {},
    );
  }

  override onReconnect(client: Client) {
    const conn = this.conns.get(client.sessionId);
    if (!conn) return;
    conn.hold = null;
    conn.client = client;
    this.runtime.reconnect(conn);
  }

  override onLeave(client: Client) {
    const conn = this.conns.get(client.sessionId);
    if (!conn) return;
    // Seat removal after the hold expires is Stage 2; presence is already handled by
    // the runtime's disconnect grace.
    if (conn.hold && !conn.closing) this.d.log.info({ gameId: this.runtime.gameId, sessionId: client.sessionId }, "reconnect hold expired");
    conn.hold = null;
    conn.closing = true;
    this.conns.delete(client.sessionId);
    this.runtime.leave(conn);
  }

  override onDispose() {
    // The runtime stops with its Colyseus room; the next ensureRoom restores it (rebasing timers).
    if (this.runtime) this.d.registry.unload(this.runtime);
  }
}
