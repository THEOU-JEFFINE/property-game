import { DEFAULT_COLORS, DEFAULT_TOKENS, fold, initialState, projectFor, stateHash, type GameEvent, type GameState, type HouseRules, type Viewer } from "@game/engine";
import { Limits, type EvBatch, type RejoinReq, type RejoinRes, type SpectateRes, type Welcome } from "@game/protocol";
import { vi } from "vitest";
import { ColyseusTransport, memoryStorage, type Backend, type ChannelFactory, type ChannelLike, type ConnectOptions, type RoomLink } from "../src";

export const GAME_ID = "game-1";
export const CODE = "ABCDEF";
export const TOKEN = "AAAAAAAAAAAAAAAAAAAAAA";

/** A RoomLink the test drives by hand. */
export class FakeLink implements RoomLink {
  sent: { type: string; payload: unknown }[] = [];
  left = false;
  reconnectDisabled = false;
  private handlers = new Map<string, ((p: unknown) => void)[]>();
  private drops: ((c: number) => void)[] = [];
  private reconnects: (() => void)[] = [];
  private leaves: ((c: number) => void)[] = [];

  send(type: string, payload: unknown) {
    this.sent.push({ type, payload });
  }
  onMessage(type: string, cb: (p: unknown) => void) {
    this.handlers.set(type, [...(this.handlers.get(type) ?? []), cb]);
  }
  onDrop(cb: (c: number) => void) {
    this.drops.push(cb);
  }
  onReconnect(cb: () => void) {
    this.reconnects.push(cb);
  }
  onLeave(cb: (c: number) => void) {
    this.leaves.push(cb);
  }
  async leave() {
    if (this.left) return;
    this.left = true;
    this.reconnectDisabled = true;
    for (const cb of this.leaves) cb(4000);
  }
  disableReconnect() {
    this.reconnectDisabled = true;
  }

  // ---- server side ----
  deliver(type: string, payload: unknown) {
    for (const cb of this.handlers.get(type) ?? []) cb(payload);
  }
  drop(code = 1006) {
    for (const cb of this.drops) cb(code);
  }
  reconnect() {
    for (const cb of this.reconnects) cb();
  }
  close(code: number) {
    this.left = true;
    for (const cb of this.leaves) cb(code);
  }
  of(type: string): unknown[] {
    return this.sent.filter((m) => m.type === type).map((m) => m.payload);
  }
  clear() {
    this.sent = [];
  }
}

export class FakeBackend implements Backend {
  links: FakeLink[] = [];
  rejoins: RejoinReq[] = [];
  spectates = 0;
  joinCalls = 0;
  failRejoin: Error | null = null;
  constructor(public seat: number | undefined = 0) {}

  async rejoin(_code: string, req: RejoinReq): Promise<RejoinRes> {
    this.rejoins.push(req);
    if (this.failRejoin) throw this.failRejoin;
    return { code: CODE, gameId: GAME_ID, status: "active", ...(req.seatToken && this.seat !== undefined ? { seat: this.seat } : {}) };
  }
  async spectate(): Promise<SpectateRes> {
    this.spectates++;
    return { gameId: GAME_ID, ticket: `ticket-${this.spectates}-xxxxxxxxxxxx` };
  }
  async join(): Promise<RoomLink> {
    this.joinCalls++;
    const l = new FakeLink();
    this.links.push(l);
    return l;
  }
  get last(): FakeLink {
    const l = this.links.at(-1);
    if (!l) throw new Error("no link yet");
    return l;
  }
}

/** Plain rules for fixtures (sync-client may not import @game/content). */
export const TEST_RULES: HouseRules = {
  board: "test",
  startingCash: 1500,
  salary: 200,
  stock: { small: 32, large: 12 },
  doubleSalaryOnExactLanding: false,
  auctionOnDecline: true,
  auctionMinIncrement: 10,
  evenBuilding: true,
  unimprovedSetMultiplier: 2,
  mortgageInterestPct: 10,
  rentWhileDetained: true,
  cellFine: 50,
  maxCellTurns: 3,
  jackpot: "off",
  boostDie: false,
  tripleDoublesToCell: true,
  multiCreditorSplit: "seatOrder",
  bankBankruptcy: "auctionAll",
  privateTrades: false,
  end: { mode: "lastStanding" },
  endVote: { threshold: "majorityConnectedHumans" },
  timers: { rollMs: 30_000, decideMs: 30_000, auctionMs: 15_000, auctionExtendMs: 3_000, auctionMaxMs: 45_000, raiseFundsMs: 120_000, tradeTtlMs: 180_000, turnBudgetMs: 90_000 },
  afk: { maxStrikes: 3, reconnectMs: 180_000, noHumansSuspendMs: 600_000 },
};

