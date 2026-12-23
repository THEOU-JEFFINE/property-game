// Regression tests for the Stage 1 review findings (docs/adr/0003, "Review fixes").
import { Close, Limits } from "@game/protocol";
import { describe, expect, it } from "vitest";
import { RegistryFullError, RoomRegistry } from "../../src/rooms/registry";
import { ClaimSeatError, RoomRuntime } from "../../src/runtime/RoomRuntime";
import { ackFor, cmd, eventsOf, evNames, makeWorld, newGame, player, restartWorld, spectator, startGame } from "./world";

const timeLeft = (rt: RoomRuntime) => rt.debugState().state.timer!.dueAt - rt.roomNow();

describe("review fixes: failed system commands", () => {
  it("a Timeout whose commit fails is retried with backoff, not in a hot loop", async () => {
    const w = makeWorld();
    const { rt, tokens } = await newGame(w, 2, { turnMs: 30_000 });
    const [p0] = startGame(rt, tokens);
    w.db.failCommits = true;
    w.sched.advance(30_001);
    expect(w.db.failedCommits).toBe(1);
    // 1 s, 2 s, 4 s, 8 s, 16 s, then every 30 s.
    w.sched.advance(60_000);
    expect(w.db.failedCommits).toBeLessThanOrEqual(7);
    const failedSoFar = w.db.failedCommits;
    w.sched.advance(60_000);
    expect(w.db.failedCommits - failedSoFar).toBe(2);

    w.db.failCommits = false;
    w.sched.advance(30_000);
    expect(eventsOf(p0!).filter((e) => e.e === "TurnEnded")).toEqual([{ e: "TurnEnded", seat: 0, reason: "timeout" }]);
  });

  it("a failed Unsuspend is retried, so a returning player un-pauses the game", async () => {
    const w = makeWorld();
    const { rt, tokens } = await newGame(w, 2, { turnMs: 30_000 });
    const conns = startGame(rt, tokens);
    for (const c of conns) rt.drop(c);
    w.sched.advance(Limits.NO_HUMANS_SUSPEND_MS);
    expect(rt.status).toBe("suspended");

    w.db.failCommits = true;
    const back = player(rt, tokens[0]!);
    expect(rt.debugState().state.pause).toMatchObject({ reason: "noHumans" });
    w.db.failCommits = false;
    w.sched.advance(1_000);
    expect(rt.debugState().state.pause).toBeNull();
    expect(rt.status).toBe("active");
    expect(rt.debugState().state.seats[0]!.connected).toBe(true);
    const id = cmd(rt, back, { type: "Draw" });
    expect(ackFor(back, id)).toMatchObject({ ok: true });
  });

  it("a failed grace disconnect is retried and voids the seat's trades", async () => {
    const w = makeWorld();
    const { rt, tokens } = await newGame(w, 2, { turnMs: 600_000 });
    const [p0, p1] = startGame(rt, tokens);
    cmd(rt, p0!, { type: "ProposeTrade", to: 1, offer: 0, ask: 1 });
    rt.leave(p1!);
    w.db.failCommits = true;
    w.sched.advance(Limits.DISCONNECT_GRACE_MS);
    expect(rt.debugState().state.seats[1]!.connected).toBe(true);
    w.db.failCommits = false;
    w.sched.advance(1_000);
    expect(rt.debugState().state.seats[1]!.connected).toBe(false);
    expect(rt.debugState().state.trades).toEqual({});
    expect(evNames(p0!).slice(-2)).toEqual(["ConnectionChanged", "TradeResolved"]);
  });

  it("a failed restore rebase keeps the overdue timer off until the rebase is written", async () => {
    const w = makeWorld();
    const { rt, tokens, gameId } = await newGame(w, 2, { turnMs: 30_000 });
    startGame(rt, tokens);
    const due = rt.debugState().state.timer!.dueAt;
    w.clock.monoNow += 60_000; // down for longer than the turn
    w.clock.wallNow += 60_000;

    w.db.failCommits = true;
    const w2 = restartWorld(w);
    const rt2 = RoomRuntime.restore(w2.deps, gameId);
    const seq = rt2.seq;
    w2.sched.advance(500);
    expect(rt2.seq).toBe(seq); // no Timeout fired on the un-rebased deadline
    w.db.failCommits = false;
    w2.sched.advance(1_000);
    expect(rt2.seq).toBe(seq + 1);
    const row = w.db.journal.get(gameId)!.at(-1)!;
    expect(JSON.parse(row.cmdJson)).toMatchObject({ type: "RebaseTimers" });
    expect(rt2.debugState().state.timer!.dueAt).toBeGreaterThan(due);
    expect(timeLeft(rt2)).toBeGreaterThan(Limits.REBASE_GRACE_MS - 2_000);
  });
});

