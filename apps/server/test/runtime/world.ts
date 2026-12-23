// Shared setup for RoomRuntime unit tests: fake clock, fake scheduler, memory persistence.
import { ENGINE_VERSION, type Command, type ToyConfig } from "@game/engine";
import { PROTOCOL_VERSION, type ServerPayloads } from "@game/protocol";
import { randomUUID } from "node:crypto";
import { createHmacRng } from "../../src/crypto/hmacRng";
import { createSecretBox } from "../../src/crypto/secretBox";
import { createTicketSigner } from "../../src/crypto/tokens";
import { FakeClock, FakeScheduler, MemoryPersistence, RecordingConn, silentLog } from "../../src/runtime/fakes";
import { RoomRuntime, type RuntimeDeps, type RuntimeLimits } from "../../src/runtime/RoomRuntime";

export const KEY = Buffer.alloc(32, 7);

export interface World {
  clock: FakeClock;
  sched: FakeScheduler;
  db: MemoryPersistence;
  deps: RuntimeDeps;
}

export function makeWorld(limits: Partial<RuntimeLimits> = {}, db = new MemoryPersistence(), clock = new FakeClock()): World {
  const sched = new FakeScheduler(clock);
  const deps: RuntimeDeps = {
    persistence: db,
    clock,
    scheduler: sched,
    secretBox: createSecretBox(KEY),
    rngFactory: createHmacRng,
    tickets: createTicketSigner(KEY),
    log: silentLog,
    limits,
  };
  return { clock, sched, db, deps };
}

/** Same DB and clock, fresh scheduler: the old process's timers are gone (a crash). */
export function restartWorld(w: World, limits: Partial<RuntimeLimits> = {}): World {
  return makeWorld({ ...w.deps.limits, ...limits }, w.db, w.clock);
}

export async function newGame(w: World, players = 2, config: Partial<Omit<ToyConfig, "gameId">> = {}) {
  const gameId = randomUUID();
  const { runtime: rt, seatToken } = RoomRuntime.create(w.deps, { gameId, code: "ABCDEF", hostName: "host", config });
  const tokens = [seatToken];
  for (let i = 1; i < players; i++) tokens.push((await rt.claimSeat(`p${i}`)).seatToken);
  return { rt, tokens, gameId };
}

let n = 0;
export interface HelloOpts {
  clientId?: string;
  lastSeq?: number;
  takeover?: boolean;
  conn?: RecordingConn;
}

export function hello(rt: RoomRuntime, auth: { seatToken: string } | { spectatorTicket: string }, o: HelloOpts = {}): RecordingConn {
  const conn = o.conn ?? new RecordingConn(`conn${++n}`);
  if (!o.conn) rt.open(conn);
  rt.message(conn, "hello", {
    protocolVersion: PROTOCOL_VERSION,
    engineVersion: ENGINE_VERSION,
    clientId: o.clientId ?? `client-${n}-xxxx`,
    ...auth,
    ...(o.lastSeq !== undefined ? { lastSeq: o.lastSeq } : {}),
    ...(o.takeover ? { takeover: true } : {}),
  });
  return conn;
}

export const player = (rt: RoomRuntime, token: string, o: HelloOpts = {}) => hello(rt, { seatToken: token }, o);
export const spectator = (rt: RoomRuntime, o: HelloOpts = {}) => hello(rt, { spectatorTicket: rt.issueTicket() }, o);

let c = 0;
export function cmd(rt: RoomRuntime, conn: RecordingConn, command: Command, cmdId = `cmd-${++c}-xxxxxxxx`): string {
  rt.message(conn, "cmd", { cmdId, cmd: command });
  return cmdId;
}

export function ackFor(conn: RecordingConn, cmdId: string): ServerPayloads["ack"] | undefined {
  return conn.of("ack").filter((a) => a.cmdId === cmdId).at(-1);
}

export const eventsOf = (conn: RecordingConn) => conn.of("ev").flatMap((e) => e.events);
export const evNames = (conn: RecordingConn) => eventsOf(conn).map((e) => e.e);

/** Starts the game with every seat connected. Returns the player conns. */
export function startGame(rt: RoomRuntime, tokens: string[]) {
  const conns = tokens.map((t) => player(rt, t));
  const a = cmd(rt, conns[0]!, { type: "Start" });
  if (!ackFor(conns[0]!, a)?.ok) throw new Error("start failed");
  return conns;
}
