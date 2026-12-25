// Test doubles for RoomRuntime unit tests (fake clock, scheduler, persistence, conn).
import type { GameResultRow, JournalRow, NewJournalRow, NewRoomRow, NewSeatRow, RoomRow, SeatRow, SnapshotRow } from "@game/db";
import type { RoomStatus, ServerPayloads } from "@game/protocol";
import { CodeTakenError, type CommitExtra, type Conn, type Log, type MonotonicClock, type Persistence, type Scheduler, type TimerHandle } from "./ports";

export class FakeClock implements MonotonicClock {
  constructor(
    public monoNow = 1_000,
    public wallNow = 1_800_000_000_000,
  ) {}
  mono() {
    return this.monoNow;
  }
  wall() {
    return this.wallNow;
  }
  /** Moves only the wall clock (NTP step). */
  jumpWall(ms: number) {
    this.wallNow += ms;
  }
}

interface FakeTimer {
  id: number;
  at: number;
  fn: () => void;
}

/** Timers fire only from advance(), in due order, with the clock moved to each due time. */
export class FakeScheduler implements Scheduler {
  private timers: FakeTimer[] = [];
  private nextId = 1;
  constructor(readonly clock: FakeClock) {}

  at(monoMs: number, fn: () => void): TimerHandle {
    const t = { id: this.nextId++, at: monoMs, fn };
    this.timers.push(t);
    return { id: t.id };
  }
  cancel(h: TimerHandle) {
    this.timers = this.timers.filter((t) => t.id !== h.id);
  }
  get pending(): number {
    return this.timers.length;
  }
  /** Advances both clocks by ms, firing due timers on the way. */
  advance(ms: number) {
    const end = this.clock.monoNow + ms;
    for (;;) {
      const due = this.timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (!due) break;
      this.timers = this.timers.filter((t) => t !== due);
      const step = Math.max(0, due.at - this.clock.monoNow);
      this.clock.monoNow += step;
      this.clock.wallNow += step;
      due.fn();
    }
    const rest = end - this.clock.monoNow;
    this.clock.monoNow = end;
    this.clock.wallNow += rest;
  }
}

const copyBuf = (b: Buffer | null | undefined) => (b ? Buffer.from(b) : null);

/** In-memory Persistence with the same constraints as the SQLite schema. */
export class MemoryPersistence implements Persistence {
  rooms = new Map<string, RoomRow>();
  seatRows = new Map<string, SeatRow[]>();
  journal = new Map<string, JournalRow[]>();
  rejected = new Map<string, Map<string, { actor: string; errorJson: string; createdAt: number }>>();
  snapshots = new Map<string, SnapshotRow[]>();
  results = new Map<string, GameResultRow>();
  /** Makes the next commit throw (before writing anything). */
  failNextCommit = false;
  /** Makes every commit throw while set (disk full, lock held). */
  failCommits = false;
  /** Commit calls that threw. */
  failedCommits = 0;
  commits = 0;

