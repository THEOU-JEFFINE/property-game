import { and, asc, eq, gt, max } from "drizzle-orm";
import type { Batch, GameEvent } from "@game/protocol";
import { schema, type Db } from "@game/db";

const { journal, rooms } = schema;

/**
 * Durable, ordered log per room. Every write is a synchronous SQLite commit
 * (synchronous=FULL), so once append() returns the row is on disk. Callers
 * broadcast and ack only after that.
 */
export class Journal {
  constructor(private readonly db: Db) {}

  createRoom(code: string, now: number): boolean {
    const res = this.db.insert(rooms).values({ code, status: "active", createdAt: now }).onConflictDoNothing().run();
    return res.changes === 1;
  }

  /** Only active rooms can be rejoined (Stage 1 adds finished/archived states). */
  isActive(code: string): boolean {
    const row = this.db.select({ status: rooms.status }).from(rooms).where(eq(rooms.code, code)).get();
    return row?.status === "active";
  }

  lastSeq(code: string): number {
    const row = this.db.select({ s: max(journal.seq) }).from(journal).where(eq(journal.roomCode, code)).get();
    return row?.s ?? 0;
  }

  /** Returns the seq a cmdId was already accepted at, so retries are idempotent across restarts. */
  findCmd(code: string, cmdId: string): number | null {
    const row = this.db
      .select({ seq: journal.seq })
      .from(journal)
      .where(and(eq(journal.roomCode, code), eq(journal.cmdId, cmdId)))
      .get();
    return row?.seq ?? null;
  }

  append(code: string, seq: number, cmdId: string, actor: string, events: GameEvent[], now: number): void {
    this.db
      .insert(journal)
      .values({ roomCode: code, seq, cmdId, actor, eventsJson: JSON.stringify(events), createdAt: now })
      .run();
  }

  since(code: string, afterSeq: number, limit: number): Batch[] {
    return this.db
      .select({ seq: journal.seq, eventsJson: journal.eventsJson })
      .from(journal)
      .where(and(eq(journal.roomCode, code), gt(journal.seq, afterSeq)))
      .orderBy(asc(journal.seq))
      .limit(limit)
      .all()
      .map((r) => ({ seq: r.seq, events: JSON.parse(r.eventsJson) as GameEvent[] }));
  }
}
