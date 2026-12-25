import { Client, type Room } from "@colyseus/sdk";
import { ENGINE_VERSION } from "@game/engine";
import {
  Msg,
  PROTOCOL_VERSION,
  type AckMsg,
  type CmdMsg,
  type EvMsg,
  type Hello,
  type NoticeMsg,
  type PongMsg,
  type Welcome,
} from "@game/protocol";
import { waitFor } from "./wait";

/**
 * A test player on a bare SDK room: no outbox, no ordering, no auto-reconnect. For
 * tests that need to break the protocol on purpose (dedupe, bad hello, spectator cmd).
 */
export interface RawPlayer {
  name: string;
  room: Room;
  welcomes: Welcome[];
  evs: EvMsg[];
  acks: AckMsg[];
  notices: NoticeMsg[];
  pongs: PongMsg[];
  /** Highest seq seen in a welcome or ev. */
  readonly seq: number;
  /** Close code once the room is gone, else null. */
  readonly closeCode: number | null;
  closed: Promise<number>;
  hello(h: Partial<Hello> & ({ seatToken: string } | { spectatorTicket: string })): void;
  send(type: string, payload: unknown): void;
  /** Sends a cmd and returns its cmdId (random unless given). */
  cmd(cmd: CmdMsg["cmd"], cmdId?: string): string;
  waitForWelcome(n?: number, timeoutMs?: number): Promise<Welcome>;
  waitForSeq(n: number, timeoutMs?: number): Promise<void>;
  waitForAck(cmdId: string, timeoutMs?: number): Promise<AckMsg>;
  waitForClose(timeoutMs?: number): Promise<number>;
  leave(): Promise<void>;
}

export function helloMsg(h: Partial<Hello> & ({ seatToken: string } | { spectatorTicket: string })): Hello {
  return {
    protocolVersion: PROTOCOL_VERSION,
    engineVersion: ENGINE_VERSION,
    clientId: globalThis.crypto.randomUUID(),
    ...h,
  } as Hello;
}

export function wrapRawRoom(name: string, room: Room): RawPlayer {
  room.reconnection.enabled = false; // close codes must reach the test
  const welcomes: Welcome[] = [];
  const evs: EvMsg[] = [];
  const acks: AckMsg[] = [];
  const notices: NoticeMsg[] = [];
  const pongs: PongMsg[] = [];
  let seq = 0;
  let closeCode: number | null = null;
  let resolveClosed!: (c: number) => void;
  const closed = new Promise<number>((r) => (resolveClosed = r));
  room.onMessage(Msg.Welcome, (w: Welcome) => {
    welcomes.push(w);
    seq = Math.max(seq, w.seq);
  });
  room.onMessage(Msg.Ev, (e: EvMsg) => {
    evs.push(e);
    seq = Math.max(seq, e.seq);
  });
  room.onMessage(Msg.Ack, (a: AckMsg) => acks.push(a));
  room.onMessage(Msg.Notice, (n: NoticeMsg) => notices.push(n));
  room.onMessage(Msg.Pong, (p: PongMsg) => pongs.push(p));
  room.onLeave((code) => {
    closeCode = code;
    resolveClosed(code);
  });
  const p: RawPlayer = {
    name,
    room,
    welcomes,
    evs,
    acks,
    notices,
    pongs,
    get seq() {
      return seq;
    },
    get closeCode() {
      return closeCode;
    },
    closed,
    hello: (h) => room.send(Msg.Hello, helloMsg(h)),
    send: (type, payload) => room.send(type, payload),
    cmd(cmd, cmdId = globalThis.crypto.randomUUID()) {
      room.send(Msg.Cmd, { cmdId, cmd } satisfies CmdMsg);
      return cmdId;
    },
    async waitForWelcome(n = 1, t = 5000) {
      await waitFor(() => welcomes.length >= n, t, `${name} welcome #${n}`);
      return welcomes[n - 1]!;
    },
    waitForSeq: (n, t = 5000) => waitFor(() => seq >= n, t, `${name} seq>=${n}`),
    async waitForAck(cmdId, t = 5000) {
      await waitFor(() => acks.some((a) => a.cmdId === cmdId), t, `${name} ack ${cmdId}`);
      return acks.find((a) => a.cmdId === cmdId)!;
    },
    async waitForClose(t = 5000) {
      await waitFor(() => closeCode !== null, t, `${name} close`);
      return closeCode!;
    },
    async leave() {
      if (closeCode === null) await room.leave(true).catch(() => undefined);
    },
  };
  return p;
}

/** joinById with empty options (all auth is in hello). Call hello() next. */
export async function rawJoin(rt: string, code: string, name = "raw"): Promise<RawPlayer> {
  const client = new Client(rt);
  client.http.options.credentials = "omit";
  return wrapRawRoom(name, await client.joinById(code, {}));
}

/**
 * Sends several cmds back to back in one tick (no await in between), one per raw player,
 * so the server receives them together. Returns the cmdIds in order.
 */
export function rawTogether(sends: Array<{ p: RawPlayer; cmd: CmdMsg["cmd"]; cmdId?: string }>): string[] {
  return sends.map(({ p, cmd, cmdId }) => p.cmd(cmd, cmdId));
}
