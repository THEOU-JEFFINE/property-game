// Test harness: boot the server in-process (random port) or as a child process
// (tsx src/main.ts) for kill -9 tests, with a fixed data dir and secret key.
import { matchMaker } from "@colyseus/core";
import { Client, type Room } from "@colyseus/sdk";
import { ENGINE_VERSION, fold, initialState, type Command, type GameEvent, type GameState, type InitConfig } from "@game/engine";
import Database from "better-sqlite3";
import { PROTOCOL_VERSION, type CreateRoomRes, type JoinSeatRes, type ServerPayloads, type SpectateRes } from "@game/protocol";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startServer } from "../src/app";
import { loadConfig, parseSecretKey, type Config } from "../src/config";
import type { MonotonicClock, RuntimeHooks, Scheduler, TimerHandle } from "../src/runtime/ports";
import type { RuntimeLimits } from "../src/runtime/RoomRuntime";

const here = path.dirname(fileURLToPath(import.meta.url));
const serverDir = path.resolve(here, "..");
export const migrationsFolder = path.resolve(here, "../../../packages/db/drizzle");

/** Fixed, non-secret test key (base64, 32 bytes). Never used outside tests. */
export const TEST_SECRET_KEY = Buffer.alloc(32, 0x5a).toString("base64");

export function tempDataDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pg-test-"));
}

/** A data dir with a stable name, emptied first. Share it between an in-process and a child server. */
export function fixedDataDir(name: string): string {
  const dir = path.join(os.tmpdir(), `pg-test-${name}`);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address() as net.AddressInfo;
      s.close(() => resolve(port));
    });
  });
}

export interface BootExtra {
  hooks?: RuntimeHooks;
  limits?: Partial<RuntimeLimits>;
  clock?: MonotonicClock;
  scheduler?: Scheduler;
}

/**
 * Real time plus a jump the test controls, for the in-process server. Timers are polled
 * every few ms, so advance() fires what fell due; hold() keeps due timers from firing
 * (a message can then arrive after a deadline but before its Timeout runs).
 */
export function warpClock() {
  let offset = 0;
  let held = false;
  let next = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const clock: MonotonicClock = { mono: () => performance.now() + offset, wall: () => Date.now() + offset };
  const poll = setInterval(() => {
    if (held) return;
    const now = clock.mono();
    const due = [...timers.entries()].filter(([, t]) => t.at <= now).sort((a, b) => a[1].at - b[1].at || a[0] - b[0]);
    for (const [id, t] of due) {
      if (!timers.delete(id)) continue;
      t.fn();
    }
  }, 5);
  poll.unref();
  const scheduler: Scheduler = {
    at(monoMs, fn): TimerHandle {
      const id = next++;
      timers.set(id, { at: monoMs, fn });
      return { id };
    },
    cancel: (h) => void timers.delete(h.id),
  };
  return {
    clock,
    scheduler,
    advance: (ms: number) => void (offset += ms),
    hold: (on: boolean) => void (held = on),
    stop: () => clearInterval(poll),
  };
}
export type Warp = ReturnType<typeof warpClock>;

/** Real server in this process. */
export async function boot(dataDir: string, port?: number, reconnectSeconds = 10, overrides: Partial<Config> = {}, extra: BootExtra = {}) {
  const p = port ?? (await freePort());
  const app = await startServer({
    cfg: loadConfig({
      port: p,
      dataDir,
      logLevel: "silent",
      allowedOrigins: [],
      allowedOriginPattern: null,
      gameSecretKey: parseSecretKey(TEST_SECRET_KEY),
      ...overrides,
    }),
    migrationsFolder,
    reconnectSeconds,
    ...extra,
  });
  return { ...app, dataDir, port: p, http: `http://127.0.0.1:${p}`, ws: `ws://127.0.0.1:${p}` };
}
export type Booted = Awaited<ReturnType<typeof boot>>;

export interface ChildServer {
  proc: ChildProcess;
  port: number;
  http: string;
  ws: string;
  /** stdout + stderr so far. */
  output(): string;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  /** SIGKILL and wait for exit. */
  kill9(): Promise<void>;
  /** SIGTERM (graceful drain) and wait for exit. */
  stop(): Promise<void>;
}