  getRoom(gameId: string) {
    const r = this.rooms.get(gameId);
    return r ? { ...r } : null;
  }
  getLiveRoomByCode(code: string) {
    for (const r of this.rooms.values()) if (r.code === code && ["lobby", "active", "suspended"].includes(r.status)) return { ...r };
    return null;
  }
  getFinishedRoomByCode(code: string) {
    for (const r of this.rooms.values()) if (r.code === code && r.status === "finished") return { ...r };
    return null;
  }
  gameResult(gameId: string) {
    const r = this.results.get(gameId);
    return r ? { ...r } : null;
  }
  createRoom(room: NewRoomRow, seat: NewSeatRow, first: NewJournalRow) {
    for (const r of this.rooms.values()) if (r.code === room.code && r.status !== "archived") throw new CodeTakenError(room.code);
    if (this.rooms.has(room.gameId)) throw new Error("duplicate gameId");
    this.rooms.set(room.gameId, {
      hostSeat: 0,
      seedCommitment: null,
      seedReveal: null,
      startedAt: null,
      endedAt: null,
      ...room,
    } as RoomRow);
    this.seatRows.set(room.gameId, []);
    this.journal.set(room.gameId, []);
    this.insertSeat(seat);
    this.insertJournal(first);
  }
  seats(gameId: string) {
    return (this.seatRows.get(gameId) ?? []).map((s) => ({ ...s, tokenHash: Buffer.from(s.tokenHash) }));
  }
  commit(row: NewJournalRow, extra?: CommitExtra) {
    if (this.failNextCommit || this.failCommits) {
      this.failNextCommit = false;
      this.failedCommits++;
      throw new Error("injected commit failure");
    }
    this.checkJournal(row);
    const list = this.seatRows.get(row.gameId) ?? [];
    const afterDelete = extra?.deleteSeat !== undefined ? list.filter((s) => s.seat !== extra.deleteSeat) : list;
    if (extra?.seat && afterDelete.some((s) => s.seat === extra.seat!.seat)) throw new Error("UNIQUE constraint failed: seats");
    if (extra?.seat?.claimHash && this.seatByClaim(extra.seat.claimHash)) throw new Error("UNIQUE constraint failed: seats.claim_hash");
    this.insertJournal(row);
    if (extra?.deleteSeat !== undefined) this.seatRows.set(row.gameId, afterDelete);
    if (extra?.seat) this.insertSeat(extra.seat);
    if (extra?.rotateSeat) this.rotateSeatToken(row.gameId, extra.rotateSeat.seat, extra.rotateSeat.tokenHash, row.createdAt);
    if (extra?.status) this.setStatus(row.gameId, extra.status, row.createdAt);
    if (extra?.seedReveal !== undefined) {
      const r = this.rooms.get(row.gameId);
      if (r) {
        r.seedReveal = extra.seedReveal;
        r.endedAt = row.createdAt;
      }
    }
    if (extra?.result) {
      if (this.results.has(extra.result.gameId)) throw new Error("UNIQUE constraint failed: game_results");
      this.results.set(extra.result.gameId, { ...extra.result });
    }
    this.commits++;
  }
  reject(row: { gameId: string; cmdId: string; actor: string; errorJson: string; createdAt: number }, keepPerActor: number) {
    const m = this.rejected.get(row.gameId) ?? new Map();
    if (!m.has(row.cmdId)) m.set(row.cmdId, { actor: row.actor, errorJson: row.errorJson, createdAt: row.createdAt });
    this.rejected.set(row.gameId, m);
    const mine = [...m.entries()].filter(([, v]) => v.actor === row.actor);
    for (const [id] of mine.slice(0, Math.max(0, mine.length - keepPerActor))) m.delete(id);
  }
  findAccepted(gameId: string, cmdId: string) {
    const r = (this.journal.get(gameId) ?? []).find((j) => j.cmdId === cmdId);
    return r ? { seq: r.seq, actor: r.actor } : null;
  }
  findRejected(gameId: string, cmdId: string) {
    const r = this.rejected.get(gameId)?.get(cmdId);
    return r ? { actor: r.actor, errorJson: r.errorJson } : null;
  }
  journalFrom(gameId: string, fromSeq: number, limit: number) {
    return (this.journal.get(gameId) ?? [])
      .filter((j) => j.seq >= fromSeq)
      .slice(0, limit)
      .map((j) => ({ ...j, secretDeltaEnc: copyBuf(j.secretDeltaEnc) }));
  }
  latestSnapshot(gameId: string) {
    const s = (this.snapshots.get(gameId) ?? []).at(-1);
    return s ? { ...s, secretEnc: Buffer.from(s.secretEnc) } : null;
  }
  writeSnapshot(row: SnapshotRow, keep: number) {
    const list = (this.snapshots.get(row.gameId) ?? []).filter((s) => s.seq !== row.seq);
    list.push({ ...row, secretEnc: Buffer.from(row.secretEnc) });
    list.sort((a, b) => a.seq - b.seq);
    this.snapshots.set(row.gameId, list.slice(-keep));
  }
  setStatus(gameId: string, status: RoomStatus, now: number) {
    const r = this.rooms.get(gameId);
    if (!r) return;
    r.status = status;
    r.updatedAt = now;
    if (status === "active" && r.startedAt === null) r.startedAt = now;
  }

