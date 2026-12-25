import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import * as schema from "./schema";

export { schema };
export { ROOM_STATUSES } from "./schema";
export type {
  GameResultRow,
  JournalRow,
  NewJournalRow,
  NewRoomRow,
  NewSeatRow,
  RejectedCmdRow,
  RoomRow,
  SeatRow,
  SnapshotRow,
} from "./schema";
export type Db = ReturnType<typeof openDb>["db"];

/**
 * Opens the SQLite file with the durability settings the plan requires and runs
 * migrations at boot.
 *
 * - WAL so readers never block the writer, and because Litestream needs it.
 * - synchronous=FULL so a committed journal row survives a power cut.
 * - busy_timeout so Litestream's short checkpoint locks never fail a write.
 * - wal_autocheckpoint is left at SQLite's default: Litestream 0.5 works with it
 *   (settled in Stage 0 spike h, see docs/adr/0001-stage-0-spikes.md).
 */
export function openDb(file: string, migrationsFolder: string) {
  const sqlite = new Database(file);
  sqlite.pragma("journal_mode = WAL");
  sqlite.pragma("synchronous = FULL");
  sqlite.pragma("busy_timeout = 5000");
  sqlite.pragma("foreign_keys = ON");
  const db = drizzle(sqlite, { schema });
  migrate(db, { migrationsFolder });
  return { db, sqlite };
}