describe("review fixes: downtime", () => {
  it("dispose records the unload time even right after a turn-end snapshot", async () => {
    for (const extraDraw of [false, true]) {
      const w = makeWorld({ heartbeatMs: 1e9 }); // isolate dispose from the heartbeat
      const { rt, tokens, gameId } = await newGame(w, 2, { turnMs: 30_000 });
      const [p0, p1] = startGame(rt, tokens);
      cmd(rt, p0!, { type: "EndTurn", stepId: rt.debugState().state.stepId });
      if (extraDraw) cmd(rt, p1!, { type: "Draw" });
      w.sched.advance(25_000);
      rt.dispose();
      w.clock.monoNow += 1_000;
      w.clock.wallNow += 1_000;
      const rt2 = RoomRuntime.restore(restartWorld(w).deps, gameId);
      // 5 s were left at unload; 1 s down; + downtime + 15 s.
      expect(timeLeft(rt2)).toBe(5_000 - 1_000 + 1_000 + Limits.REBASE_GRACE_MS);
    }
  });

  it("after a crash, downtime is measured from the last heartbeat, not the last event", async () => {
    const w = makeWorld();
    const { rt, tokens, gameId } = await newGame(w, 2, { turnMs: 60_000 });
    const [p0] = startGame(rt, tokens);
    cmd(rt, p0!, { type: "Roll", stepId: rt.debugState().state.stepId });
    w.sched.advance(58_000); // 2 s left, then kill -9 (no dispose)
    w.clock.monoNow += 2_000;
    w.clock.wallNow += 2_000;
    const rt2 = RoomRuntime.restore(restartWorld(w).deps, gameId);
    // About 2 s left + up to one heartbeat interval + 15 s, not a fresh 75 s.
    expect(timeLeft(rt2)).toBeGreaterThanOrEqual(Limits.REBASE_GRACE_MS);
    expect(timeLeft(rt2)).toBeLessThanOrEqual(2_000 + 5_000 + Limits.REBASE_GRACE_MS);
  });
});

