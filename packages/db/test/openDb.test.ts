import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { openDb, schema } from "../src";

const migrations = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../drizzle");

describe("openDb", () => {
  it("uses WAL + synchronous=FULL and runs migrations idempotently", () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "pg-db-")), "t.db");
    const first = openDb(file, migrations);
    expect(first.sqlite.pragma("journal_mode", { simple: true })).toBe("wal");
    expect(first.sqlite.pragma("synchronous", { simple: true })).toBe(2); // FULL
    first.db.insert(schema.rooms).values({ code: "ABCDEF", status: "active", createdAt: 1 }).run();
    first.sqlite.close();

    const second = openDb(file, migrations); // re-running migrations must not fail or lose data
    expect(second.db.select().from(schema.rooms).all()).toHaveLength(1);
    second.sqlite.close();
  });

  it("rejects a second journal row with the same cmdId in a room", () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "pg-db-")), "t.db");
    const { db, sqlite } = openDb(file, migrations);
    db.insert(schema.rooms).values({ code: "ABCDEF", status: "active", createdAt: 1 }).run();
    const row = { roomCode: "ABCDEF", cmdId: "c1", actor: "a", eventsJson: "[]", createdAt: 1 };
    db.insert(schema.journal).values({ ...row, seq: 1 }).run();
    expect(() => db.insert(schema.journal).values({ ...row, seq: 2 }).run()).toThrow(/UNIQUE/);
    sqlite.close();
  });

  it("rejects journal rows for unknown rooms and room codes of the wrong length", () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "pg-db-")), "t.db");
    const { db, sqlite } = openDb(file, migrations);
    const row = { roomCode: "NOROOM", seq: 1, cmdId: "c1", actor: "a", eventsJson: "[]", createdAt: 1 };
    expect(() => db.insert(schema.journal).values(row).run()).toThrow(/FOREIGN KEY/);
    expect(() => db.insert(schema.rooms).values({ code: "X".repeat(5000), status: "active", createdAt: 1 }).run()).toThrow(/CHECK/);
    sqlite.close();
  });
});
