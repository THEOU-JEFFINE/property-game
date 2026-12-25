// Shared setup for RoomRuntime unit tests: fake clock, fake scheduler, memory persistence.
import { ENGINE_VERSION, boardSel, legalActions, nextTimer, type Command, type GameState, type PlayerId, type RulesOverrides } from "@game/engine";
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

export async function newGame(w: World, players = 2) {
  const gameId = randomUUID();
  const { runtime: rt, seatToken } = RoomRuntime.create(w.deps, { gameId, code: "ABCDEF", hostName: "host" });
  const tokens = [seatToken];
  for (let i = 1; i < players; i++) tokens.push((await rt.claimSeat(`p${i}`)).seatToken);
  return { rt, tokens, gameId };
}

export const stateOf = (rt: RoomRuntime): GameState => rt.debugState().state;
export const pidAt = (rt: RoomRuntime, seat: number): PlayerId => rt.playerIdAt(seat)!;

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

/** Sends and throws unless accepted. */
export function ok(rt: RoomRuntime, conn: RecordingConn, command: Command): number {
  const id = cmd(rt, conn, command);
  const a = ackFor(conn, id);
  if (!a?.ok) throw new Error(`${command.type} failed: ${JSON.stringify(a)}`);
  return a.seq;
}

/**
 * Connects every seat, applies rule overrides, readies everyone and starts. Returns the
 * player conns (index = seat).
 */
export function startGame(rt: RoomRuntime, tokens: string[], overrides?: RulesOverrides) {
  const conns = tokens.map((t) => player(rt, t));
  if (overrides) ok(rt, conns[0]!, { type: "HostSetRules", preset: "auto", overrides });
  for (let i = 1; i < conns.length; i++) ok(rt, conns[i]!, { type: "SetReady", ready: true });
  ok(rt, conns[0]!, { type: "HostStart" });
  return conns;
}

/** The conn of the player whose turn it is. */
export function turnConn(rt: RoomRuntime, conns: RecordingConn[]): RecordingConn {
  const s = stateOf(rt);
  const p = boardSel.findPlayer(s, s.turn.player!)!;
  return conns[p.seat]!;
}

/** Moves the fake clock past the pacing floor and rolls for the turn player. */
export function rollNow(w: World, rt: RoomRuntime, conns: RecordingConn[]): string {
  const s = stateOf(rt);
  if (s.phase.t === "awaitRoll" || s.phase.t === "cellDecision") {
    const wait = s.phase.opensAt - rt.roomNow();
    if (wait > 0) w.sched.advance(wait);
  }
  return cmd(rt, turnConn(rt, conns), { type: "Roll", stepId: stateOf(rt).stepId });
}

/** The legal commands of the player at a seat, at room time. */
export const legalAt = (rt: RoomRuntime, seat: number): Command[] => legalActions(stateOf(rt), pidAt(rt, seat), rt.roomNow());

/** Turn commands a scripted player prefers, best first. */
const PREFER = ["Buy", "ChooseShuttle", "PayCellFine", "Roll", "EndTurn"] as const;

/**
 * Plays the turn player only (buy whenever possible), advancing the fake clock to the next
 * deadline when they have nothing to do (auctions, debts), until pred holds.
 */
export function playUntil(w: World, rt: RoomRuntime, conns: RecordingConn[], pred: (s: GameState) => boolean, maxSteps = 400): GameState {
  for (let i = 0; i < maxSteps; i++) {
    const s = stateOf(rt);
    if (pred(s)) return s;
    if (s.phase.t === "gameOver") throw new Error("game over before the condition held");
    const p = s.turn.player ? boardSel.findPlayer(s, s.turn.player) : undefined;
    const legal = p ? legalAt(rt, p.seat) : [];
    const pick = PREFER.map((t) => legal.find((c) => c.type === t)).find((c) => c !== undefined);
    if (pick) {
      const id = cmd(rt, conns[p!.seat]!, pick);
      if (!ackFor(conns[p!.seat]!, id)?.ok) throw new Error(`${pick.type} refused: ${JSON.stringify(ackFor(conns[p!.seat]!, id))}`);
      continue;
    }
    // Pacing floor, an auction or a debt: let time pass to the next deadline.
    const opens = s.phase.t === "awaitRoll" || s.phase.t === "cellDecision" ? s.phase.opensAt : Infinity;
    const due = Math.min(opens, rt.debugState().state.turn.deadlineAt ?? Infinity, nextDue(rt));
    w.sched.advance(Math.max(1, due === Infinity ? 1000 : due - rt.roomNow()));
  }
  throw new Error("condition not reached");
}

function nextDue(rt: RoomRuntime): number {
  return nextTimer(stateOf(rt))?.dueAt ?? Infinity;
}
