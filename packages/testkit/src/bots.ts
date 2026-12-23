import { createTestRng, legalActions, type Command, type GameState, type Rng, type Viewer } from "@game/engine";
import type { AckMsg } from "@game/protocol";
import { ColyseusTransport, RestClient, memoryStorage, type Backend, type ConnectOptions } from "@game/sync-client";
import { waitFor, withTimeout } from "./wait";

/** Anything with a transport: a player bot or a spectator. */
export interface Watcher {
  name: string;
  t: ColyseusTransport;
  /** Errors from the transport (hash mismatches in strict mode, protocol bugs). */
  errors: Error[];
}

export class Bot implements Watcher {
  errors: Error[] = [];
  constructor(
    readonly name: string,
    readonly seat: number,
    readonly seatToken: string,
    readonly t: ColyseusTransport,
  ) {
    t.onError((e) => this.errors.push(e));
  }

  get state(): GameState | null {
    return this.t.state;
  }

  legal(): Command[] {
    return this.t.state ? legalActions(this.t.state, this.seat) : [];
  }

  send(cmd: Command): { cmdId: string; ack: Promise<AckMsg> } {
    return this.t.send(cmd);
  }
}

export interface TableOptions {
  api: string;
  rt: string;
  /** Number of player bots, 1..12. Seat 0 is the host. */
  players: number;
  spectators?: number;
  /** Default true: a hash mismatch lands in `errors`. */
  strictHash?: boolean;
  /** Extra transport options for every viewer (debug hooks, bc), or per viewer name ("p3", "s0"). */
  connect?: Partial<ConnectOptions> | ((name: string) => Partial<ConnectOptions>);
  /** Per-viewer backend override (tests with a fake server). */
  backend?: (name: string) => Backend;
  /** REST override (tests with a fake server). */
  rest?: TableRest;
  /** Use an existing room instead of creating one (the host seat is then not ours). */
  code?: string;
}

export type TableRest = Pick<RestClient, "createRoom" | "joinSeat" | "rejoin" | "spectate">;

export interface Table {
  code: string;
  gameId: string;
  rest: TableRest;
  players: Bot[];
  spectators: Watcher[];
  all: Watcher[];
  /** Every error any viewer reported. */
  errors(): Error[];
  close(): Promise<void>;
}

function transportOpts(o: TableOptions, name: string, extra: Partial<ConnectOptions>): ConnectOptions {
  return {
    api: o.api,
    rt: o.rt,
    code: "",
    storage: memoryStorage(),
    bc: null,
    visibility: false,
    strictHash: o.strictHash ?? true,
    clientId: `${name}-${globalThis.crypto.randomUUID().slice(0, 8)}`,
    ...(o.backend ? { backend: o.backend(name) } : {}),
    ...(typeof o.connect === "function" ? o.connect(name) : o.connect),
    ...extra,
  };
}

/**
 * Creates a room (or uses o.code), takes `players` seats over REST, then connects
 * every bot and spectator through ColyseusTransport. Resolves once all are welcomed.
 */
export async function spawnTable(o: TableOptions): Promise<Table> {
  const rest = o.rest ?? new RestClient(o.api);
  const seats: { seat: number; token: string }[] = [];
  let code = o.code;
  let gameId: string;
  if (code === undefined) {
    const r = await rest.createRoom({ nickname: "p0" });
    code = r.code;
    gameId = r.gameId;
    seats.push({ seat: r.seat, token: r.seatToken });
  } else {
    gameId = (await rest.rejoin(code, {})).gameId;
  }
  // One at a time, so seat numbers follow names.
  while (seats.length < o.players) {
    const r = await rest.joinSeat(code, { nickname: `p${seats.length}` });
    seats.push({ seat: r.seat, token: r.seatToken });
  }
  const players = await Promise.all(
    seats.map(async ({ seat, token }) => {
      const name = `p${seat}`;
      const t = await ColyseusTransport.connect(transportOpts(o, name, { code, seatToken: token, gameId }));
      return new Bot(name, seat, token, t);
    }),
  );
  const spectators = await Promise.all(
    Array.from({ length: o.spectators ?? 0 }, async (_, i) => {
      const name = `s${i}`;
      const t = await ColyseusTransport.connect(transportOpts(o, name, { code, gameId, spectate: true }));
      const w: Watcher = { name, t, errors: [] };
      t.onError((e) => w.errors.push(e));
      return w;
    }),
  );
  const all: Watcher[] = [...players, ...spectators];
  return {
    code,
    gameId,
    rest,
    players,
    spectators,
    all,
    errors: () => all.flatMap((w) => w.errors),
    close: async () => {
      await Promise.all(all.map((w) => w.t.close()));
    },
  };
}