describe("review fixes: seat claims", () => {
  it("a retried claim with the same key gets the same seat and a new token", async () => {
    const w = makeWorld();
    const { rt, tokens } = await newGame(w, 1);
    const key = "claim-key-aaaaaaaaaaaaaaaa";
    const a = await rt.claimSeat("carol", key);
    const b = await rt.claimSeat("carol", key);
    expect(b.seat).toBe(a.seat);
    expect(b.seatToken).not.toBe(a.seatToken);
    expect(rt.debugState().state.seats).toHaveLength(2);
    expect(rt.seatForToken(a.seatToken)).toBeNull();
    expect(rt.seatForToken(b.seatToken)).toBe(a.seat);
    // The new token survives a restart.
    const rt2 = RoomRuntime.restore(restartWorld(w).deps, rt.gameId);
    expect(rt2.seatForToken(b.seatToken)).toBe(a.seat);

    // After the start, the same key still recovers the seat; a new claim is refused.
    startGame(rt2, [tokens[0]!, b.seatToken]);
    const c = await rt2.claimSeat("carol", key);
    expect(c.seat).toBe(a.seat);
    await expect(rt2.claimSeat("dave", "claim-key-dddddddddddddddd")).rejects.toMatchObject({ code: "GAME_STARTED" });
    const other = RoomRuntime.create(w.deps, { gameId: "g-other", code: "ZZZZZZ", hostName: "h" }).runtime;
    await expect(other.claimSeat("carol", key)).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("POST /rooms retried: reclaim returns seat 0 with a new token", async () => {
    const w = makeWorld();
    const key = "create-key-bbbbbbbbbbbbbbbb";
    const { runtime: rt, seatToken } = RoomRuntime.create(w.deps, { gameId: "g1", code: "ABCDEF", hostName: "h", claimKey: key });
    const again = await rt.reclaim(key);
    expect(again?.seat).toBe(0);
    expect(rt.seatForToken(seatToken)).toBeNull();
    expect(rt.seatForToken(again!.seatToken)).toBe(0);
    expect(await rt.reclaim("some-other-key-cccccccccccc")).toBeNull();
    startGame(rt, [again!.seatToken]);
    await expect(rt.claimSeat("late")).rejects.toBeInstanceOf(ClaimSeatError);
  });
});

describe("review fixes: abuse limits", () => {
  it("stored rejections have their own bucket and are pruned per seat", async () => {
    const w = makeWorld({ rejectBurst: 3, rejectRatePerSec: 1, rejectedKeptPerSeat: 5 });
    const { rt, tokens } = await newGame(w, 1);
    const p0 = player(rt, tokens[0]!);
    const ids = Array.from({ length: 6 }, () => cmd(rt, p0, { type: "Roll", stepId: 0 }));
    const codes = ids.map((id) => ackFor(p0, id)!.ok === false && (ackFor(p0, id) as { error: { code: string } }).error.code);
    expect(codes).toEqual(["ILLEGAL_PHASE", "ILLEGAL_PHASE", "ILLEGAL_PHASE", "RATE_LIMITED", "RATE_LIMITED", "RATE_LIMITED"]);
    expect(w.db.rejected.get(rt.gameId)!.size).toBe(3);
    for (let i = 0; i < 10; i++) {
      w.sched.advance(1_000);
      cmd(rt, p0, { type: "Roll", stepId: 0 });
    }
    expect(w.db.rejected.get(rt.gameId)!.size).toBe(5);
    // A RATE_LIMITED command re-sent later gets its real answer.
    w.sched.advance(1_000);
    rt.message(p0, "cmd", { cmdId: ids[5], cmd: { type: "Roll", stepId: 0 } });
    expect(ackFor(p0, ids[5]!)).toMatchObject({ ok: false, error: { code: "ILLEGAL_PHASE" } });
  });

  it("a second hello on a bound socket is closed with 4104, not answered", async () => {
    const w = makeWorld();
    const { rt, tokens } = await newGame(w, 1);
    const s = spectator(rt);
    spectator(rt, { conn: s });
    expect(s.of("welcome")).toHaveLength(1);
    expect(s.closedWith).toBe(Close.PolicyViolation);
    const p = player(rt, tokens[0]!);
    player(rt, tokens[0]!, { conn: p });
    expect(p.of("welcome")).toHaveLength(1);
    expect(p.closedWith).toBe(Close.PolicyViolation);
  });

  it("only seat holders get a reconnect hold", async () => {
    const w = makeWorld();
    const { rt, tokens } = await newGame(w, 1);
    const p = player(rt, tokens[0]!);
    const s = spectator(rt);
    expect(rt.holdsSeat(p.id)).toBe(true);
    expect(rt.holdsSeat(s.id)).toBe(false);
    rt.drop(p);
    expect(rt.holdsSeat(p.id)).toBe(true); // still the holder after the drop
  });

  it("welcome carries the seed commitment", async () => {
    const w = makeWorld();
    const { rt } = await newGame(w, 1);
    const s = spectator(rt);
    const c = w.db.getRoom(rt.gameId)!.seedCommitment!;
    expect(c).toMatch(/^[0-9a-f]{64}$/);
    expect(s.last("welcome")!.seedCommitment).toBe(c);
    const rt2 = RoomRuntime.restore(restartWorld(w).deps, rt.gameId);
    expect(spectator(rt2).last("welcome")!.seedCommitment).toBe(c);
  });

  it("ensureRoom does not restore past the live-room cap; idle lobbies are archived", async () => {
    const w = makeWorld();
    const reg = new RoomRegistry(w.deps, { exists: async () => true, create: async () => {} }, 1);
    reg.create({ gameId: "loaded", code: "AAAAAA", hostName: "a" });
    RoomRuntime.create(w.deps, { gameId: "stored", code: "BBBBBB", hostName: "b" });
    await expect(reg.ensureRoom("BBBBBB")).rejects.toBeInstanceOf(RegistryFullError);
    expect(await reg.ensureRoom("AAAAAA")).toBe(reg.get("loaded"));

    w.clock.wallNow += 25 * 60 * 60_000;
    expect(reg.archiveIdleLobbies(24 * 60 * 60_000)).toBe(1);
    expect(w.db.getLiveRoomByCode("BBBBBB")).toBeNull();
    expect(w.db.getLiveRoomByCode("AAAAAA")).not.toBeNull();
  });
});
