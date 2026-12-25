import { openDb } from "@game/db";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { hashToken } from "../src/crypto/tokens";
import { CodeTakenError } from "../src/runtime/ports";
import { RoomRuntime } from "../src/runtime/RoomRuntime";
import { createSqlitePersistence } from "../src/runtime/sqlitePersistence";
import { migrationsFolder, tempDataDir } from "./harness";
import { verifySeedReveal } from "../src/crypto/hmacRng";
import { ackFor, cmd, makeWorld, ok, pidAt, player, startGame, stateOf, turnConn } from "./runtime/world";

function sqliteWorld(dir = tempDataDir()) {
  const { db, sqlite } = openDb(path.join(dir, "game.db"), migrationsFolder);
  const p = createSqlitePersistence(db);
  const w = makeWorld();
  w.deps.persistence = p;
  return { w, p, sqlite, dir };
}

describe("sqlitePersistence", () => {
  it("runs the runtime end to end: commit, reject, dedupe, snapshots, restore", async () => {
    const { w, p, sqlite, dir } = sqliteWorld();
    const { runtime: rt, seatToken } = RoomRuntime.create(w.deps, { gameId: "g-1", code: "ABCDEF", hostName: "host" });
    expect(() => RoomRuntime.create(w.deps, { gameId: "g-2", code: "ABCDEF", hostName: "x" })).toThrow(CodeTakenError);
    const { seatToken: t1 } = await rt.claimSeat("p1");
    const conns = startGame(rt, [seatToken, t1]);
    const startSeq = rt.seq;
    expect(p.getRoom("g-1")).toMatchObject({ status: "active", startedAt: expect.any(Number) });
    expect(p.getLiveRoomByCode("ABCDEF")!.gameId).toBe("g-1");

    w.sched.advance(4_000); // past the pacing floor
    const stepId = rt.debugState().state.stepId;
    const turn = turnConn(rt, conns);
    const other = conns.find((c) => c !== turn)!;
    const turnSeat = conns.indexOf(turn);
    const bad = cmd(rt, other, { type: "Roll", stepId });
    const good = cmd(rt, turn, { type: "Roll", stepId });
    expect(ackFor(turn, good)).toMatchObject({ ok: true });
    expect(p.findRejected("g-1", bad)).toMatchObject({ actor: pidAt(rt, 1 - turnSeat) });
    expect(p.findAccepted("g-1", good)).toMatchObject({ actor: pidAt(rt, turnSeat) });
    expect(p.latestSnapshot("g-1")!.seq).toBe(startSeq); // the TurnStarted snapshot
    for (let i = 0; i < 5; i++) p.writeSnapshot({ ...p.latestSnapshot("g-1")!, seq: 100 + i }, 3);
    expect(sqlite.prepare("select seq from snapshots order by seq").all()).toEqual([{ seq: 102 }, { seq: 103 }, { seq: 104 }]);
    sqlite.prepare("delete from snapshots").run();
    const before = rt.debugState();
    sqlite.close();

    // Reopen the file: a new process.
    const again = sqliteWorld(dir);
    again.w.clock.monoNow = w.clock.monoNow;
    again.w.clock.wallNow = w.clock.wallNow;
    const rt2 = RoomRuntime.restore(again.w.deps, "g-1");
    expect(rt2.debugState().secret).toEqual(before.secret);
    const strip = (ps: typeof before.state.players) => ps.map(({ conn: _c, ...rest }) => rest);
    expect(strip(rt2.debugState().state.players)).toEqual(strip(before.state.players));
    const q = player(rt2, [seatToken, t1][1 - turnSeat]!);
    cmd(rt2, q, { type: "Roll", stepId }, bad);
    expect(ackFor(q, bad)).toMatchObject({ ok: false, error: { code: "NOT_YOUR_TURN" } });
    expect(rt2.seatForToken(seatToken)).toBe(0);
    again.sqlite.close();
  });

  it("review fixes: bounded rejections, claim keys, token rotation, heartbeat, idle lobby archive", async () => {
    const { w, p, sqlite } = sqliteWorld();
    const key = "claim-key-sqlite-aaaaaaaaa";
    const { runtime: rt } = RoomRuntime.create(w.deps, { gameId: "g-1", code: "ABCDEF", hostName: "host", claimKey: key });
    expect(p.seatByClaim(hashToken(key))).toEqual({ gameId: "g-1", seat: 0 });
    expect(p.seatByClaim(hashToken("no-such-key-aaaaaaaaaaaa"))).toBeNull();
    const again = await rt.reclaim(key);
    expect(rt.seatForToken(again!.seatToken)).toBe(0);
    expect(Buffer.compare(p.seats("g-1")[0]!.tokenHash, hashToken(again!.seatToken))).toBe(0);
    expect(p.seats("g-1")[0]!.rotatedAt).toEqual(expect.any(Number));

    for (let i = 0; i < 10; i++) p.reject({ gameId: "g-1", cmdId: `cmd-${i}-xxxxxxxx`, actor: "0", errorJson: "{}", createdAt: i }, 4);
    p.reject({ gameId: "g-1", cmdId: "cmd-other-xxxxx", actor: "1", errorJson: "{}", createdAt: 0 }, 4);
    const rows = sqlite.prepare("select cmd_id, actor from rejected_cmds order by rowid").all() as { cmd_id: string; actor: string }[];
    expect(rows.filter((r) => r.actor === "0").map((r) => r.cmd_id)).toEqual(["cmd-6-xxxxxxxx", "cmd-7-xxxxxxxx", "cmd-8-xxxxxxxx", "cmd-9-xxxxxxxx"]);
    expect(rows.filter((r) => r.actor === "1")).toHaveLength(1);

    const updated = p.getRoom("g-1")!.updatedAt;
    p.heartbeat("g-1", updated + 5_000);
    p.heartbeat("g-1", updated + 1_000); // never goes back
    expect(p.getRoom("g-1")!.updatedAt).toBe(updated + 5_000);

    RoomRuntime.create(w.deps, { gameId: "g-2", code: "BBBBBB", hostName: "b" });
    expect(p.archiveIdleLobbies(updated + 4_000, [])).toBe(1); // g-2 only: g-1 had a heartbeat
    expect(p.getLiveRoomByCode("BBBBBB")).toBeNull();
    expect(p.archiveIdleLobbies(updated + 60_000, ["g-1"])).toBe(0);
    expect(p.archiveIdleLobbies(updated + 60_000, [])).toBe(1);
    sqlite.close();
  });

  it("commit extras: a lobby kick deletes the seat row, a reissue rotates its hash, GameEnded writes the reveal", async () => {
    const { w, p, sqlite } = sqliteWorld();
    const { runtime: rt, seatToken } = RoomRuntime.create(w.deps, { gameId: "g-1", code: "ABCDEF", hostName: "host" });
    const a = await rt.claimSeat("a");
    const b = await rt.claimSeat("b");
    const host = player(rt, seatToken);
    ok(rt, host, { type: "HostKick", player: pidAt(rt, 2) });
    expect(p.seats("g-1").map((s) => s.seat)).toEqual([0, 1]);
    expect(rt.seatForToken(b.seatToken)).toBeNull();
    const c = await rt.claimSeat("c");
    expect(c.seat).toBe(2);
    expect(p.seats("g-1").map((s) => s.displayName)).toEqual(["host", "a", "c"]);

    const id = cmd(rt, host, { type: "HostReissueSeat", seat: 1 });
    const token = (ackFor(host, id) as { seatToken: string }).seatToken;
    expect(Buffer.compare(p.seats("g-1")[1]!.tokenHash, hashToken(token))).toBe(0);
    expect(p.seats("g-1")[1]!.rotatedAt).toEqual(expect.any(Number));
    expect(rt.seatForToken(a.seatToken)).toBeNull();

    const conns = startGame(rt, [seatToken, token, c.seatToken]);
    for (const conn of conns) if (stateOf(rt).phase.t !== "gameOver") ok(rt, conn, { type: "VoteEndGame", yes: true });
    expect(stateOf(rt).phase.t).toBe("gameOver");
    const room = p.getRoom("g-1")!;
    expect(room.status).toBe("finished");
    expect(room.endedAt).toEqual(expect.any(Number));
    expect(verifySeedReveal(room.seedCommitment!, room.seedReveal!)).toBe(true);
    // The game_results row, and the finished room found by its code.
    expect(p.getLiveRoomByCode("ABCDEF")).toBeNull();
    expect(p.getFinishedRoomByCode("ABCDEF")!.gameId).toBe("g-1");
    const res = p.gameResult("g-1")!;
    expect(res).toMatchObject({ gameId: "g-1", reason: "vote", finishedAt: room.endedAt, rounds: 1 });
    expect(JSON.parse(res.winnersJson)).toEqual(stateOf(rt).phase.t === "gameOver" && (stateOf(rt).phase as { winners: string[] }).winners);
    expect(Object.keys(JSON.parse(res.netWorthsJson) as object)).toHaveLength(3);
    expect(res.durationS).toBeGreaterThanOrEqual(0);
    sqlite.close();
  });
});
