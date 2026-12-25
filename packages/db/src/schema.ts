import { sql } from "drizzle-orm";
import { blob, check, index, integer, primaryKey, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

// Plan §8 and docs/stage1-design.md §5. All times are integer ms since the epoch.

export const ROOM_STATUSES = ["lobby", "active", "suspended", "finished", "archived"] as const;

/** One row per game. A code is unique among non-archived rooms and may be reused later. */
export const rooms = sqliteTable(
  "rooms",
  {
    gameId: text("game_id").primaryKey(),
    code: text("code").notNull(),
    status: text("status", { enum: ROOM_STATUSES }).notNull(),
    hostSeat: integer("host_seat").notNull().default(0),
    engineVersion: integer("engine_version").notNull(),
    protocolVersion: integer("protocol_version").notNull(),
    /** Engine InitConfig as JSON; recovery starts from initialState(config). */
    configJson: text("config_json").notNull(),
    /** sha256 hex of the RNG seed; the seed itself is only in the encrypted secret. */
    seedCommitment: text("seed_commitment"),
    seedReveal: text("seed_reveal"),
    createdAt: integer("created_at").notNull(),
    startedAt: integer("started_at"),
    endedAt: integer("ended_at"),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [
    uniqueIndex("rooms_code_live").on(t.code).where(sql`${t.status} != 'archived'`),
    check("rooms_code_len", sql`length(${t.code}) = 6`),
    check("rooms_status", sql`${t.status} in ('lobby', 'active', 'suspended', 'finished', 'archived')`),
  ],
);

/** Only the SHA-256 of a seat token is stored (32 bytes). */
export const seats = sqliteTable(
  "seats",
  {
    gameId: text("game_id")
      .notNull()
      .references(() => rooms.gameId),
    seat: integer("seat").notNull(),
    playerId: text("player_id").notNull(),
    displayName: text("display_name").notNull(),
    tokenHash: blob("token_hash", { mode: "buffer" }).notNull(),
    kind: text("kind", { enum: ["human", "bot"] })
      .notNull()
      .default("human"),
    createdAt: integer("created_at").notNull(),
    rotatedAt: integer("rotated_at"),
    /** SHA-256 of the client's claim key, so a retried seat claim gets the same seat back. */
    claimHash: blob("claim_hash", { mode: "buffer" }),
  },
  (t) => [
    primaryKey({ columns: [t.gameId, t.seat] }),
    uniqueIndex("seats_player").on(t.gameId, t.playerId),
    uniqueIndex("seats_claim").on(t.claimHash).where(sql`${t.claimHash} is not null`),
    check("seats_seat_range", sql`${t.seat} between 0 and 11`),
    check("seats_token_hash_len", sql`length(${t.tokenHash}) = 32`),
  ],
);

/**
 * Append-only journal, one row per accepted command that produced events. Committed
 * (synchronous=FULL) before any broadcast or ack. System commands have no cmd_id.
 */
export const journal = sqliteTable(
  "journal",
  {
    gameId: text("game_id")
      .notNull()
      .references(() => rooms.gameId),
    seq: integer("seq").notNull(),
    cmdId: text("cmd_id"),
    /** Seat number as a string, or 'system'. */
    actor: text("actor").notNull(),
    cmdJson: text("cmd_json").notNull(),
    /** Full, unredacted events. Redaction happens at send time. */
    eventsJson: text("events_json").notNull(),
    /** AES-256-GCM of the full secret envelope after this command; null when unchanged. */
    secretDeltaEnc: blob("secret_delta_enc", { mode: "buffer" }),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.gameId, t.seq] }),
    uniqueIndex("journal_cmd").on(t.gameId, t.cmdId).where(sql`${t.cmdId} is not null`),
    check("journal_seq_pos", sql`${t.seq} >= 1`),
    check("journal_actor_cmd", sql`(${t.actor} = 'system') = (${t.cmdId} is null)`),
  ],
);

/** Durable rule rejections, so a re-sent cmdId gets the same answer after a restart. */
export const rejectedCmds = sqliteTable(
  "rejected_cmds",
  {
    gameId: text("game_id")
      .notNull()
      .references(() => rooms.gameId),
    cmdId: text("cmd_id").notNull(),
    actor: text("actor").notNull(),
    errorJson: text("error_json").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.gameId, t.cmdId] }), index("rejected_actor").on(t.gameId, t.actor)],
);

/** Full server state at a seq, to speed up recovery. The journal stays the source of truth. */
export const snapshots = sqliteTable(
  "snapshots",
  {
    gameId: text("game_id")
      .notNull()
      .references(() => rooms.gameId),
    seq: integer("seq").notNull(),
    stateJson: text("state_json").notNull(),
    secretEnc: blob("secret_enc", { mode: "buffer" }).notNull(),
    /** stateHash(projectFor(state, 'spectator')) at this seq. */
    publicHash: text("public_hash").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.gameId, t.seq] })],
);

/** One row per finished game, written with the GameEnded journal row (plan §8). */
export const gameResults = sqliteTable("game_results", {
  gameId: text("game_id")
    .primaryKey()
    .references(() => rooms.gameId),
  finishedAt: integer("finished_at").notNull(),
  /** PlayerId[] as JSON. */
  winnersJson: text("winners_json").notNull(),
  reason: text("reason").notNull(),
  /** Record<PlayerId, Money> as JSON. */
  netWorthsJson: text("net_worths_json").notNull(),
  rounds: integer("rounds").notNull(),
  durationS: integer("duration_s").notNull(),
});

export type RoomRow = typeof rooms.$inferSelect;
export type NewRoomRow = typeof rooms.$inferInsert;
export type SeatRow = typeof seats.$inferSelect;
export type NewSeatRow = typeof seats.$inferInsert;
export type JournalRow = typeof journal.$inferSelect;
export type NewJournalRow = typeof journal.$inferInsert;
export type RejectedCmdRow = typeof rejectedCmds.$inferSelect;
export type SnapshotRow = typeof snapshots.$inferSelect;
export type GameResultRow = typeof gameResults.$inferSelect;
