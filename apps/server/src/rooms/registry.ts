// gameId -> RoomRuntime, plus ensureRoom with a per-code mutex (docs/stage1-design.md §7).
import { randomBytes } from "node:crypto";
import { RoomRuntime, type CreateParams, type RuntimeDeps } from "../runtime/RoomRuntime";

/**
 * Only our REST routes create Colyseus rooms (matchMaker.createRoom runs in-process). The
 * public create/joinOrCreate routes are off, and this per-process token is a second lock.
 */
export const SERVER_CREATE_TOKEN = { key: "__serverCreate", value: randomBytes(16).toString("hex") } as const;

export interface ColyseusRooms {
  exists(code: string): Promise<boolean>;
  create(code: string, gameId: string): Promise<void>;
}

/** ensureRoom would load a room past the live-room cap. REST answers 503 FULL. */
export class RegistryFullError extends Error {
  constructor() {
    super("live room cap reached");
    this.name = "RegistryFullError";
  }
}

export class RoomRegistry {
  private byGameId = new Map<string, RoomRuntime>();
  private ensuring = new Map<string, Promise<RoomRuntime | null>>();
  /** Set on SIGTERM: REST answers 503 RETRY_LATER. */
  draining = false;

  constructor(
    readonly deps: RuntimeDeps,
    private readonly rooms: ColyseusRooms,
    /** Most runtimes in memory. create() callers check it; ensureRoom enforces it. */
    readonly maxLiveRooms = Infinity,
  ) {}

  get size(): number {
    return this.byGameId.size;
  }
  get(gameId: string): RoomRuntime | undefined {
    return this.byGameId.get(gameId);
  }
  all(): RoomRuntime[] {
    return [...this.byGameId.values()];
  }
  byCode(code: string): RoomRuntime | undefined {
    for (const rt of this.byGameId.values()) if (rt.code === code && !rt.isDisposed) return rt;
    return undefined;
  }

  /** Writes the room and registers its runtime. Throws CodeTakenError on a code clash. */
  create(p: CreateParams): { runtime: RoomRuntime; seatToken: string } {
    const out = RoomRuntime.create(this.deps, p);
    this.byGameId.set(p.gameId, out.runtime);
    return out;
  }

  /**
   * Loads the live room for this code (restoring it from the DB if needed) and makes sure
   * its Colyseus room exists. Null when no live room uses the code.
   */
  ensureRoom(code: string): Promise<RoomRuntime | null> {
    const pending = this.ensuring.get(code);
    if (pending) return pending;
    const p = (async () => {
      const row = this.deps.persistence.getLiveRoomByCode(code);
      if (!row) return null;
      let rt = this.byGameId.get(row.gameId);
      if (!rt || rt.isDisposed) {
        if (!rt && this.byGameId.size >= this.maxLiveRooms) throw new RegistryFullError();
        rt = RoomRuntime.restore(this.deps, row.gameId);
        this.byGameId.set(row.gameId, rt);
      }
      if (!(await this.rooms.exists(code))) await this.rooms.create(code, row.gameId);
      return rt;
    })().finally(() => this.ensuring.delete(code));
    this.ensuring.set(code, p);
    return p;
  }

  /** The Colyseus room went away: stop the runtime. The next ensureRoom restores it. */
  unload(rt: RoomRuntime) {
    rt.dispose();
    if (this.byGameId.get(rt.gameId) === rt) this.byGameId.delete(rt.gameId);
  }

  /** Archives lobby rooms with no write for maxIdleMs that are not loaded. Their codes become free. */
  archiveIdleLobbies(maxIdleMs: number): number {
    const loaded = this.all().map((rt) => rt.gameId);
    return this.deps.persistence.archiveIdleLobbies(Math.floor(this.deps.clock.wall()) - maxIdleMs, loaded);
  }

  async drainAll(etaSec: number) {
    this.draining = true;
    await Promise.all(this.all().map((rt) => rt.drain(etaSec).catch(() => {})));
  }

  disposeAll() {
    for (const rt of this.all()) this.unload(rt);
  }
}