/** Player ids in fixtures are "p<seat>". */
export const pid = (seat: number) => `p${seat}`;
/** Tests name viewers by seat; the wire uses playerIds. */
const asViewer = (v: Viewer | number): Viewer => (typeof v === "number" ? pid(v) : v);
/** A lobby command that is valid as a payload (the fake server never runs it). */
export const CMD = { type: "SetReady", ready: true } as const;

/** A tiny authoritative history to build welcomes and evs with real hashes. */
export class History {
  states: GameState[] = [];
  batches: GameEvent[][] = [];
  constructor(players = 2) {
    this.states.push(initialState({ gameId: GAME_ID, seedCommitment: "c0ffee", rulesChoice: { preset: "auto" }, rules: TEST_RULES }));
    for (let i = 0; i < players; i++)
      this.push([
        { e: "PlayerJoined", player: { id: pid(i), seat: i, name: `p${i}`, color: DEFAULT_COLORS[i]!, tokenStyle: DEFAULT_TOKENS[i]!, initials: `P${i}` }, at: 0 },
      ]);
  }
  get head(): GameState {
    return this.states.at(-1)!;
  }
  get seq(): number {
    return this.states.length - 1;
  }
  push(events: GameEvent[]): EvBatch {
    this.batches.push(events);
    this.states.push(fold(this.head, events));
    return { seq: this.seq, events };
  }
  /** A filler batch (ConnectionChanged toggles). */
  next(): EvBatch {
    return this.push([{ e: "ConnectionChanged", player: pid(0), connected: this.seq % 2 === 0, at: this.seq, removeAt: null }]);
  }
  hash(seq: number, viewer: Viewer | number): string {
    return stateHash(projectFor(this.states[seq]!, asViewer(viewer)));
  }
  batch(seq: number): EvBatch {
    return { seq, events: this.batches[seq - 1]! };
  }
  snapshotWelcome(viewer: Viewer | number, seq = this.seq): Welcome {
    const v = asViewer(viewer);
    const seat = typeof viewer === "number" ? viewer : Number(String(viewer).slice(1));
    return {
      you: v === "spectator" ? { kind: "spectator" } : { kind: "player", seat, playerId: v, isHost: seat === 0 },
      gameId: GAME_ID,
      code: CODE,
      serverNow: Date.now(),
      seq,
      hash: this.hash(seq, v),
      snapshot: projectFor(this.states[seq]!, v),
    };
  }
  eventsWelcome(viewer: Viewer | number, fromSeq: number, toSeq = this.seq): Welcome {
    const events: EvBatch[] = [];
    for (let s = fromSeq; s <= toSeq; s++) events.push(this.batch(s));
    return { ...this.snapshotWelcome(viewer, toSeq), snapshot: undefined, events } as unknown as Welcome;
  }
}

export const flush = () => vi.advanceTimersByTimeAsync(0);

/** Connect a player (seat 0 by default) and answer its hello with a snapshot at the history head. */
export async function connected(h: History, extra: Partial<ConnectOptions> = {}, backend = new FakeBackend()) {
  const opts: ConnectOptions = { api: "http://x", rt: "ws://x", code: CODE, seatToken: TOKEN, storage: memoryStorage(), bc: null, visibility: false, backend, ...extra };
  const p = ColyseusTransport.connect(opts);
  await vi.advanceTimersByTimeAsync(opts.bc ? Limits.HANDOVER_WAIT_MS : 0);
  const viewer: Viewer | number = backend.rejoins.at(-1)?.seatToken ? (backend.seat ?? 0) : "spectator";
  backend.last.deliver("welcome", h.snapshotWelcome(viewer));
  const t = await p;
  return { t, backend, link: backend.last };
}

/** In-memory BroadcastChannel: async delivery to every other channel of the same name. */
export function channelHub(): ChannelFactory {
  const chans = new Map<string, Set<ChannelLike>>();
  return (name) => {
    const set = chans.get(name) ?? new Set<ChannelLike>();
    chans.set(name, set);
    const ch: ChannelLike = {
      onmessage: null,
      postMessage(msg) {
        const data = structuredClone(msg);
        for (const other of set) if (other !== ch) queueMicrotask(() => other.onmessage?.({ data }));
      },
      close() {
        set.delete(ch);
      },
    };
    set.add(ch);
    return ch;
  };
}
