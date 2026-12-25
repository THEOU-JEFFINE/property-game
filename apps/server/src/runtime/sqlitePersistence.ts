// Drizzle + better-sqlite3 Persistence. Every write is one synchronous transaction
// (synchronous=FULL), so a row is on disk when the call returns.
import { schema, type Db, type NewJournalRow, type NewRoomRow, type NewSeatRow, type SnapshotRow } from "@game/db";
import type { RoomStatus } from "@game/protocol";
import { and, asc, desc, eq, gte, inArray, notInArray, sql } from "drizzle-orm";
import { CodeTakenError, type Persistence } from "./ports";

const { rooms, seats, journal, rejectedCmds, snapshots, gameResults } = schema;
const LIVE: RoomStatus[] = ["lobby", "active", "suspended"];

function isCodeClash(err: unknown): boolean {
  const e = err as { code?: string; message?: string; cause?: unknown };
  const inner = (e?.cause ?? e) as { code?: string; message?: string };
  return inner?.code === "SQLITE_CONSTRAINT_UNIQUE" && /rooms\.code/.test(inner.message ?? "");
}

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

function updateStatus(tx: Db | Tx, gameId: string, status: RoomStatus, now: number) {
  const row = tx.select({ startedAt: rooms.startedAt }).from(rooms).where(eq(rooms.gameId, gameId)).get();
  tx.update(rooms)
    .set({ status, updatedAt: now, ...(status === "active" && row && row.startedAt === null ? { startedAt: now } : {}) })
    .where(eq(rooms.gameId, gameId))
    .run();
}

export function createSqlitePersistence(db: Db): Persistence {
  return {
    getRoom(gameId) {
      return db.select().from(rooms).where(eq(rooms.gameId, gameId)).get() ?? null;
    },
    getLiveRoomByCode(code) {
      return (
        db
          .select()
          .from(rooms)
          .where(and(eq(rooms.code, code), inArray(rooms.status, LIVE)))
          .get() ?? null
      );
    },
    getFinishedRoomByCode(code) {
      return (
        db
          .select()
          .from(rooms)
          .where(and(eq(rooms.code, code), eq(rooms.status, "finished")))
          .get() ?? null
      );
    },
    gameResult(gameId) {
      return db.select().from(gameResults).where(eq(gameResults.gameId, gameId)).get() ?? null;
    },
    createRoom(room: NewRoomRow, seat: NewSeatRow, first: NewJournalRow) {
      try {
        db.transaction((tx) => {
          tx.insert(rooms).values(room).run();
          tx.insert(seats).values(seat).run();
          tx.insert(journal).values(first).run();
        });
      } catch (err) {
        if (isCodeClash(err)) throw new CodeTakenError(room.code);
        throw err;
      }
    },
    seats(gameId) {
      return db.select().from(seats).where(eq(seats.gameId, gameId)).orderBy(asc(seats.seat)).all();
    },
    commit(row, extra) {
      db.transaction((tx) => {
        tx.insert(journal).values(row).run();
        if (extra?.deleteSeat !== undefined)
          tx.delete(seats)
            .where(and(eq(seats.gameId, row.gameId), eq(seats.seat, extra.deleteSeat)))
            .run();
        if (extra?.seat) tx.insert(seats).values(extra.seat).run();
        if (extra?.rotateSeat)
          tx.update(seats)
            .set({ tokenHash: extra.rotateSeat.tokenHash, rotatedAt: row.createdAt })
            .where(and(eq(seats.gameId, row.gameId), eq(seats.seat, extra.rotateSeat.seat)))
            .run();
        if (extra?.status) updateStatus(tx, row.gameId, extra.status, row.createdAt);
        if (extra?.seedReveal !== undefined)
          tx.update(rooms).set({ seedReveal: extra.seedReveal, endedAt: row.createdAt }).where(eq(rooms.gameId, row.gameId)).run();
        if (extra?.result) tx.insert(gameResults).values(extra.result).run();
      });
    },
    reject(row, keepPerActor) {
      db.transaction((tx) => {
        tx.insert(rejectedCmds).values(row).onConflictDoNothing().run();
        // Bounded per actor: a client only re-sends what is still in its outbox.
        tx.run(sql`delete from rejected_cmds where game_id = ${row.gameId} and actor = ${row.actor} and rowid not in (
          select rowid from rejected_cmds where game_id = ${row.gameId} and actor = ${row.actor} order by rowid desc limit ${keepPerActor})`);
      });
    },
    findAccepted(gameId, cmdId) {
      return (
        db
          .select({ seq: journal.seq, actor: journal.actor })
          .from(journal)
          .where(and(eq(journal.gameId, gameId), eq(journal.cmdId, cmdId)))
          .get() ?? null
      );
    },
    findRejected(gameId, cmdId) {
      return (
        db
          .select({ actor: rejectedCmds.actor, errorJson: rejectedCmds.errorJson })
          .from(rejectedCmds)
          .where(and(eq(rejectedCmds.gameId, gameId), eq(rejectedCmds.cmdId, cmdId)))
          .get() ?? null
      );
    },
    journalFrom(gameId, fromSeq, limit) {
      return db
        .select()
        .from(journal)
        .where(and(eq(journal.gameId, gameId), gte(journal.seq, fromSeq)))
        .orderBy(asc(journal.seq))
        .limit(limit)
        .all();
    },
    latestSnapshot(gameId) {
      return db.select().from(snapshots).where(eq(snapshots.gameId, gameId)).orderBy(desc(snapshots.seq)).limit(1).get() ?? null;
    },
    writeSnapshot(row: SnapshotRow, keep: number) {
      db.transaction((tx) => {
        tx.insert(snapshots)
          .values(row)
          .onConflictDoUpdate({
            target: [snapshots.gameId, snapshots.seq],
            set: { stateJson: row.stateJson, secretEnc: row.secretEnc, publicHash: row.publicHash, createdAt: row.createdAt },
          })
          .run();
        const keepSeqs = tx
          .select({ seq: snapshots.seq })
          .from(snapshots)
          .where(eq(snapshots.gameId, row.gameId))
          .orderBy(desc(snapshots.seq))
          .limit(keep)
          .all()
          .map((r) => r.seq);
        tx.delete(snapshots)
          .where(and(eq(snapshots.gameId, row.gameId), notInArray(snapshots.seq, keepSeqs)))
          .run();
      });
    },
    setStatus(gameId, status, now) {
      updateStatus(db, gameId, status, now);
    },
    heartbeat(gameId, now) {
      db.update(rooms)
        .set({ updatedAt: sql`max(${rooms.updatedAt}, ${now})` })
        .where(eq(rooms.gameId, gameId))
        .run();
    },
    seatByClaim(claimHash) {
      return db.select({ gameId: seats.gameId, seat: seats.seat }).from(seats).where(eq(seats.claimHash, claimHash)).get() ?? null;
    },
    rotateSeatToken(gameId, seat, tokenHash, now) {
      db.update(seats)
        .set({ tokenHash, rotatedAt: now })
        .where(and(eq(seats.gameId, gameId), eq(seats.seat, seat)))
        .run();
    },
    archiveIdleLobbies(before, except) {
      const lastWrite = sql`max(${rooms.updatedAt}, coalesce((select max(j.created_at) from journal j where j.game_id = ${rooms.gameId}), 0))`;
      const r = db
        .update(rooms)
        .set({ status: "archived" })
        .where(and(eq(rooms.status, "lobby"), sql`${lastWrite} < ${before}`, except.length ? notInArray(rooms.gameId, [...except]) : undefined))
        .run();
      return r.changes;
    },
  };
}
