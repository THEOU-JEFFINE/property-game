import { sql } from "drizzle-orm";
import { check, integer, primaryKey, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

/** Rooms known to this server, so a code survives restarts. */
export const rooms = sqliteTable(
  "rooms",
  {
    code: text("code").primaryKey(),
    status: text("status").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [check("rooms_code_len", sql`length(${t.code}) = 6`)],
);

/**
 * Append-only journal. One row per accepted command. A row is committed before
 * anything is broadcast or acked (plan §1 decision 4).
 */
export const journal = sqliteTable(
  "journal",
  {
    roomCode: text("room_code")
      .notNull()
      .references(() => rooms.code),
    seq: integer("seq").notNull(),
    cmdId: text("cmd_id").notNull(),
    actor: text("actor").notNull(),
    eventsJson: text("events_json").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.roomCode, t.seq] }), uniqueIndex("journal_cmd").on(t.roomCode, t.cmdId)],
);