  heartbeat(gameId: string, now: number) {
    const r = this.rooms.get(gameId);
    if (r) r.updatedAt = Math.max(r.updatedAt, now);
  }
  seatByClaim(claimHash: Buffer) {
    for (const [gameId, list] of this.seatRows) {
      const s = list.find((x) => x.claimHash && Buffer.compare(x.claimHash, claimHash) === 0);
      if (s) return { gameId, seat: s.seat };
    }
    return null;
  }
  rotateSeatToken(gameId: string, seat: number, tokenHash: Buffer, now: number) {
    const s = this.seatRows.get(gameId)?.find((x) => x.seat === seat);
    if (s) {
      s.tokenHash = Buffer.from(tokenHash);
      s.rotatedAt = now;
    }
  }
  archiveIdleLobbies(before: number, except: readonly string[]) {
    let n = 0;
    for (const r of this.rooms.values()) {
      if (r.status !== "lobby" || except.includes(r.gameId)) continue;
      const last = Math.max(r.updatedAt, ...(this.journal.get(r.gameId) ?? []).map((j) => j.createdAt));
      if (last < before) {
        r.status = "archived";
        n++;
      }
    }
    return n;
  }

  private checkJournal(row: NewJournalRow) {
    const list = this.journal.get(row.gameId);
    if (!list) throw new Error("FOREIGN KEY constraint failed");
    if (list.some((j) => j.seq === row.seq)) throw new Error("UNIQUE constraint failed: journal.game_id, journal.seq");
    if (row.cmdId && list.some((j) => j.cmdId === row.cmdId)) throw new Error("UNIQUE constraint failed: journal.cmd_id");
    if ((row.actor === "system") !== (row.cmdId == null)) throw new Error("CHECK constraint failed: journal_actor_cmd");
  }
  private checkSeat(seat: NewSeatRow) {
    if ((this.seatRows.get(seat.gameId) ?? []).some((s) => s.seat === seat.seat)) throw new Error("UNIQUE constraint failed: seats");
    if (seat.claimHash && this.seatByClaim(seat.claimHash)) throw new Error("UNIQUE constraint failed: seats.claim_hash");
  }
  private insertJournal(row: NewJournalRow) {
    this.checkJournal(row);
    this.journal.get(row.gameId)!.push({ cmdId: null, ...row, secretDeltaEnc: copyBuf(row.secretDeltaEnc) } as JournalRow);
  }
  private insertSeat(seat: NewSeatRow) {
    this.checkSeat(seat);
    this.seatRows.get(seat.gameId)!.push({
      kind: "human",
      rotatedAt: null,
      ...seat,
      tokenHash: Buffer.from(seat.tokenHash),
      claimHash: seat.claimHash ? Buffer.from(seat.claimHash) : null,
    } as SeatRow);
  }
}

type Sent = { [K in keyof ServerPayloads]: { type: K; msg: ServerPayloads[K] } }[keyof ServerPayloads];

/** Records everything sent to it. */
export class RecordingConn implements Conn {
  sent: Sent[] = [];
  closedWith: number | null = null;
  constructor(readonly id: string) {}
  send<T extends keyof ServerPayloads>(type: T, msg: ServerPayloads[T]) {
    if (this.closedWith !== null) return;
    this.sent.push({ type, msg } as Sent);
  }
  close(code: number) {
    if (this.closedWith === null) this.closedWith = code;
  }
  of<T extends keyof ServerPayloads>(type: T): ServerPayloads[T][] {
    return this.sent.filter((s) => s.type === type).map((s) => s.msg as ServerPayloads[T]);
  }
  last<T extends keyof ServerPayloads>(type: T): ServerPayloads[T] | undefined {
    return this.of(type).at(-1);
  }
  clear() {
    this.sent = [];
  }
}

export const silentLog: Log = { debug() {}, info() {}, warn() {}, error() {} };
