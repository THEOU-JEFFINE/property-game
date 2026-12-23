import { describe, expect, it } from "vitest";
import { ackFor, cmd, evNames, eventsOf, makeWorld, newGame, player, spectator, startGame } from "./world";

const TURN = 30_000;

describe("RoomRuntime timers", () => {
  it("timer fires Timeout at dueAt; a stale token does nothing", async () => {
    const w = makeWorld();
    const { rt, tokens } = await newGame(w, 2, { turnMs: TURN });
    const [p0] = startGame(rt, tokens);
    const t1 = rt.debugState().state.timer!;
    expect(t1.dueAt).toBe(rt.roomNow() + TURN);

    // Seat 0 ends its turn at 10 s: timer t1 is now stale and must not fire at 30 s.
    w.sched.advance(10_000);
    cmd(rt, p0!, { type: "EndTurn", stepId: rt.debugState().state.stepId });
    const t2 = rt.debugState().state.timer!;
    expect(t2.timerToken).not.toBe(t1.timerToken);
    const before = rt.seq;
    w.sched.advance(TURN - 10_000);
    expect(rt.seq).toBe(before);

    // t2 fires exactly at its dueAt.
    w.sched.advance(TURN - (TURN - 10_000) - 1);
    expect(rt.seq).toBe(before);
    w.sched.advance(1);
    expect(rt.seq).toBe(before + 1);
    const ended = eventsOf(p0!).filter((e) => e.e === "TurnEnded");
    expect(ended.at(-1)).toMatchObject({ reason: "timeout", seat: 1 });
    expect(rt.roomNow()).toBe(t2.dueAt);
  });

  it("a wall-clock jump does not fire or delay a timer", async () => {
    const w = makeWorld();
    const { rt, tokens } = await newGame(w, 2, { turnMs: TURN });
    const [p0] = startGame(rt, tokens);
    const due = rt.debugState().state.timer!.dueAt;
    const seq = rt.seq;

    w.clock.jumpWall(60 * 60_000); // NTP step forward by an hour
    w.sched.advance(1);
    expect(rt.seq).toBe(seq);
    w.clock.jumpWall(-2 * 60 * 60_000); // and back by two
    w.sched.advance(TURN - 2);
    expect(rt.seq).toBe(seq);
    w.sched.advance(1);
    expect(rt.seq).toBe(seq + 1);
    expect(rt.roomNow()).toBe(due);
    expect(evNames(p0!)).toContain("TurnEnded");
  });

  it("pause freezes and resume shifts the timer", async () => {
    const w = makeWorld();
    const { rt, tokens } = await newGame(w, 2, { turnMs: TURN });
    const [p0] = startGame(rt, tokens);
    const due = rt.debugState().state.timer!.dueAt;
    w.sched.advance(10_000);
    cmd(rt, p0!, { type: "Pause" });
    expect(w.sched.pending).toBe(0); // engine timer disarmed
    const seq = rt.seq;
    w.sched.advance(100_000);
    expect(rt.seq).toBe(seq); // frozen

    const r = cmd(rt, p0!, { type: "Resume" });
    expect(ackFor(p0!, r)).toMatchObject({ ok: true });
    expect(eventsOf(p0!).at(-1)).toEqual({ e: "GameResumed", deltaMs: 100_000 });
    expect(rt.debugState().state.timer!.dueAt).toBe(due + 100_000);
    w.sched.advance(TURN - 10_000 - 1);
    expect(rt.seq).toBe(seq + 1);
    w.sched.advance(1);
    expect(evNames(p0!).at(-3)).toBe("TurnEnded");
  });

  it("no humans for 10 min suspends; first player back resumes", async () => {
    const w = makeWorld();
    const { rt, tokens } = await newGame(w, 2, { turnMs: TURN });
    const conns = startGame(rt, tokens);
    const watcher = spectator(rt);
    for (const c of conns) rt.drop(c);
    w.sched.advance(10 * 60_000 - 1);
    expect(rt.debugState().state.pause).toBeNull();
    w.sched.advance(1);
    expect(rt.debugState().state.pause).toMatchObject({ reason: "noHumans" });
    expect(rt.status).toBe("suspended");
    expect(w.db.getRoom(rt.gameId)!.status).toBe("suspended");
    expect(watcher.of("notice")).toContainEqual({ kind: "suspended" });

    // Timers are frozen while suspended.
    const seq = rt.seq;
    w.sched.advance(5 * 60_000);
    expect(rt.seq).toBe(seq);

    player(rt, tokens[1]!);
    expect(rt.debugState().state.pause).toBeNull();
    expect(rt.status).toBe("active");
    expect(w.db.getRoom(rt.gameId)!.status).toBe("active");
    expect(eventsOf(watcher).some((e) => e.e === "GameResumed")).toBe(true);
  });

  it("disconnect after grace voids trades; a quick reconnect does not", async () => {
    const w = makeWorld();
    const { rt, tokens } = await newGame(w, 2, { turnMs: 600_000 });
    const [p0, p1] = startGame(rt, tokens);
    const t = cmd(rt, p0!, { type: "ProposeTrade", to: 1, offer: 0, ask: 1 });
    expect(ackFor(p0!, t)).toMatchObject({ ok: true });

    const presence = () => evNames(p0!).filter((e) => e === "ConnectionChanged").length;
    const n0 = presence();
    // Blip: drop and come back on the same session within the grace.
    rt.drop(p1!);
    w.sched.advance(2_000);
    rt.reconnect(p1!);
    player(rt, tokens[1]!, { conn: p1!, clientId: "client-p1-blip" });
    w.sched.advance(5_000);
    expect(Object.keys(rt.debugState().state.trades)).toEqual(["T1"]);
    expect(presence()).toBe(n0);

    // Gone for good: after the 3 s grace the seat is disconnected and its trades void.
    rt.leave(p1!);
    w.sched.advance(2_999);
    expect(rt.debugState().state.seats[1]!.connected).toBe(true);
    w.sched.advance(1);
    expect(rt.debugState().state.seats[1]!.connected).toBe(false);
    expect(eventsOf(p0!).slice(-2)).toEqual([
      { e: "ConnectionChanged", seat: 1, connected: false },
      { e: "TradeResolved", tradeId: "T1", status: "void" },
    ]);
  });
});
