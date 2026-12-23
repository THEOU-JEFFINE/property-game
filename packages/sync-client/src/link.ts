import { Client, type Room } from "@colyseus/sdk";
import type { RejoinReq, RejoinRes, SpectateRes } from "@game/protocol";
import { RestClient } from "./rest";

/**
 * One room connection, as the transport sees it. The Colyseus Room is wrapped so unit
 * tests can drive the transport with a fake.
 */
export interface RoomLink {
  send(type: string, payload: unknown): void;
  onMessage(type: string, cb: (payload: unknown) => void): void;
  /** Socket dropped; the SDK is retrying. */
  onDrop(cb: (code: number) => void): void;
  /** The SDK reconnected the same session. The server needs a new hello. */
  onReconnect(cb: () => void): void;
  /** The room is gone for good, with the close code. */
  onLeave(cb: (code: number) => void): void;
  /** Consented leave (4000). Also stops SDK auto-reconnect. */
  leave(): Promise<void>;
  /** Stop SDK auto-reconnect without leaving (a close is coming). */
  disableReconnect(): void;
}

/** What the transport needs from the outside world. */
export interface Backend {
  rejoin(code: string, req: RejoinReq): Promise<RejoinRes>;
  spectate(code: string): Promise<SpectateRes>;
  join(code: string): Promise<RoomLink>;
}

export const LEAVE_TIMEOUT_MS = 1_500;

export function wrapColyseusRoom(room: Room): RoomLink {
  // SDK defaults: no auto-reconnect in a room's first 5 s, give up after 15 tries (ADR 0001).
  room.reconnection.minUptime = 0;
  room.reconnection.maxRetries = 30;
  room.reconnection.maxEnqueuedMessages = 0; // our outbox owns retries
  return {
    send: (type, payload) => room.send(type, payload),
    onMessage: (type, cb) => void room.onMessage(type, cb),
    onDrop: (cb) => void room.onDrop((code) => cb(code)),
    onReconnect: (cb) => void room.onReconnect(() => cb()),
    onLeave: (cb) => void room.onLeave((code) => cb(code)),
    leave: async () => {
      room.reconnection.enabled = false;
      // leave(true) waits for the server's close frame, which never comes on a half-open
      // socket. Give it a moment, then close the socket ourselves.
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timedOut = new Promise<"timeout">((r) => (timer = setTimeout(() => r("timeout"), LEAVE_TIMEOUT_MS)));
      const r = await Promise.race([room.leave(true).catch(() => undefined), timedOut]);
      clearTimeout(timer);
      if (r === "timeout") {
        try {
          room.connection.close();
        } catch {
          /* already closed */
        }
      }
    },
    disableReconnect: () => {
      room.reconnection.enabled = false;
    },
  };
}

/** Joins with an SDK client that sends no credentials (ADR 0001: CORS never allows them). */
export async function joinColyseus(rt: string, code: string): Promise<RoomLink> {
  const client = new Client(rt);
  client.http.options.credentials = "omit";
  // Join options carry nothing: all auth is in hello (docs/stage1-design.md §2).
  return wrapColyseusRoom(await client.joinById(code, {}));
}

export function colyseusBackend(api: string, rt: string, rest: RestClient = new RestClient(api)): Backend {
  return {
    rejoin: (code, req) => rest.rejoin(code, req),
    spectate: (code) => rest.spectate(code),
    join: (code) => joinColyseus(rt, code),
  };
}
