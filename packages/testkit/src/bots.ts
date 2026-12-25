import { createTestRng, legalActions, type Command, type GameEvent, type GameState, type Phase, type PlayerId, type Rng, type Viewer } from "@game/engine";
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

  /** From the welcome; null before it. */
  get playerId(): PlayerId | null {
    const you = this.t.you;
    return you?.kind === "player" ? you.playerId : null;
  }

  /** Legal commands now, on the server clock (so no Roll before opensAt). */
  legal(): Command[] {
    const id = this.playerId;
    return this.t.state && id ? legalActions(this.t.state, id, this.t.serverNow()) : [];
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

/** Commands random play skips unless asked: they stall, end or wreck the game. */
export const DISRUPTIVE: ReadonlySet<Command["type"]> = new Set([
  "HostPause",
  "HostResume",
  "HostKick",
  "HostLock",
  "HostReissueSeat",
  "HostTransfer",
  "HostSetRules",
  "DeclareBankruptcy",
  "VoteEndGame",
]);

export interface RandomActionsOptions {
  seed: number;
  steps: number;
  /** Allow the DISRUPTIVE commands. Off by default. */
  allowPause?: boolean;
  /** Wait for each ack before the next step (default true). */
  awaitAcks?: boolean;
  ackTimeoutMs?: number;
  /** Extra filter on candidate commands. */
  filter?: (bot: Bot, cmd: Command) => boolean;
  /** When no bot can act, wait up to this long for one (a roll not open yet, a timer). Default 0: stop. */
  idleMs?: number;
  /**
   * Weight of each (bot, command) pair; 0 drops it. Given: one weighted pick over all pairs.
   * Not given: a random bot, then a random command of that bot.
   */
  weight?: (bot: Bot, cmd: Command) => number;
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
  const options = () =>
    bots
      .filter((b) => b.t.status === "live" || b.t.status === "syncing")
      .map((b) => ({ b, cmds: b.legal().filter((c) => (o.allowPause || !DISRUPTIVE.has(c.type)) && (!o.filter || o.filter(b, c))) }))
      .filter((x) => x.cmds.length > 0);
  for (let step = 0; step < o.steps; step++) {
    let choices = options();
    for (let waited = 0; choices.length === 0 && waited < (o.idleMs ?? 0); waited += 20) {
      await new Promise((r) => setTimeout(r, 20));
      choices = options();
    }
    if (choices.length === 0) break;
    const chosen = o.weight ? weighted(rng, choices, o.weight) : pickUniform(rng, choices);
    if (!chosen) break;
    const { b, cmd } = chosen;
    const { ack } = b.send(cmd);
    res.sent++;
    const done = withTimeout(ack, o.ackTimeoutMs ?? 5000, `${b.name} ${cmd.type}`).then((a) => {
      if (a.ok) res.accepted++;
      else res.rejected.push({ bot: b.name, cmd, code: a.error.code });
    });
    if (o.awaitAcks ?? true) await done;
    else pending.push(done);
  }
  await Promise.all(pending);
  return res;
}

function pickUniform(rng: Rng, choices: { b: Bot; cmds: Command[] }[]): { b: Bot; cmd: Command } {
  const pick = choices[rng.int(choices.length)]!;
  return { b: pick.b, cmd: pick.cmds[rng.int(pick.cmds.length)]! };
}

/** Weighted pick over every (bot, command) pair, in bot then command order. Null if all weigh 0. */
function weighted(rng: Rng, choices: { b: Bot; cmds: Command[] }[], weight: (b: Bot, c: Command) => number): { b: Bot; cmd: Command } | null {
  const pairs = choices.flatMap(({ b, cmds }) => cmds.map((cmd) => ({ b, cmd, w: Math.max(0, weight(b, cmd)) })));
  const total = pairs.reduce((a, p) => a + p.w, 0);
  if (total <= 0) return null;
  let x = (rng.int(2 ** 30) / 2 ** 30) * total;
  for (const p of pairs) {
    if (x < p.w) return p;
    x -= p.w;
  }
  return pairs.findLast((p) => p.w > 0) ?? null;
}

/**
 * Optionally sets the rules (HostSetRules), then every non-host sets ready and the host
 * (seat 0) starts. Resolves when all see the game.
 */
export async function startGame(t: Table, o: { rules?: Extract<Command, { type: "HostSetRules" }>; timeoutMs?: number } = {}): Promise<void> {
  const timeoutMs = o.timeoutMs ?? 10_000;
  const [host, ...rest] = t.players;
  if (!host) throw new Error("no players");
  if (o.rules) {
    const a = await withTimeout(host.send(o.rules).ack, timeoutMs, "HostSetRules");
    if (!a.ok) throw new Error(`HostSetRules: ${a.error.code} ${a.error.msg}`);
  }
  for (const b of rest) {
    const a = await withTimeout(b.send({ type: "SetReady", ready: true }).ack, timeoutMs, `${b.name} SetReady`);
    if (!a.ok) throw new Error(`${b.name} SetReady: ${a.error.code}`);
  }
  const a = await withTimeout(host.send({ type: "HostStart" }).ack, timeoutMs, "HostStart");
  if (!a.ok) throw new Error(`HostStart: ${a.error.code} ${a.error.msg}`);
  await waitForPhase(t.all, (p) => p.t !== "lobby", timeoutMs);
}

/** Waits until every watcher's state is in a phase that matches (a phase name or a test). */
export async function waitForPhase(watchers: Watcher[], phase: Phase["t"] | ((p: Phase) => boolean), timeoutMs = 10_000): Promise<void> {
  const test = typeof phase === "string" ? (p: Phase) => p.t === phase : phase;
  await waitFor(() => watchers.every((w) => w.t.state !== null && test(w.t.state.phase)), timeoutMs, `phase ${String(phase)}`);
}

/**
 * Resolves with the first event of kind `e` (and matching `pred`) this watcher applies
 * after the call.
 */
export function waitForEvent<K extends GameEvent["e"]>(
  w: Watcher,
  e: K,
  pred: (ev: Extract<GameEvent, { e: K }>) => boolean = () => true,
  timeoutMs = 10_000,
): Promise<Extract<GameEvent, { e: K }>> {
  let unsub = () => {};
  const found = new Promise<Extract<GameEvent, { e: K }>>((resolve) => {
    unsub = w.t.onState((_s, info) => {
      const hit = info.events?.find((x): x is Extract<GameEvent, { e: K }> => x.e === e && pred(x as Extract<GameEvent, { e: K }>));
      if (hit) resolve(hit);
    });
  });
  return withTimeout(found, timeoutMs, `${w.name} event ${e}`).finally(() => unsub());
}

/**
 * Sends each [bot, cmd] back to back in one tick (no await in between), so the server
 * gets them before any of the senders sees a result. Resolves with the acks in order.
 */
export function sendTogether(sends: Array<[Bot, Command]>, timeoutMs = 10_000): Promise<AckMsg[]> {
  const pending = sends.map(([b, cmd]) => ({ b, cmd, ack: b.send(cmd).ack }));
  return Promise.all(pending.map((p) => withTimeout(p.ack, timeoutMs, `${p.b.name} ${p.cmd.type}`)));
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
