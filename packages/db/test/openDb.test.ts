import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { and, desc, eq, gt } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { openDb, schema, type NewRoomRow } from "../src";

const migrations = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../drizzle");
const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "pg-db-")), "t.db");

const room = (gameId: string, code = "ABCDEF", status: NewRoomRow["status"] = "lobby"): NewRoomRow => ({
  gameId,
  code,
  status,
  engineVersion: 1,
  protocolVersion: 2,
  configJson: "{}",
  createdAt: 1,
  updatedAt: 1,
});
const hash = Buffer.alloc(32, 7);

function fresh() {
  const { db, sqlite } = openDb(tmpFile(), migrations);
  db.insert(schema.rooms).values(room("g1")).run();
  return { db, sqlite };
}

describe("openDb", () => {
  it("uses WAL + synchronous=FULL + foreign keys and runs migrations idempotently", () => {
    const file = tmpFile();
    const first = openDb(file, migrations);
    expect(first.sqlite.pragma("journal_mode", { simple: true })).toBe("wal");
    expect(first.sqlite.pragma("synchronous", { simple: true })).toBe(2); // FULL
    expect(first.sqlite.pragma("foreign_keys", { simple: true })).toBe(1);
    first.db.insert(schema.rooms).values(room("g1")).run();
    first.sqlite.close();

    const second = openDb(file, migrations); // re-running migrations must not fail or lose data
    expect(second.db.select().from(schema.rooms).all()).toHaveLength(1);
    second.sqlite.close();
  });
});

describe("schema constraints", () => {
  it("a code is unique among live rooms and reusable once archived", () => {
    const { db, sqlite } = fresh();
    expect(() => db.insert(schema.rooms).values(room("g2")).run()).toThrow(/UNIQUE/);
    db.update(schema.rooms).set({ status: "archived" }).where(eq(schema.rooms.gameId, "g1")).run();
    db.insert(schema.rooms).values(room("g2")).run();
    expect(() => db.insert(schema.rooms).values(room("g3", "TOOLONGCODE")).run()).toThrow(/CHECK/);
    expect(() => db.insert(schema.rooms).values({ ...room("g4", "ZZZZZZ"), status: "weird" as "lobby" }).run()).toThrow(/CHECK/);
    sqlite.close();
  });

  it("seats: one per (game, seat), 32-byte token hash, seat 0..11", () => {
    const { db, sqlite } = fresh();
    const seat = { gameId: "g1", seat: 0, playerId: "p0", displayName: "ana", tokenHash: hash, createdAt: 1 };
    db.insert(schema.seats).values(seat).run();
    expect(db.select().from(schema.seats).get()?.tokenHash.equals(hash)).toBe(true);
    expect(() => db.insert(schema.seats).values({ ...seat, playerId: "p1" }).run()).toThrow(/UNIQUE/);
    expect(() => db.insert(schema.seats).values({ ...seat, seat: 1, playerId: "p1", tokenHash: Buffer.alloc(8) }).run()).toThrow(/CHECK/);
    expect(() => db.insert(schema.seats).values({ ...seat, seat: 12, playerId: "p2" }).run()).toThrow(/CHECK/);
    expect(() => db.insert(schema.seats).values({ ...seat, gameId: "nope" }).run()).toThrow(/FOREIGN KEY/);
    sqlite.close();
  });

  it("journal: cmdId unique per game, system rows have no cmdId, unknown games rejected", () => {
    const { db, sqlite } = fresh();
    const row = { gameId: "g1", actor: "0", cmdJson: "{}", eventsJson: "[]", createdAt: 1 };
    db.insert(schema.journal).values({ ...row, seq: 1, cmdId: "c1" }).run();
    expect(() => db.insert(schema.journal).values({ ...row, seq: 2, cmdId: "c1" }).run()).toThrow(/UNIQUE/);
    expect(() => db.insert(schema.journal).values({ ...row, seq: 1, cmdId: "c2" }).run()).toThrow(/UNIQUE|PRIMARY/);
    // Many system rows without a cmdId are fine.
    db.insert(schema.journal).values({ ...row, actor: "system", seq: 2, cmdId: null }).run();
    db.insert(schema.journal).values({ ...row, actor: "system", seq: 3, cmdId: null, secretDeltaEnc: Buffer.from([1, 2]) }).run();
    expect(() => db.insert(schema.journal).values({ ...row, actor: "system", seq: 4, cmdId: "c9" }).run()).toThrow(/CHECK/);
    expect(() => db.insert(schema.journal).values({ ...row, seq: 5, cmdId: null }).run()).toThrow(/CHECK/);
    expect(() => db.insert(schema.journal).values({ ...row, seq: 0, cmdId: "c3" }).run()).toThrow(/CHECK/);
    expect(() => db.insert(schema.journal).values({ ...row, gameId: "nope", seq: 1, cmdId: "c4" }).run()).toThrow(/FOREIGN KEY/);
    const after1 = db
      .select({ seq: schema.journal.seq })
      .from(schema.journal)
      .where(and(eq(schema.journal.gameId, "g1"), gt(schema.journal.seq, 1)))
      .all();
    expect(after1.map((r) => r.seq)).toEqual([2, 3]);
    sqlite.close();
  });

  it("rejected_cmds is keyed by (game, cmdId); snapshots by (game, seq)", () => {
    const { db, sqlite } = fresh();
    const rej = { gameId: "g1", cmdId: "c1", actor: "1", errorJson: '{"code":"STALE"}', createdAt: 1 };
    db.insert(schema.rejectedCmds).values(rej).run();
    expect(() => db.insert(schema.rejectedCmds).values(rej).run()).toThrow(/UNIQUE|PRIMARY/);
    const snap = { gameId: "g1", stateJson: "{}", secretEnc: Buffer.from([0]), publicHash: "00", createdAt: 1 };
    db.insert(schema.snapshots).values([{ ...snap, seq: 50 }, { ...snap, seq: 100 }]).run();
    const latest = db.select().from(schema.snapshots).where(eq(schema.snapshots.gameId, "g1")).orderBy(desc(schema.snapshots.seq)).limit(1).get();
    expect(latest?.seq).toBe(100);
    expect(() => db.insert(schema.snapshots).values({ ...snap, seq: 50 }).run()).toThrow(/UNIQUE|PRIMARY/);
    sqlite.close();
  });
});
