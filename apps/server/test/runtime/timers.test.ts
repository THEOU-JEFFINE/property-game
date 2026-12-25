import { boardSel, nextTimer } from "@game/engine";
import { describe, expect, it } from "vitest";
import { ackFor, cmd, evNames, eventsOf, legalAt, makeWorld, newGame, ok, pidAt, playUntil, player, spectator, startGame, stateOf, turnConn } from "./world";

const ownsSomething = (s: ReturnType<typeof stateOf>) => Object.values(s.properties).some((p) => p.owner !== null);

describe("RoomRuntime timers", () => {
  it("timer fires Timeout at dueAt; a stale token does nothing", async () => {
    const w = makeWorld();
    const { rt, tokens } = await newGame(w, 2);
    const conns = startGame(rt, tokens);
    const t1 = nextTimer(stateOf(rt))!;
    expect(t1.timerToken).toMatch(/^turn:/);
    const s = stateOf(rt);
    expect(t1.dueAt).toBe((s.phase as { opensAt: number }).opensAt + s.rules.timers.rollMs);

    // The turn player rolls 10 s after opensAt: t1 is stale and must not fire at its time.
    w.sched.advance(t1.dueAt - s.rules.timers.rollMs + 10_000 - rt.roomNow());
    const p = turnConn(rt, conns);
    expect(ackFor(p, cmd(rt, p, { type: "Roll", stepId: stateOf(rt).stepId }))).toMatchObject({ ok: true });
    const t2 = nextTimer(stateOf(rt))!;
    expect(t2.timerToken).not.toBe(t1.timerToken);
    expect(t2.dueAt).toBeGreaterThan(t1.dueAt);
    const before = rt.seq;
    w.sched.advance(t1.dueAt - rt.roomNow());
    expect(rt.seq).toBe(before);

    // t2 fires exactly at its dueAt, as an auto-action with an AFK strike.
    w.sched.advance(t2.dueAt - rt.roomNow() - 1);
    expect(rt.seq).toBe(before);
    w.sched.advance(1);
    expect(rt.seq).toBe(before + 1);
    expect(eventsOf(p).filter((e) => e.e === "AutoAction").at(-1)).toMatchObject({ player: stateOf(rt).players[conns.indexOf(p)]!.id, afkStrikes: 1 });
    expect(rt.roomNow()).toBe(t2.dueAt);
  });

  it("a wall-clock jump does not fire or delay a timer", async () => {
    const w = makeWorld();
    const { rt, tokens } = await newGame(w, 2);
    const conns = startGame(rt, tokens);
    const due = nextTimer(stateOf(rt))!.dueAt;
    const seq = rt.seq;
    const wait = due - rt.roomNow();

    w.clock.jumpWall(60 * 60_000); // NTP step forward by an hour
    w.sched.advance(1);
    expect(rt.seq).toBe(seq);
    w.clock.jumpWall(-2 * 60 * 60_000); // and back by two
    w.sched.advance(wait - 2);
    expect(rt.seq).toBe(seq);
    w.sched.advance(1);
    expect(rt.seq).toBe(seq + 1);
    expect(rt.roomNow()).toBe(due);
    expect(evNames(conns[0]!)).toContain("AutoAction");
  });

  it("pause freezes and resume shifts the timer", async () => {
    const w = makeWorld();
    const { rt, tokens } = await newGame(w, 2);
    const [p0] = startGame(rt, tokens);
    const due = nextTimer(stateOf(rt))!.dueAt;
    w.sched.advance(10_000);
    ok(rt, p0!, { type: "HostPause" });
    expect(nextTimer(stateOf(rt))).toBeNull();
    expect(w.sched.pending).toBe(0); // engine timer disarmed
    const seq = rt.seq;
    w.sched.advance(100_000);
    expect(rt.seq).toBe(seq); // frozen

    const r = cmd(rt, p0!, { type: "HostResume" });
    expect(ackFor(p0!, r)).toMatchObject({ ok: true });
    expect(eventsOf(p0!).at(-1)).toEqual({ e: "GameResumed", deltaMs: 100_000 });
    expect(nextTimer(stateOf(rt))!.dueAt).toBe(due + 100_000);
    w.sched.advance(due + 100_000 - rt.roomNow() - 1);
    expect(rt.seq).toBe(seq + 1);
    w.sched.advance(1);
    expect(evNames(p0!)).toContain("AutoAction");
  });

  it("everyone away: the engine pauses at once, nobody is removed, the room is suspended after the rules time; first player back resumes", async () => {
    const SUSPEND = 120_000;
    const w = makeWorld();
    const { rt, tokens } = await newGame(w, 2);
    const conns = startGame(rt, tokens, { afk: { noHumansSuspendMs: SUSPEND } });
    const watcher = spectator(rt);
    for (const c of conns) rt.drop(c);
    // The disconnect grace (3 s), then both are disconnected and the game pauses.
    w.sched.advance(3_000);
    expect(stateOf(rt).pause).toMatchObject({ reason: "noHumans" });
    expect(rt.status).toBe("active");
    w.sched.advance(SUSPEND - 1);
    expect(rt.status).toBe("active");
    w.sched.advance(1);
    expect(rt.status).toBe("suspended");
    expect(w.db.getRoom(rt.gameId)!.status).toBe("suspended");
    expect(watcher.of("notice")).toContainEqual({ kind: "suspended" });

    // Longer than the reconnect timer: nobody is removed while the game is paused.
    const seq = rt.seq;
    w.sched.advance(10 * 60_000);
    expect(rt.seq).toBe(seq);
    expect(stateOf(rt).players.every((p) => p.status === "active")).toBe(true);

    player(rt, tokens[1]!);
    expect(stateOf(rt).pause).toBeNull();
    expect(rt.status).toBe("active");
    expect(w.db.getRoom(rt.gameId)!.status).toBe("active");
    expect(eventsOf(watcher).some((e) => e.e === "GameResumed")).toBe(true);
  });

  it("disconnect after grace voids trades; a quick reconnect does not", async () => {
    const w = makeWorld();
    const { rt, tokens } = await newGame(w, 2);
    const conns = startGame(rt, tokens);
    const s = playUntil(w, rt, conns, ownsSomething);
    const owner = Object.values(s.properties).find((p) => p.owner !== null)!.owner!;
    const ownerSeat = boardSel.findPlayer(s, owner)!.seat;
    const fromSeat = 1 - ownerSeat;
    const offer = legalAt(rt, fromSeat).find((c) => c.type === "ProposeTrade")!;
    ok(rt, conns[fromSeat]!, offer);
    const tradeId = Object.keys(stateOf(rt).trades)[0]!;
    const watcher = conns[fromSeat]!;
    const victim = conns[ownerSeat]!;

    const presence = () => evNames(watcher).filter((e) => e === "ConnectionChanged").length;
    const n0 = presence();
    // Blip: drop and come back on the same session within the grace.
    rt.drop(victim);
    w.sched.advance(2_000);
    rt.reconnect(victim);
    player(rt, tokens[ownerSeat]!, { conn: victim, clientId: "client-blip" });
    w.sched.advance(2_000);
    expect(Object.keys(stateOf(rt).trades)).toEqual([tradeId]);
    expect(presence()).toBe(n0);

    // Gone for good: after the 3 s grace the player is disconnected and their trades void.
    rt.leave(victim);
    w.sched.advance(2_999);
    expect(boardSel.findPlayer(stateOf(rt), owner)!.conn.connected).toBe(true);
    w.sched.advance(1);
    const p = boardSel.findPlayer(stateOf(rt), owner)!;
    expect(p.conn.connected).toBe(false);
    expect(p.conn.removeAt).toBe(rt.roomNow() + stateOf(rt).rules.afk.reconnectMs);
    expect(stateOf(rt).trades).toEqual({});
    const last = eventsOf(watcher).slice(-6);
    expect(last).toContainEqual({ e: "ConnectionChanged", player: pidAt(rt, ownerSeat), connected: false, at: rt.roomNow(), removeAt: p.conn.removeAt });
    expect(last.some((e) => e.e === "TradeUpdated" && e.trade.status === "void")).toBe(true);
  });

  it("reconnect timer expiry removes the player and bankrupts them to the bank", async () => {
    const w = makeWorld();
    const { rt, tokens } = await newGame(w, 3);
    const conns = startGame(rt, tokens);
    rt.leave(conns[2]!);
    w.sched.advance(3_000);
    const gone = pidAt(rt, 2);
    const removeAt = boardSel.findPlayer(stateOf(rt), gone)!.conn.removeAt!;
    expect(removeAt).toBeGreaterThan(rt.roomNow());
    // The other two keep the game going on their own (turn auto-actions).
    w.sched.advance(removeAt - rt.roomNow());
    const p = boardSel.findPlayer(stateOf(rt), gone)!;
    expect(p.status).toBe("left");
    const evs = eventsOf(conns[0]!);
    expect(evs).toContainEqual({ e: "PlayerRemoved", player: gone, reason: "reconnectTimeout" });
    expect(evs).toContainEqual({ e: "PlayerBankrupt", player: gone, to: "bank" });
  });
});
