// Ports the RoomRuntime depends on (docs/stage1-design.md §6.2). No Colyseus here.
import type { GameResultRow, JournalRow, NewJournalRow, NewRoomRow, NewSeatRow, RoomRow, SeatRow, SnapshotRow } from "@game/db";
import type { Rng } from "@game/engine";
import type { RoomStatus, ServerPayloads } from "@game/protocol";

export interface MonotonicClock {
  /** performance.now() in prod. Never jumps. */
  mono(): number;
  /** Date.now(). Used only to anchor the room clock and for ticket expiry. */
  wall(): number;
}

export type TimerHandle = { readonly id: number };

/** Fires on the monotonic clock only. */
export interface Scheduler {
  at(monoMs: number, fn: () => void): TimerHandle;
  cancel(h: TimerHandle): void;
}

/** One socket. GameRoom wraps a Colyseus Client. */
export interface Conn {
  readonly id: string;
  send<T extends keyof ServerPayloads>(type: T, msg: ServerPayloads[T]): void;
  close(code: number): void;
}

/** Synchronous (better-sqlite3). Each write is one transaction. */
export interface Persistence {
  getRoom(gameId: string): RoomRow | null;
  /** Status lobby, active or suspended. */
  getLiveRoomByCode(code: string): RoomRow | null;
  /** The finished room holding this code (codes stay taken until archived). */
  getFinishedRoomByCode(code: string): RoomRow | null;
  gameResult(gameId: string): GameResultRow | null;
  /** Throws CodeTakenError when the code is used by another non-archived room. */
  createRoom(room: NewRoomRow, seat: NewSeatRow, first: NewJournalRow): void;
  seats(gameId: string): SeatRow[];
  /** The journal row and its side effects in one transaction. */
  commit(row: NewJournalRow, extra?: CommitExtra): void;
  /** Stores a rule rejection and keeps only the newest `keepPerActor` rows for that actor. */
  reject(row: { gameId: string; cmdId: string; actor: string; errorJson: string; createdAt: number }, keepPerActor: number): void;
  findAccepted(gameId: string, cmdId: string): { seq: number; actor: string } | null;
  findRejected(gameId: string, cmdId: string): { actor: string; errorJson: string } | null;
  /** Rows with seq >= fromSeq, ascending. */
  journalFrom(gameId: string, fromSeq: number, limit: number): JournalRow[];
  latestSnapshot(gameId: string): SnapshotRow | null;
  /** Inserts (or replaces the same seq) and prunes to the newest `keep`. */
  writeSnapshot(row: SnapshotRow, keep: number): void;
  setStatus(gameId: string, status: RoomStatus, now: number): void;
  /** Sets rooms.updated_at: proof the room was alive at `now` (used to measure downtime). */
  heartbeat(gameId: string, now: number): void;
  /** The seat claimed with this claim key hash, in any game. */
  seatByClaim(claimHash: Buffer): { gameId: string; seat: number } | null;
  /** Replaces a seat's token hash (the old token stops working). */
  rotateSeatToken(gameId: string, seat: number, tokenHash: Buffer, now: number): void;
  /**
   * Archives lobby rooms whose newest write (room, journal) is older than `before`,
   * except the listed gameIds. Returns how many were archived.
   */
  archiveIdleLobbies(before: number, except: readonly string[]): number;
}

/** Row changes written in the same transaction as a journal row. */
export interface CommitExtra {
  /** AddPlayer: the new seat. */
  seat?: NewSeatRow;
  /** PlayerLeftLobby: the seat row is deleted (the seat is free again). */
  deleteSeat?: number;
  /** HostReissueSeat: the seat's new token hash. */
  rotateSeat?: { seat: number; tokenHash: Buffer };
  status?: RoomStatus;
  /** GameEnded: rooms.seed_reveal and ended_at (status should be 'finished'). */
  seedReveal?: string;
  /** GameEnded: the game_results row. */
  result?: GameResultRow;
}

export class CodeTakenError extends Error {
  constructor(code: string) {
    super(`room code ${code} is taken`);
    this.name = "CodeTakenError";
  }
}

export interface SecretBox {
  seal(plain: string, aad: string): Buffer;
  open(sealed: Buffer, aad: string): string;
}

export type CountingRng = Rng & { readonly counter: number };
export type RngFactory = (seedHex: string, counter: number) => CountingRng;

/** Spectator tickets (§12.3). */
export interface TicketSigner {
  issue(gameId: string, expMs: number): string;
  /** True when the signature is good, gid matches and exp > nowMs. */
  verify(ticket: string, gameId: string, nowMs: number): boolean;
}

export interface RuntimeHooks {
  /** Fault injection, tests only. The row is on disk; nothing is sent yet. */
  afterCommit?(seq: number): void;
}

export interface Log {
  debug(obj: object, msg?: string): void;
  info(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;
  error(obj: object, msg?: string): void;
}