/** Server as a child process (node --import tsx src/main.ts). NODE_ENV=test, fixed key, given data dir. */
export async function spawnServer(opts: { dataDir: string; port?: number; env?: Record<string, string> }): Promise<ChildServer> {
  const port = opts.port ?? (await freePort());
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NODE_ENV: "test",
    PORT: String(port),
    DATA_DIR: opts.dataDir,
    GAME_SECRET_KEY: TEST_SECRET_KEY,
    LOG_LEVEL: "warn",
    ...opts.env,
  };
  delete env.ALLOWED_ORIGINS;
  delete env.ALLOWED_ORIGIN_PATTERN;
  // One process (node with the tsx loader), so SIGKILL hits the server itself.
  const proc = spawn(process.execPath, ["--import", "tsx", "src/main.ts"], { cwd: serverDir, env, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  proc.stdout!.on("data", (d) => (out += String(d)));
  proc.stderr!.on("data", (d) => (out += String(d)));
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
    proc.once("exit", (code, signal) => resolve({ code, signal })),
  );
  let gone = false;
  void exited.then(() => (gone = true));

  const http = `http://127.0.0.1:${port}`;
  const start = Date.now();
  for (;;) {
    if (gone) throw new Error(`server exited during boot:\n${out}`);
    try {
      if ((await fetch(`${http}/healthz`)).ok) break;
    } catch {
      /* not up yet */
    }
    if (Date.now() - start > 30_000) {
      proc.kill("SIGKILL");
      throw new Error(`server did not boot:\n${out}`);
    }
    await sleep(100);
  }
  return {
    proc,
    port,
    http,
    ws: `ws://127.0.0.1:${port}`,
    output: () => out,
    exited,
    async kill9() {
      if (!gone) proc.kill("SIGKILL");
      await exited;
    },
    async stop() {
      if (!gone) proc.kill("SIGTERM");
      await exited;
    },
  };
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function until(cond: () => boolean, timeoutMs = 5000, label = "condition") {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timeout waiting for ${label}`);
    await sleep(10);
  }
}

/** Kills a client's socket from the server side without a close frame (the client sees 1006). */
export function cutSocket(code: string, sessionId: string) {
  const room = matchMaker.getLocalRoomById(code) as unknown as {
    clients: Array<{ sessionId: string; ref: { terminate(): void } }>;
  };
  room.clients.find((c) => c.sessionId === sessionId)!.ref.terminate();
}

// ---------- REST ----------

async function post<T>(base: string, p: string, body?: unknown): Promise<{ status: number; body: T }> {
  const res = await fetch(`${base}${p}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: (await res.json()) as T };
}

export const rest = {
  create: (base: string, nickname = "host") => post<CreateRoomRes>(base, "/rooms", { nickname }),
  seat: (base: string, code: string, nickname = "player") => post<JoinSeatRes>(base, `/rooms/${code}/seats`, { nickname }),
  rejoin: (base: string, code: string, body: { seatToken?: string; gameId?: string } = {}) =>
    post<{ code: string; gameId: string; status: string; seat?: number }>(base, `/rooms/${code}/rejoin`, body),
  spectate: (base: string, code: string) => post<SpectateRes>(base, `/rooms/${code}/spectate`),
  result: async (base: string, code: string) => {
    const res = await fetch(`${base}/rooms/${code}/result`);
    return { status: res.status, body: (await res.json()) as unknown };
  },
};

// ---------- raw socket player ----------

type Received = { [K in keyof ServerPayloads]: { type: K; msg: ServerPayloads[K] } }[keyof ServerPayloads];

/** A bare SDK connection that records every server message. No outbox, no reconnect logic. */
export interface RawPlayer {
  room: Room;
  got: Received[];
  left: Promise<number>;
  of<T extends keyof ServerPayloads>(type: T): ServerPayloads[T][];
  /** First message of this type that arrives after the call. */
  next<T extends keyof ServerPayloads>(type: T, pred?: (m: ServerPayloads[T]) => boolean, timeoutMs?: number): Promise<ServerPayloads[T]>;
  /** First message of this type, already received or not. */
  find<T extends keyof ServerPayloads>(type: T, pred?: (m: ServerPayloads[T]) => boolean, timeoutMs?: number): Promise<ServerPayloads[T]>;
  hello(auth: { seatToken: string } | { spectatorTicket: string }, extra?: { clientId?: string; lastSeq?: number; takeover?: boolean }): Promise<ServerPayloads["welcome"]>;
  cmd(command: Command, cmdId?: string): Promise<ServerPayloads["ack"]>;
}

