import {
  createTestRng,
  decide,
  fold,
  initialSecret,
  initialState,
  isHashCheckpoint,
  projectFor,
  redactFor,
  stateHash,
  type DecideInput,
  type GameEvent,
  type GameState,
  type ServerSecret,
  type SystemCommand,
  type Viewer,
} from "@game/engine";
import { CmdMsg, Hello, type AckMsg, type EvBatch, type Welcome } from "@game/protocol";
import type { Backend, RoomLink } from "@game/sync-client";
import type { TableRest } from "../src";

const CODE = "MEMRMS";
const GAME = "mem-game";

interface Conn {
  viewer: Viewer | null;
  deliver(type: string, payload: unknown): void;
}

/**
 * A small in-process stand-in for the real server: one room, the engine, the welcome,
 * ev and ack rules. Messages cross with a microtask, like a network hop. For testkit's
 * own tests only; the real rules live in apps/server.
 */
export class MemoryServer {
  state: GameState = initialState({ gameId: GAME, turnMs: 60_000, maxSeats: 12, minPlayers: 1 });
  secret: ServerSecret = initialSecret();
  rng = createTestRng(7);
  log: GameEvent[][] = [];
  tokens: string[] = [];
  acks = new Map<string, AckMsg>();
  conns = new Set<Conn>();
  syncs = 0;
  /** Set to drop live evs to some conns (gap tests). */
  dropEv: ((seq: number, viewer: Viewer | null) => boolean) | null = null;

  get seq() {
    return this.log.length;
  }

  viewerHash(v: Viewer): string {
    return stateHash(projectFor(this.state, v));
  }

  private run(input: DecideInput, cmdId?: string): AckMsg | null {
    const r = decide(this.state, this.secret, input, { now: Date.now(), rng: this.rng });
    if (!r.ok) return cmdId ? { cmdId, ok: false, error: r.error } : null;
    if (r.events.length === 0) return null;
    this.state = fold(this.state, r.events);
    this.secret = r.secret;
    this.log.push(r.events);
    const seq = this.seq;
    const by = typeof input.actor === "number" ? input.actor : null;
    for (const c of this.conns) {
      if (c.viewer === null || this.dropEv?.(seq, c.viewer)) continue;
      const hash = isHashCheckpoint(seq, r.events) ? this.viewerHash(c.viewer) : undefined;
      c.deliver("ev", {
        seq,
        events: redactFor(r.events, c.viewer),
        ...(cmdId && by !== null ? { cause: { cmdId, by } } : {}),
        ...(hash ? { hash } : {}),
      });
    }
    return cmdId ? { cmdId, ok: true, seq } : null;
  }

  private system(cmd: SystemCommand) {
    this.run({ actor: "system", cmd });
  }

  private welcome(c: Conn, lastSeq: number | undefined): Welcome {
    const v = c.viewer!;
    const base = {
      you: v === "spectator" ? ({ kind: "spectator" } as const) : ({ kind: "player", seat: v, isHost: v === 0 } as const),
      gameId: GAME,
      code: CODE,
      serverNow: Date.now(),
      seq: this.seq,
      hash: this.viewerHash(v),
    };
    if (!lastSeq || lastSeq > this.seq) return { ...base, snapshot: projectFor(this.state, v) };
    const events: EvBatch[] = [];
    for (let s = lastSeq + 1; s <= this.seq; s++) events.push({ seq: s, events: redactFor(this.log[s - 1]!, v) });
    return { ...base, events };
  }

  private message(c: Conn, type: string, raw: unknown) {
    if (type === "hello") {
      const h = Hello.parse(raw);
      if (h.seatToken) {
        const seat = this.tokens.indexOf(h.seatToken);
        if (seat < 0) throw new Error("bad token");
        c.viewer = seat;
        if (!this.state.seats[seat]?.connected) this.system({ type: "PlayerConnection", seat, connected: true });
      } else c.viewer = "spectator";
      c.deliver("welcome", this.welcome(c, h.lastSeq));
    } else if (type === "sync") {
      this.syncs++;
      const from = (raw as { fromSeq: number }).fromSeq;
      c.deliver("welcome", this.welcome(c, from === 0 ? undefined : from - 1));
    } else if (type === "ping") {
      c.deliver("pong", { t0: (raw as { t0: number }).t0, serverNow: Date.now() });
    } else if (type === "cmd") {
      const m = CmdMsg.parse(raw);
      if (typeof c.viewer !== "number") throw new Error("not a player");
      const ack = this.acks.get(m.cmdId) ?? this.run({ actor: c.viewer, cmd: m.cmd }, m.cmdId)!;
      this.acks.set(m.cmdId, ack);
      c.deliver("ack", ack);
    }
  }

  private addSeat(name: string) {
    const seat = this.state.seats.length;
    this.system({ type: "AddPlayer", name });
    const token = `tok${String(seat).padStart(2, "0")}`.padEnd(22, "x");
    this.tokens.push(token);
    return { seat, token };
  }

  readonly rest: TableRest = {
    createRoom: async ({ nickname }) => {
      const s = this.addSeat(nickname);
      return { code: CODE, gameId: GAME, seatToken: s.token, seat: 0 };
    },
    joinSeat: async (_code, { nickname }) => {
      const s = this.addSeat(nickname);
      return { gameId: GAME, seatToken: s.token, seat: s.seat };
    },
    rejoin: async (_code, req = {}) => {
      const seat = req.seatToken ? this.tokens.indexOf(req.seatToken) : -1;
      return { code: CODE, gameId: GAME, status: "active", ...(seat >= 0 ? { seat } : {}) };
    },
    spectate: async () => ({ gameId: GAME, ticket: "memory-ticket-0000" }),
  };

  backend(): Backend {
    return {
      rejoin: (code, req) => this.rest.rejoin(code, req),
      spectate: (code) => this.rest.spectate(code),
      join: async () => this.link(),
    };
  }

  private link(): RoomLink {
    const handlers = new Map<string, (p: unknown) => void>();
    const leaves: ((c: number) => void)[] = [];
    const conn: Conn = {
      viewer: null,
      deliver: (type, payload) => {
        const copy = structuredClone(payload);
        queueMicrotask(() => this.conns.has(conn) && handlers.get(type)?.(copy));
      },
    };
    this.conns.add(conn);
    return {
      send: (type, payload) => {
        const copy = structuredClone(payload);
        queueMicrotask(() => this.conns.has(conn) && this.message(conn, type, copy));
      },
      onMessage: (type, cb) => void handlers.set(type, cb),
      onDrop: () => undefined,
      onReconnect: () => undefined,
      onLeave: (cb) => void leaves.push(cb),
      leave: async () => {
        if (!this.conns.delete(conn)) return;
        for (const cb of leaves) cb(4000);
      },
      disableReconnect: () => undefined,
    };
  }
}