export interface RandomActionsOptions {
  seed: number;
  steps: number;
  /** Pause can stall every bot until the host resumes. Off by default. */
  allowPause?: boolean;
  /** Wait for each ack before the next step (default true). */
  awaitAcks?: boolean;
  ackTimeoutMs?: number;
  /** Extra filter on candidate commands. */
  filter?: (bot: Bot, cmd: Command) => boolean;
}

export interface RandomActionsResult {
  sent: number;
  accepted: number;
  rejected: { bot: string; cmd: Command; code: string }[];
}

/**
 * Seeded random play: each step picks a live bot with legal actions and one of its
 * actions (engine legalActions). Same seed and same states give the same choices.
 */
export async function randomActions(bots: Bot[], o: RandomActionsOptions): Promise<RandomActionsResult> {
  const rng: Rng = createTestRng(o.seed);
  const res: RandomActionsResult = { sent: 0, accepted: 0, rejected: [] };
  const pending: Promise<void>[] = [];
  for (let step = 0; step < o.steps; step++) {
    const choices = bots
      .filter((b) => b.t.status === "live" || b.t.status === "syncing")
      .map((b) => ({ b, cmds: b.legal().filter((c) => (o.allowPause || (c.type !== "Pause" && c.type !== "Resume")) && (!o.filter || o.filter(b, c))) }))
      .filter((x) => x.cmds.length > 0);
    if (choices.length === 0) break;
    const pick = choices[rng.int(choices.length)]!;
    const cmd = pick.cmds[rng.int(pick.cmds.length)]!;
    const { ack } = pick.b.send(cmd);
    res.sent++;
    const done = withTimeout(ack, o.ackTimeoutMs ?? 5000, `${pick.b.name} ${cmd.type}`).then((a) => {
      if (a.ok) res.accepted++;
      else res.rejected.push({ bot: pick.b.name, cmd, code: a.error.code });
    });
    if (o.awaitAcks ?? true) await done;
    else pending.push(done);
  }
  await Promise.all(pending);
  return res;
}

export interface QuietOptions {
  /** Nothing may change for this long. Default 250 ms. */
  quietMs?: number;
  timeoutMs?: number;
  /** Server head; every viewer must reach it. */
  headSeq?: () => number;
}

/**
 * Waits until every viewer is live, has no sync in flight, no unacked commands, and
 * all are at the same seq, with nothing changing for quietMs.
 */
export async function waitQuiet(watchers: Watcher[], o: QuietOptions = {}): Promise<number> {
  const quietMs = o.quietMs ?? 250;
  let sig = "";
  let since = Date.now();
  let seq = 0;
  await waitFor(
    () => {
      const ok = watchers.every((w) => w.t.status === "live" && !w.t.syncing && w.t.unacked.length === 0);
      const seqs = new Set(watchers.map((w) => w.t.seq));
      seq = watchers[0]?.t.seq ?? 0;
      const atHead = o.headSeq ? seq === o.headSeq() : true;
      const now = `${ok}|${[...seqs].join(",")}|${atHead}`;
      if (now !== sig) {
        sig = now;
        since = Date.now();
      }
      return ok && seqs.size <= 1 && atHead && Date.now() - since >= quietMs;
    },
    o.timeoutMs ?? 10_000,
    "quiet",
  );
  return seq;
}

export interface ViewerHash {
  name: string;
  viewer: Viewer | null;
  seq: number;
  hash: string | null;
}

export function collectHashes(watchers: Watcher[]): ViewerHash[] {
  return watchers.map((w) => ({ name: w.name, viewer: w.t.viewer, seq: w.t.seq, hash: w.t.localHash() }));
}

/**
 * Compares every viewer's local hash with the server's stateHash(projectFor(state, viewer)),
 * e.g. `(v) => runtime.viewerHash(v)`. Throws with the list of mismatches; returns the hashes.
 */
export function expectHashesMatch(watchers: Watcher[], serverHash: (viewer: Viewer) => string): ViewerHash[] {
  const hashes = collectHashes(watchers);
  const bad = hashes
    .map((h) => ({ ...h, expected: h.viewer === null ? null : serverHash(h.viewer) }))
    .filter((h) => h.hash === null || h.hash !== h.expected);
  const mismatches = watchers.filter((w) => w.t.hashMismatches > 0).map((w) => `${w.name}: ${w.t.hashMismatches} mismatches seen`);
  if (bad.length || mismatches.length) {
    const lines = bad.map((h) => `${h.name} (${String(h.viewer)}) at seq ${h.seq}: local ${h.hash}, server ${h.expected}`);
    throw new Error(`viewer hashes differ from the server:\n${[...lines, ...mismatches].join("\n")}`);
  }
  return hashes;
}