let rawN = 0;
export async function rawJoin(wsBase: string, code: string): Promise<RawPlayer> {
  const room = await new Client(wsBase).joinById(code, {});
  const got: Received[] = [];
  for (const type of ["welcome", "ev", "ack", "pong", "notice"] as const) {
    room.onMessage(type, (msg: unknown) => got.push({ type, msg } as Received));
  }
  const left = new Promise<number>((resolve) => room.onLeave((c: number) => resolve(c)));
  const of = <T extends keyof ServerPayloads>(type: T) => got.filter((g) => g.type === type).map((g) => g.msg as ServerPayloads[T]);
  const waitMsg = async <T extends keyof ServerPayloads>(seen: number, type: T, pred: (m: ServerPayloads[T]) => boolean, timeoutMs: number) => {
    let found: ServerPayloads[T] | undefined;
    await until(
      () => {
        found = of(type).slice(seen).find(pred);
        return found !== undefined;
      },
      timeoutMs,
      `message ${type}`,
    );
    return found!;
  };
  const next = <T extends keyof ServerPayloads>(type: T, pred: (m: ServerPayloads[T]) => boolean = () => true, timeoutMs = 5000) =>
    waitMsg(of(type).length, type, pred, timeoutMs);
  const find = <T extends keyof ServerPayloads>(type: T, pred: (m: ServerPayloads[T]) => boolean = () => true, timeoutMs = 5000) =>
    waitMsg(0, type, pred, timeoutMs);
  const clientId = `raw-${process.pid}-${++rawN}`;
  return {
    room,
    got,
    left,
    of,
    next,
    find,
    async hello(auth, extra = {}) {
      const w = next("welcome");
      room.send("hello", { protocolVersion: PROTOCOL_VERSION, engineVersion: ENGINE_VERSION, clientId, ...auth, ...extra });
      return w;
    },
    async cmd(command, cmdId = `cmd-${process.pid}-${++rawN}-xx`) {
      const a = next("ack", (m) => m.cmdId === cmdId);
      room.send("cmd", { cmdId, cmd: command });
      return a;
    },
  };
}

// ---------- reading the data dir (works while a child server runs) ----------

export interface JournalLine {
  seq: number;
  cmdId: string | null;
  actor: string;
  cmd: { type: string } & Record<string, unknown>;
  events: GameEvent[];
}

function readOnly<T>(dataDir: string, fn: (db: Database.Database) => T): T {
  const db = new Database(path.join(dataDir, "game.db"), { readonly: true, fileMustExist: true });
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

export function readJournal(dataDir: string, gameId: string): JournalLine[] {
  const rows = readOnly(dataDir, (db) =>
    db
      .prepare("select seq, cmd_id as cmdId, actor, cmd_json as cmdJson, events_json as eventsJson from journal where game_id = ? order by seq")
      .all(gameId),
  ) as Array<{ seq: number; cmdId: string | null; actor: string; cmdJson: string; eventsJson: string }>;
  return rows.map((r) => ({ seq: r.seq, cmdId: r.cmdId, actor: r.actor, cmd: JSON.parse(r.cmdJson), events: JSON.parse(r.eventsJson) as GameEvent[] }));
}

export function readRejected(dataDir: string, gameId: string): Array<{ cmdId: string; actor: string; error: { code: string; msg: string } }> {
  const rows = readOnly(dataDir, (db) => db.prepare("select cmd_id as cmdId, actor, error_json as errorJson from rejected_cmds where game_id = ?").all(gameId)) as Array<{
    cmdId: string;
    actor: string;
    errorJson: string;
  }>;
  return rows.map((r) => ({ cmdId: r.cmdId, actor: r.actor, error: JSON.parse(r.errorJson) }));
}

/** The server state rebuilt from the journal on disk: an oracle that does not trust the server's memory. */
export function journalState(dataDir: string, gameId: string): { state: GameState; seq: number } {
  const configJson = readOnly(dataDir, (db) => (db.prepare("select config_json as c from rooms where game_id = ?").get(gameId) as { c: string }).c);
  let state = initialState(JSON.parse(configJson) as InitConfig);
  let seq = 0;
  for (const row of readJournal(dataDir, gameId)) {
    if (row.seq !== seq + 1) throw new Error(`journal gap at ${row.seq}`);
    state = fold(state, row.events);
    seq = row.seq;
  }
  return { state, seq };
}
